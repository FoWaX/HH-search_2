import crypto from 'node:crypto';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import { sanitizeExtractedKeywords } from '../shared/analytics';
import { extractConversationalAtsKeywords } from '../shared/atsKeywords';
import { groundAndVerifyVacancyKeywords } from '../shared/grounding';
import {
  CURRENT_PROMPT_VERSION,
  MAX_BATCH_CHARS,
  MAX_BATCH_ITEMS,
  MAX_DESCRIPTION_CHARS,
  MAX_GROQ_BATCH_CHARS,
  getProviderForModel,
} from '../shared/constants';
import { normalizeText } from '../shared/matcher';
import type {
  AllowedGeminiModel,
  AnalysisEstimate,
  ExtractedKeyword,
  GeminiModelHealth,
  GeminiModelUsageState,
  GeminiQuotaScope,
  IncompleteReason,
  Vacancy,
} from '../shared/types';
import {
  GroqApiError,
  GroqPayloadTooLargeError,
  analyzeVacancyBatchWithGroq,
  callGroqChatCompletion,
  isGroqConfigured,
} from './groqAnalyzer';
import {
  DEFAULT_AI_REQUEST_TIMEOUT_MS,
  DEFAULT_PROBE_TIMEOUT_MS,
  isAbortError,
  isRequestTimeoutError,
  runWithAbortAndTimeout,
} from './requestControl';

export const PROMPT_VERSION = CURRENT_PROMPT_VERSION;
export const DEFAULT_GEMINI_MODEL: AllowedGeminiModel = 'gemini-4-hydrogen';
export const ALLOWED_GEMINI_MODELS: ReadonlyArray<AllowedGeminiModel> = [
  'gemini-4-hydrogen',
  'gemini-3.5-flash-lite',
  'openai/gpt-oss-120b',
  'qwen/qwen3.8-27b',
  'openai/gpt-oss-20b',
];

export function prepareDescriptionForPrompt(description: string): {
  text: string;
  truncated: boolean;
  originalLength: number;
} {
  const originalLength = description.length;
  if (originalLength <= MAX_DESCRIPTION_CHARS) {
    return { text: description, truncated: false, originalLength };
  }
  return {
    text: description.slice(0, MAX_DESCRIPTION_CHARS),
    truncated: true,
    originalLength,
  };
}

export class TruncatedJsonResponseError extends SyntaxError {
  readonly isTruncatedJson = true;

  constructor(message: string) {
    super(message);
    this.name = 'TruncatedJsonResponseError';
  }
}

export function isTruncatedJsonError(err: unknown): boolean {
  if (!err) return false;
  if (err instanceof TruncatedJsonResponseError || err instanceof SyntaxError) return true;
  if (typeof err === 'object' && (err as { isTruncatedJson?: boolean }).isTruncatedJson === true) {
    return true;
  }
  const msg = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
  return (
    msg.includes('unexpected end of json') ||
    msg.includes('unterminated string in json') ||
    msg.includes('json.parse') ||
    msg.includes('truncated json') ||
    /expected .* in json/.test(msg)
  );
}

export function resolveGeminiModel(requested?: string): AllowedGeminiModel {
  if (
    requested === 'gemini-3.5-flash-lite' ||
    requested === 'openai/gpt-oss-120b' ||
    requested === 'qwen/qwen3.8-27b' ||
    requested === 'openai/gpt-oss-20b'
  ) {
    return requested;
  }
  return DEFAULT_GEMINI_MODEL;
}

export function isGeminiConfigured(): boolean {
  const key = process.env.GEMINI_API_KEY?.trim();
  return Boolean(key && key !== 'MY_GEMINI_API_KEY');
}

export function isModelConfigured(model?: string): boolean {
  return getProviderForModel(model) === 'groq' ? isGroqConfigured() : isGeminiConfigured();
}

export function computeDescriptionHash(description: string, model = DEFAULT_GEMINI_MODEL): string {
  const normalized = normalizeText(description);
  return crypto
    .createHash('sha256')
    .update(`${PROMPT_VERSION}|${model}|${normalized}`)
    .digest('hex');
}

function getGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    throw new Error('MISSING_API_KEY');
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

export interface BatchExtractionResult {
  resultsByVacancyId: Map<string, ExtractedKeyword[]>;
  droppedByVacancyId?: Map<string, string[]>;
  totalTokens: number;
}

export interface ClassifiedGeminiError {
  reason: IncompleteReason;
  health: GeminiModelHealth;
  quotaScope?: GeminiQuotaScope;
  message: string;
  rawDetail: string;
  httpStatus?: number;
  apiStatus?: string;
  quotaIds?: string[];
  retryAfterSec?: number;
  retryable: boolean;
}

export function isGemini503Error(errInfo: ClassifiedGeminiError | null | undefined): boolean {
  if (!errInfo) return false;
  return errInfo.httpStatus === 503 || errInfo.apiStatus === 'UNAVAILABLE';
}

interface ParsedGoogleErrorDetails {
  httpStatus?: number;
  apiStatus?: string;
  apiMessage?: string;
  quotaIds: string[];
  quotaMetrics: string[];
  quotaValues: string[];
  retryAfterSec?: number;
  rawClean: string;
}

function redactKeyFromText(text: string): string {
  return text
    .replace(/AIza[0-9A-Za-z_-]{15,}/g, '[REDACTED_KEY]')
    .replace(/gsk_[0-9A-Za-z_-]{15,}/g, '[REDACTED_GROQ_KEY]')
    .replace(/([?&]key=)[^&\s"']+/gi, '$1[REDACTED]');
}

function parseDurationSeconds(raw: string): number | undefined {
  const m = raw.match(/(\d+(?:\.\d+)?)\s*s/i);
  if (!m) return undefined;
  const val = Number(m[1]);
  return Number.isFinite(val) && val > 0 ? Math.ceil(val) : undefined;
}

function extractGoogleErrorDetails(err: unknown): ParsedGoogleErrorDetails {
  const errObj = err && typeof err === 'object' ? (err as Record<string, unknown>) : null;
  const rawMessage = err instanceof Error ? err.message : String(err);
  const rawClean = redactKeyFromText(rawMessage).trim();

  let httpStatus: number | undefined =
    err instanceof GroqApiError
      ? err.httpStatus
      : typeof errObj?.status === 'number'
        ? errObj.status
        : typeof errObj?.code === 'number'
          ? errObj.code
          : undefined;
  let apiStatus: string | undefined;
  let apiMessage: string | undefined;
  const quotaIds: string[] = [];
  const quotaMetrics: string[] = [];
  const quotaValues: string[] = [];
  let retryAfterSec: number | undefined = err instanceof GroqApiError ? err.retryAfterSec : undefined;

  // Attempt to parse embedded Google JSON payload: {"error": {...}}
  const jsonStart = rawClean.indexOf('{');
  const jsonEnd = rawClean.lastIndexOf('}');
  if (jsonStart >= 0 && jsonEnd > jsonStart) {
    try {
      const parsed = JSON.parse(rawClean.slice(jsonStart, jsonEnd + 1)) as {
        error?: {
          code?: number;
          status?: string;
          message?: string;
          details?: Array<Record<string, unknown>>;
        };
      };
      const ge = parsed?.error;
      if (ge && typeof ge === 'object') {
        if (typeof ge.code === 'number') httpStatus = ge.code;
        if (typeof ge.status === 'string') apiStatus = ge.status;
        if (typeof ge.message === 'string') apiMessage = ge.message.trim();

        if (Array.isArray(ge.details)) {
          for (const d of ge.details) {
            if (typeof d?.retryDelay === 'string') {
              retryAfterSec = parseDurationSeconds(d.retryDelay) ?? retryAfterSec;
            }
            const violations = d?.violations;
            if (Array.isArray(violations)) {
              for (const v of violations) {
                if (!v || typeof v !== 'object') continue;
                const rec = v as Record<string, unknown>;
                if (typeof rec.quotaId === 'string') quotaIds.push(rec.quotaId);
                if (typeof rec.quotaMetric === 'string') quotaMetrics.push(rec.quotaMetric);
                if (rec.quotaValue !== undefined) quotaValues.push(String(rec.quotaValue));
              }
            }
          }
        }
      }
    } catch {
      // Fall back to regex inspection below
    }
  }

  // Fallback regex extraction when SDK wraps or truncates JSON
  if (!httpStatus) {
    const codeMatch = rawClean.match(/\b(400|401|403|404|413|429|500|502|503|504)\b/);
    if (codeMatch) httpStatus = Number(codeMatch[1]);
  }
  if (!retryAfterSec) {
    const retryMatch =
      rawClean.match(/(?:retry|try\s+again)\s+in\s+(\d+(?:\.\d+)?)\s*s/i) ||
      rawClean.match(/"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/i);
    if (retryMatch) {
      const val = Number(retryMatch[1]);
      if (Number.isFinite(val) && val > 0) retryAfterSec = Math.ceil(val);
    }
  }
  if (quotaIds.length === 0) {
    const qMatches = rawClean.matchAll(/Generate[A-Za-z0-9_-]*(?:PerMinute|PerDay|FreeTier)[A-Za-z0-9_-]*/g);
    for (const m of qMatches) {
      if (!quotaIds.includes(m[0])) quotaIds.push(m[0]);
    }
  }

  return {
    httpStatus,
    apiStatus,
    apiMessage,
    quotaIds,
    quotaMetrics,
    quotaValues,
    retryAfterSec,
    rawClean: rawClean.slice(0, 600),
  };
}

function buildCompactDiagnosticSuffix(parsed: ParsedGoogleErrorDetails, isGroq = false): string {
  const parts: string[] = [];
  if (parsed.quotaIds.length > 0) {
    parts.push(`квота: ${parsed.quotaIds.join(', ')}`);
  }
  if (parsed.quotaValues.length > 0) {
    parts.push(`лимит: ${parsed.quotaValues.join('/')}`);
  }
  if (parsed.retryAfterSec) {
    parts.push(`повтор через ~${parsed.retryAfterSec} сек`);
  }
  if (parts.length > 0) {
    return ` [${parts.join('; ')}]`;
  }
  const snippet = (parsed.apiMessage || parsed.rawClean).replace(/\s+/g, ' ').trim();
  if (!snippet || snippet === 'MISSING_API_KEY' || snippet === 'MISSING_GROQ_API_KEY') return '';
  return ` [ответ ${isGroq ? 'Groq' : 'Google'}: ${snippet.length > 180 ? `${snippet.slice(0, 177)}…` : snippet}]`;
}

/**
 * Classifies Gemini and Groq API errors into accurate Russian messages, health states, and retry guidance.
 * Accurately separates per-minute (RPM/TPM) from per-day (RPD/TPD) 429 responses without mislabeling
 * generic `free_tier_requests` metrics as daily exhaustion.
 */
export function classifyGeminiError(err: unknown): ClassifiedGeminiError {
  const isGroq = err instanceof GroqApiError;
  const parsed = extractGoogleErrorDetails(err);
  const fullText = [
    parsed.rawClean,
    parsed.apiMessage ?? '',
    parsed.apiStatus ?? '',
    parsed.quotaIds.join(' '),
    parsed.quotaMetrics.join(' '),
  ]
    .join(' ')
    .toLowerCase();

  const detailSuffix = buildCompactDiagnosticSuffix(parsed, isGroq);
  const providerWord = isGroq ? 'Groq' : 'Gemini';

  if (isRequestTimeoutError(err)) {
    const sec = Math.max(1, Math.round(err.timeoutMs / 1000));
    const timeoutProvider = err.providerLabel === 'Groq' ? 'Groq' : providerWord;
    return {
      reason: 'ai_error',
      health: 'error',
      message: `Превышено время ожидания ответа от ${timeoutProvider} API (${sec} сек). Запрос отменён автоматически — попробуйте уменьшить размер пакета (1–3 вак.), сменить модель или нажать «Повторить неудачные».`,
      rawDetail: parsed.rawClean,
      httpStatus: 504,
      apiStatus: 'DEADLINE_EXCEEDED',
      retryable: false,
    };
  }

  if (
    fullText.includes('user location is not supported') ||
    (fullText.includes('failed_precondition') && fullText.includes('location'))
  ) {
    return {
      reason: 'ai_location_blocked',
      health: 'error',
      message: `Gemini API недоступен для текущего региона/IP («User location is not supported»). Разбор остановлен сразу после первого запроса. Подключитесь через поддерживаемый регион и повторите.${detailSuffix}`,
      rawDetail: parsed.rawClean,
      httpStatus: parsed.httpStatus ?? 400,
      apiStatus: parsed.apiStatus ?? 'FAILED_PRECONDITION',
      retryable: false,
    };
  }

  if (parsed.rawClean === 'MISSING_GROQ_API_KEY') {
    return {
      reason: 'missing_api_key',
      health: 'error',
      message: 'Ключ GROQ_API_KEY не задан на сервере. Добавьте бесплатный ключ с console.groq.com в панель Secrets (или .env).',
      rawDetail: parsed.rawClean,
      retryable: false,
    };
  }

  if (
    parsed.rawClean === 'MISSING_API_KEY' ||
    parsed.httpStatus === 401 ||
    parsed.httpStatus === 403 ||
    fullText.includes('api_key_invalid') ||
    fullText.includes('invalid_api_key') ||
    fullText.includes('permission_denied')
  ) {
    const isGroqKeyErr =
      isGroq ||
      fullText.includes('invalid_api_key') ||
      fullText.includes('groq');
    return {
      reason: 'missing_api_key',
      health: 'error',
      message: isGroqKeyErr
        ? `Ключ GROQ_API_KEY недействителен или не имеет доступа к выбранной модели.${detailSuffix}`
        : `Ключ GEMINI_API_KEY не задан, недействителен или не имеет доступа к модели.${detailSuffix}`,
      rawDetail: parsed.rawClean,
      httpStatus: parsed.httpStatus,
      apiStatus: parsed.apiStatus,
      retryable: false,
    };
  }

  if (parsed.httpStatus === 413 || err instanceof GroqPayloadTooLargeError || fullText.includes('request too large')) {
    return {
      reason: 'ai_error',
      health: 'rate_limited',
      quotaScope: 'minute',
      message: `Пакет превысил лимит токенов за один запрос на Groq (413 Request Too Large). Уменьшите размер пакета до 1–2 вакансий.${detailSuffix}`,
      rawDetail: parsed.rawClean,
      httpStatus: 413,
      apiStatus: parsed.apiStatus ?? 'PAYLOAD_TOO_LARGE',
      retryAfterSec: parsed.retryAfterSec,
      retryable: false,
    };
  }

  if (parsed.httpStatus === 404 || fullText.includes('not_found')) {
    return {
      reason: 'ai_error',
      health: 'error',
      message: `Выбранная модель ${providerWord} не найдена или недоступна для этого ключа (404).${detailSuffix}`,
      rawDetail: parsed.rawClean,
      httpStatus: 404,
      apiStatus: parsed.apiStatus ?? 'NOT_FOUND',
      retryable: false,
    };
  }

  if (
    parsed.httpStatus === 429 ||
    parsed.apiStatus === 'RESOURCE_EXHAUSTED' ||
    fullText.includes('429') ||
    fullText.includes('resource_exhausted') ||
    fullText.includes('quota') ||
    fullText.includes('rate limit')
  ) {
    const quotaText = `${parsed.quotaIds.join(' ')} ${parsed.apiMessage ?? ''} ${parsed.rawClean}`.toLowerCase();

    const hasExplicitMinute =
      quotaText.includes('perminute') ||
      quotaText.includes('per_minute') ||
      quotaText.includes('per minute') ||
      quotaText.includes('tokens per minute') ||
      quotaText.includes('requests per minute') ||
      quotaText.includes('requestsperminute') ||
      quotaText.includes('tokensperminute') ||
      quotaText.includes('inputtokenspermodelperminute') ||
      /\brpm\b|\btpm\b/.test(quotaText);

    const hasExplicitDay =
      quotaText.includes('perday') ||
      quotaText.includes('per_day') ||
      quotaText.includes('per day') ||
      quotaText.includes('tokens per day') ||
      quotaText.includes('requests per day') ||
      quotaText.includes('requestsperday') ||
      quotaText.includes('daily') ||
      /\brpd\b|\btpd\b/.test(quotaText);

    const hasZeroLimit =
      quotaText.includes('limit: 0') ||
      parsed.quotaValues.includes('0');

    // Explicit daily exhaustion (only when not a per-minute limit)
    if ((hasExplicitDay || hasZeroLimit) && !hasExplicitMinute) {
      return {
        reason: 'ai_quota',
        health: 'quota_exhausted',
        quotaScope: 'daily',
        message: isGroq
          ? `Дневной лимит модели Groq исчерпан (429). Переключитесь на другую модель или другого провайдера.${detailSuffix}`
          : `Дневной лимит модели Gemini исчерпан (429 RESOURCE_EXHAUSTED). Сброс дневной квоты Google — в 00:00 PT (11:00 МСК зимой / 10:00 МСК летом). Переключитесь на вторую модель или продолжите позже.${detailSuffix}`,
        rawDetail: parsed.rawClean,
        httpStatus: 429,
        apiStatus: parsed.apiStatus ?? 'RESOURCE_EXHAUSTED',
        quotaIds: parsed.quotaIds.length > 0 ? parsed.quotaIds : undefined,
        retryAfterSec: parsed.retryAfterSec,
        retryable: false,
      };
    }

    // Explicit per-minute RPM/TPM limit
    if (hasExplicitMinute) {
      const waitHint = parsed.retryAfterSec
        ? ` Подождите ~${parsed.retryAfterSec} сек`
        : ' Подождите 1–2 минуты';
      return {
        reason: 'ai_quota',
        health: 'rate_limited',
        quotaScope: 'minute',
        message: `Достигнут минутный лимит запросов/токенов ${providerWord} API (429).${waitHint} и повторите, либо увеличьте паузу между пакетами.${detailSuffix}`,
        rawDetail: parsed.rawClean,
        httpStatus: 429,
        apiStatus: parsed.apiStatus ?? 'RESOURCE_EXHAUSTED',
        quotaIds: parsed.quotaIds.length > 0 ? parsed.quotaIds : undefined,
        retryAfterSec: parsed.retryAfterSec,
        retryable: true,
      };
    }

    // Ambiguous 429 where provider didn't explicitly state PerDay vs PerMinute:
    // never falsely declare daily exhaustion; surface exact message and allow retry.
    return {
      reason: 'ai_quota',
      health: 'rate_limited',
      quotaScope: 'unknown',
      message: `Превышен лимит ${providerWord} API (429 — провайдер не уточнил, минутный это или дневной лимит). Подождите 1 минуту и проверьте модель кнопкой «Проверить».${detailSuffix}`,
      rawDetail: parsed.rawClean,
      httpStatus: 429,
      apiStatus: parsed.apiStatus ?? 'RESOURCE_EXHAUSTED',
      quotaIds: parsed.quotaIds.length > 0 ? parsed.quotaIds : undefined,
      retryAfterSec: parsed.retryAfterSec,
      retryable: true,
    };
  }

  if (
    parsed.httpStatus === 503 ||
    parsed.apiStatus === 'UNAVAILABLE' ||
    fullText.includes('503') ||
    fullText.includes('high demand') ||
    fullText.includes('unavailable')
  ) {
    return {
      reason: 'ai_error',
      health: 'error',
      message: `Серверы ${isGroq ? 'Groq' : 'Google'} для выбранной модели временно перегружены (503 UNAVAILABLE). Это сбой на стороне провайдера — повторите чуть позже или переключитесь на другую модель.${detailSuffix}`,
      rawDetail: parsed.rawClean,
      httpStatus: 503,
      apiStatus: parsed.apiStatus ?? 'UNAVAILABLE',
      retryAfterSec: parsed.retryAfterSec,
      retryable: true,
    };
  }

  if (
    parsed.httpStatus === 500 ||
    parsed.httpStatus === 502 ||
    parsed.httpStatus === 504 ||
    fullText.includes('timeout') ||
    fullText.includes('deadline_exceeded') ||
    fullText.includes('fetch failed') ||
    fullText.includes('econnreset')
  ) {
    return {
      reason: 'ai_error',
      health: 'error',
      message: `Временная ошибка сети или сервера ${isGroq ? 'Groq' : 'Google Gemini'} (${parsed.httpStatus ?? 'сеть'}).${detailSuffix}`,
      rawDetail: parsed.rawClean,
      httpStatus: parsed.httpStatus,
      apiStatus: parsed.apiStatus,
      retryable: true,
    };
  }

  if (
    fullText.includes('json_validate_failed') ||
    fullText.includes('failed to validate json') ||
    fullText.includes('failed to generate json')
  ) {
    return {
      reason: 'ai_error',
      health: 'error',
      message: `Модель Groq не смогла сформировать валидный JSON (400 json_validate_failed). Поставьте «В пакете: 1 вак.» или переключитесь на qwen/qwen3.8-27b.${detailSuffix}`,
      rawDetail: parsed.rawClean,
      httpStatus: 400,
      apiStatus: parsed.apiStatus ?? 'json_validate_failed',
      retryable: false,
    };
  }

  if (parsed.httpStatus === 400 || fullText.includes('invalid_argument')) {
    return {
      reason: 'ai_error',
      health: 'error',
      message: `Некорректный запрос к ${providerWord} API (400 INVALID_ARGUMENT).${detailSuffix}`,
      rawDetail: parsed.rawClean,
      httpStatus: 400,
      apiStatus: parsed.apiStatus ?? 'INVALID_ARGUMENT',
      retryable: false,
    };
  }

  return {
    reason: 'ai_error',
    health: 'error',
    message: `Ошибка разбора через ${providerWord} API.${detailSuffix}`,
    rawDetail: parsed.rawClean,
    httpStatus: parsed.httpStatus,
    apiStatus: parsed.apiStatus,
    retryable: false,
  };
}

/**
 * Splits vacancies into free-tier friendly batches bounded by both item count (up to 12)
 * and character budget (up to 55000 chars).
 */
export function buildAnalysisBatches(
  vacancies: Vacancy[],
  maxItemsPerBatch = 6,
  maxCharsPerBatch = MAX_BATCH_CHARS,
): Vacancy[][] {
  const boundedItems = Math.max(1, Math.min(MAX_BATCH_ITEMS, maxItemsPerBatch));
  const boundedChars = Math.max(1000, Math.min(MAX_BATCH_CHARS, maxCharsPerBatch));
  const batches: Vacancy[][] = [];
  let current: Vacancy[] = [];
  let currentChars = 0;

  for (const v of vacancies) {
    const snippetLen = Math.min(v.description.length, MAX_DESCRIPTION_CHARS);
    if (
      current.length > 0 &&
      (current.length >= boundedItems || currentChars + snippetLen > boundedChars)
    ) {
      batches.push(current);
      current = [];
      currentChars = 0;
    }
    current.push(v);
    currentChars += snippetLen;
  }

  if (current.length > 0) {
    batches.push(current);
  }
  return batches;
}

/**
 * Pure pre-flight estimator: computes exact number of API calls (batches), free cache hits,
 * estimated input tokens, and whether the selected model's remaining daily estimate covers the run.
 * Consumes 0 API requests.
 */
export function estimateAnalysisForVacancies(params: {
  vacancies: Vacancy[];
  cachedHashes: ReadonlySet<string>;
  model: AllowedGeminiModel;
  batchSize: number;
  modelUsage: GeminiModelUsageState;
  forceReanalyze?: boolean;
}): AnalysisEstimate {
  const { vacancies, cachedHashes, model, modelUsage, forceReanalyze } = params;
  const boundedBatchSize = Math.max(1, Math.min(MAX_BATCH_ITEMS, Number(params.batchSize) || 6));

  let cachedCount = 0;
  const uncached: Vacancy[] = [];

  for (const v of vacancies) {
    if (!v.description.trim()) continue;
    const hash = computeDescriptionHash(v.description, model);
    if (!forceReanalyze && cachedHashes.has(hash)) {
      cachedCount += 1;
    } else {
      uncached.push(v);
    }
  }

  const maxBatchCharsForModel =
    getProviderForModel(model) === 'groq' ? MAX_GROQ_BATCH_CHARS : MAX_BATCH_CHARS;
  const batches = buildAnalysisBatches(uncached, boundedBatchSize, maxBatchCharsForModel);
  const requiredRequests = batches.length;

  // Approximate token count for Russian/technical text (~3.2 chars/token + ~550 system prompt tokens per batch)
  let estimatedInputTokens = 0;
  for (const batch of batches) {
    const chars = batch.reduce(
      (sum, v) => sum + Math.min(v.description.length, MAX_DESCRIPTION_CHARS) + v.title.length + 80,
      0,
    );
    estimatedInputTokens += Math.round(chars / 3.2) + 550;
  }

  const remainingEstimate = modelUsage.remainingEstimate;
  const isModelBlocked = modelUsage.lastStatus === 'quota_exhausted';
  const willExceedLimit =
    requiredRequests > 0 && (isModelBlocked || requiredRequests > remainingEstimate);
  const shortfallRequests =
    requiredRequests === 0
      ? 0
      : isModelBlocked
        ? requiredRequests
        : Math.max(0, requiredRequests - remainingEstimate);

  const allowedBatches = isModelBlocked ? 0 : Math.min(batches.length, remainingEstimate);
  const maxVacanciesWithinLimit =
    cachedCount + batches.slice(0, allowedBatches).reduce((sum, b) => sum + b.length, 0);

  return {
    model,
    provider: getProviderForModel(model),
    batchSize: boundedBatchSize,
    totalTarget: cachedCount + uncached.length,
    cachedCount,
    uncachedCount: uncached.length,
    requiredRequests,
    estimatedInputTokens,
    remainingEstimate,
    dailyLimit: modelUsage.dailyLimit,
    modelStatus: modelUsage.lastStatus,
    willExceedLimit,
    shortfallRequests,
    maxVacanciesWithinLimit,
  };
}

/**
 * Sends a single minimal request to check whether a model currently accepts calls on this key.
 * Only called explicitly when the user clicks "Проверить (1 запрос)".
 */
export async function probeGeminiModel(
  model: AllowedGeminiModel,
  options?: { signal?: AbortSignal; timeoutMs?: number },
): Promise<{
  ok: boolean;
  health: GeminiModelHealth;
  quotaScope?: GeminiQuotaScope;
  message: string;
  rawDetail?: string;
  httpStatus?: number;
  apiStatus?: string;
  quotaIds?: string[];
  retryAfterSec?: number;
  totalTokens: number;
  consumeRequest: boolean;
}> {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  if (getProviderForModel(model) === 'groq') {
    if (!isGroqConfigured()) {
      return {
        ok: false,
        health: 'error',
        message: 'Переменная GROQ_API_KEY не задана на сервере.',
        totalTokens: 0,
        consumeRequest: false,
      };
    }
    try {
      const res = await callGroqChatCompletion({
        model,
        messages: [{ role: 'user', content: 'Ответь ровно одним словом: ОК' }],
        maxCompletionTokens: 24,
        signal: options?.signal,
        timeoutMs,
      });
      return {
        ok: true,
        health: 'ok',
        message: `Модель Groq (${model}) отвечает и доступна для разбора (использован 1 короткий проверочный запрос).`,
        totalTokens: res.totalTokens,
        consumeRequest: true,
      };
    } catch (err) {
      const classified = classifyGeminiError(err);
      return {
        ok: false,
        health: classified.health,
        quotaScope: classified.quotaScope,
        message: classified.message,
        rawDetail: classified.rawDetail,
        httpStatus: classified.httpStatus,
        apiStatus: classified.apiStatus,
        quotaIds: classified.quotaIds,
        retryAfterSec: classified.retryAfterSec,
        totalTokens: 0,
        consumeRequest: classified.reason !== 'missing_api_key',
      };
    }
  }

  if (!isGeminiConfigured()) {
    return {
      ok: false,
      health: 'error',
      message: 'Переменная GEMINI_API_KEY не задана на сервере.',
      totalTokens: 0,
      consumeRequest: false,
    };
  }

  const ai = getGeminiClient();
  try {
    const response = await runWithAbortAndTimeout({
      signal: options?.signal,
      timeoutMs,
      providerLabel: 'Gemini',
      task: (reqSignal) =>
        ai.models.generateContent({
          model,
          contents: 'Ответь ровно одним словом: ОК',
          config: {
            abortSignal: reqSignal,
            ...(model === 'gemini-4-hydrogen'
              ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }
              : {}),
          },
        }),
    });
    const totalTokens = response.usageMetadata?.totalTokenCount ?? 0;
    return {
      ok: true,
      health: 'ok',
      message: `Модель ${model} отвечает и доступна для разбора (использован 1 короткий проверочный запрос).`,
      totalTokens,
      consumeRequest: true,
    };
  } catch (err) {
    const classified = classifyGeminiError(err);
    return {
      ok: false,
      health: classified.health,
      quotaScope: classified.quotaScope,
      message: classified.message,
      rawDetail: classified.rawDetail,
      httpStatus: classified.httpStatus,
      apiStatus: classified.apiStatus,
      quotaIds: classified.quotaIds,
      retryAfterSec: classified.retryAfterSec,
      totalTokens: 0,
      consumeRequest: true,
    };
  }
}

export const EXTRACTION_SYSTEM_INSTRUCTION = `Ты — аналитик рынка труда. Извлеки ключевые требования, технологии, задачи, предметную область, личные качества и условия работы, которые явно присутствуют в тексте каждого описания вакансии.

Строгие правила:
1. Возвращай только слова и фразы, которые есть в тексте вакансии, ничего не добавляй от себя и не додумывай подразумеваемые навыки.
2. В поле "term" указывай СТРОГО ОДНО ключевое слово или одну короткую фразу (1–4 слова). Не склеивай разные термины через запятую, точку с запятой или слэш в одном элементе. Сохраняй точные названия из текста, не сокращай составные названия.
3. Каждому элементу назначь ровно одну группу "group":
   - "technologies": языки программирования, фреймворки, библиотеки, СУБД, брокеры, инструменты, протоколы, сервисы и методологии разработки из текста.
   - "tasks": конкретные обязанности, процессы, действия и зоны ответственности из текста. Общие существительные без самостоятельного смысла извлекай только вместе с объектом или уточнением из текста.
   - "domain": предметная область, индустрия, тип продукта, характеристики нагрузки и измеримые показатели из текста.
   - "soft_skills": личные качества и навыки командного взаимодействия из текста.
   - "conditions": формат и условия работы, график, отпуск, льготы и социальный пакет из текста.
4. Каждому элементу назначь уровень "level":
   - "required": основное требование или обязанность.
   - "plus": ТОЛЬКО если слово находится в разделе или с явной пометкой необязательности ("будет плюсом", "будет преимуществом", "желательно", "приветствуется"). Если все упоминания стоят в разделах обязанностей или обязательных требований — ставь "required".
5. Не выдумывай слова, которых нет в исходном описании, и не переноси примеры или термины из инструкции.
6. Верни JSON с результатом для каждого переданного vacancyId.`;

/**
 * Extracts structured atomic keywords for a batch of vacancies in a single AI API call (Gemini or Groq).
 */
export async function analyzeVacancyBatch(
  vacancies: Vacancy[],
  model: AllowedGeminiModel = DEFAULT_GEMINI_MODEL,
  signal?: AbortSignal,
  timeoutMs = DEFAULT_AI_REQUEST_TIMEOUT_MS,
): Promise<BatchExtractionResult> {
  if (getProviderForModel(model) === 'groq') {
    return analyzeVacancyBatchWithGroq({
      vacancies,
      model,
      systemInstruction: EXTRACTION_SYSTEM_INSTRUCTION,
      signal,
      timeoutMs,
    });
  }

  const ai = getGeminiClient();

  const payloadText = vacancies
    .map((v, idx) => {
      const prepared = prepareDescriptionForPrompt(v.description);
      return [
        `=== ВАКАНСИЯ ${idx + 1} ===`,
        `vacancyId: ${v.id}`,
        `Название: ${v.title}`,
        `Описание:\n${prepared.text}`,
      ].join('\n');
    })
    .join('\n\n');

  const systemInstruction = EXTRACTION_SYSTEM_INSTRUCTION;

  const response = await runWithAbortAndTimeout({
    signal,
    timeoutMs,
    providerLabel: 'Gemini',
    task: (reqSignal) =>
      ai.models.generateContent({
        model,
        contents: payloadText,
        config: {
          abortSignal: reqSignal,
          systemInstruction,
          ...(model === 'gemini-4-hydrogen'
            ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }
            : {}),
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                vacancyId: {
                  type: Type.STRING,
                  description: 'Идентификатор вакансии из входных данных',
                },
                keywords: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      term: {
                        type: Type.STRING,
                        description: 'Ровно одно ключевое слово или короткая фраза',
                      },
                      group: {
                        type: Type.STRING,
                        enum: ['technologies', 'tasks', 'domain', 'soft_skills', 'conditions'],
                      },
                      level: {
                        type: Type.STRING,
                        enum: ['required', 'plus'],
                      },
                    },
                    required: ['term', 'group', 'level'],
                  },
                },
              },
              required: ['vacancyId', 'keywords'],
            },
          },
        },
      }),
  });

  const rawText = (response.text ?? '').trim();
  if (!rawText) {
    throw new TruncatedJsonResponseError('Получен пустой JSON-ответ от модели Gemini.');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new TruncatedJsonResponseError(
      `Ответ Gemini оборван или содержит некорректный JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (!Array.isArray(parsed)) {
    throw new TruncatedJsonResponseError('Ответ Gemini имеет некорректную структуру JSON (ожидался массив).');
  }

  const descriptionById = new Map(vacancies.map((v) => [v.id, v.description]));
  const map = new Map<string, ExtractedKeyword[]>();
  const droppedByVacancyId = new Map<string, string[]>();
  for (const item of parsed as Array<{ vacancyId?: string; keywords?: ExtractedKeyword[] }>) {
    if (item && typeof item.vacancyId === 'string' && Array.isArray(item.keywords)) {
      const sanitizedAi = sanitizeExtractedKeywords(item.keywords);
      const description = descriptionById.get(item.vacancyId) ?? '';
      const atsKeywords = extractConversationalAtsKeywords(description);
      const grounded = groundAndVerifyVacancyKeywords({
        aiKeywords: sanitizedAi,
        atsKeywords,
        description,
      });
      map.set(item.vacancyId, grounded.keywords);
      if (grounded.droppedTerms.length > 0) {
        droppedByVacancyId.set(item.vacancyId, grounded.droppedTerms);
      }
    }
  }

  return {
    resultsByVacancyId: map,
    droppedByVacancyId,
    totalTokens: response.usageMetadata?.totalTokenCount ?? 0,
  };
}

export interface SplitRecoveryResult extends BatchExtractionResult {
  splitCount: number;
  failedVacancyErrors: Map<string, unknown>;
  lastError?: unknown;
}

function isFatalBatchStopError(err: unknown): boolean {
  if (!err) return false;
  if (isAbortError(err)) return true;
  const classified = classifyGeminiError(err);
  return (
    classified.reason === 'ai_location_blocked' ||
    classified.reason === 'missing_api_key' ||
    (classified.reason === 'ai_quota' && classified.health === 'quota_exhausted')
  );
}

/**
 * Executes a batch call and automatically splits the batch in half and retries both halves
 * whenever the model returns a truncated / unparseable JSON response.
 * Always preserves results from whichever half succeeded even if the other half fails.
 */
export async function executeBatchWithSplitRecovery(params: {
  batch: Vacancy[];
  runBatch: (subBatch: Vacancy[]) => Promise<BatchExtractionResult>;
  onSplit?: (originalSize: number, leftSize: number, rightSize: number, err: unknown) => void;
  signal?: AbortSignal;
}): Promise<SplitRecoveryResult> {
  const { batch, runBatch, onSplit, signal } = params;
  if (signal?.aborted) {
    throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
  }

  try {
    const res = await runBatch(batch);
    return { ...res, splitCount: 0, failedVacancyErrors: new Map() };
  } catch (err) {
    const shouldSplitBatch =
      batch.length > 1 && (isTruncatedJsonError(err) || err instanceof GroqPayloadTooLargeError);
    if (shouldSplitBatch) {
      const mid = Math.ceil(batch.length / 2);
      const left = batch.slice(0, mid);
      const right = batch.slice(mid);
      onSplit?.(batch.length, left.length, right.length, err);

      const merged = new Map<string, ExtractedKeyword[]>();
      const mergedDropped = new Map<string, string[]>();
      const failedVacancyErrors = new Map<string, unknown>();
      let totalTokens = 0;
      let splitCount = 1;
      let lastError: unknown;
      let stopRight = false;

      try {
        const leftRes = await executeBatchWithSplitRecovery({
          batch: left,
          runBatch,
          onSplit,
          signal,
        });
        for (const [id, kw] of leftRes.resultsByVacancyId.entries()) {
          merged.set(id, kw);
        }
        if (leftRes.droppedByVacancyId) {
          for (const [id, dropped] of leftRes.droppedByVacancyId.entries()) {
            mergedDropped.set(id, dropped);
          }
        }
        for (const [id, subErr] of leftRes.failedVacancyErrors.entries()) {
          failedVacancyErrors.set(id, subErr);
        }
        totalTokens += leftRes.totalTokens;
        splitCount += leftRes.splitCount;
        if (leftRes.lastError !== undefined) {
          lastError = leftRes.lastError;
          if (isFatalBatchStopError(leftRes.lastError)) {
            stopRight = true;
          }
        }
      } catch (leftErr) {
        lastError = leftErr;
        for (const v of left) {
          failedVacancyErrors.set(v.id, leftErr);
        }
        if (isFatalBatchStopError(leftErr)) {
          stopRight = true;
          for (const v of right) {
            failedVacancyErrors.set(v.id, leftErr);
          }
        }
      }

      if (!stopRight) {
        if (signal?.aborted) {
          const abortErr = Object.assign(new Error('Aborted'), { name: 'AbortError' });
          lastError = abortErr;
          for (const v of right) {
            failedVacancyErrors.set(v.id, abortErr);
          }
        } else {
          try {
            const rightRes = await executeBatchWithSplitRecovery({
              batch: right,
              runBatch,
              onSplit,
              signal,
            });
            for (const [id, kw] of rightRes.resultsByVacancyId.entries()) {
              merged.set(id, kw);
            }
            if (rightRes.droppedByVacancyId) {
              for (const [id, dropped] of rightRes.droppedByVacancyId.entries()) {
                mergedDropped.set(id, dropped);
              }
            }
            for (const [id, subErr] of rightRes.failedVacancyErrors.entries()) {
              failedVacancyErrors.set(id, subErr);
            }
            totalTokens += rightRes.totalTokens;
            splitCount += rightRes.splitCount;
            if (rightRes.lastError !== undefined) {
              lastError = rightRes.lastError;
            }
          } catch (rightErr) {
            lastError = rightErr;
            for (const v of right) {
              failedVacancyErrors.set(v.id, rightErr);
            }
          }
        }
      }

      // If at least one vacancy succeeded in either half, return partial results so nothing is lost
      if (merged.size > 0) {
        return {
          resultsByVacancyId: merged,
          droppedByVacancyId: mergedDropped,
          totalTokens,
          splitCount,
          failedVacancyErrors,
          lastError,
        };
      }

      throw lastError ?? err;
    }
    throw err;
  }
}
