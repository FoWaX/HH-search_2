import crypto from 'node:crypto';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import { sanitizeExtractedKeywords } from '../shared/analytics';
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

const PROMPT_VERSION = 'v1-ru-atomic-4groups';
export const DEFAULT_GEMINI_MODEL: AllowedGeminiModel = 'gemini-4-hydrogen';
export const ALLOWED_GEMINI_MODELS: ReadonlyArray<AllowedGeminiModel> = [
  'gemini-4-hydrogen',
  'gemini-3.5-flash-lite',
];

export function resolveGeminiModel(requested?: string): AllowedGeminiModel {
  if (requested === 'gemini-3.5-flash-lite') return 'gemini-3.5-flash-lite';
  return DEFAULT_GEMINI_MODEL;
}

export function isGeminiConfigured(): boolean {
  const key = process.env.GEMINI_API_KEY?.trim();
  return Boolean(key && key !== 'MY_GEMINI_API_KEY');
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
  totalTokens: number;
}

export interface ClassifiedGeminiError {
  reason: IncompleteReason;
  health: GeminiModelHealth;
  quotaScope?: GeminiQuotaScope;
  message: string;
  retryable: boolean;
}

/**
 * Classifies Gemini API errors into clear Russian messages, health states, and stop reasons.
 * Distinguishes daily RPD exhaustion (do not retry) from per-minute RPM throttling (safe to retry after backoff).
 */
export function classifyGeminiError(err: unknown): ClassifiedGeminiError {
  const msg = err instanceof Error ? err.message : String(err);
  const lower = msg.toLowerCase();

  if (
    msg === 'MISSING_API_KEY' ||
    lower.includes('api_key_invalid') ||
    lower.includes('permission_denied') ||
    lower.includes('403') ||
    lower.includes('401')
  ) {
    return {
      reason: 'missing_api_key',
      health: 'error',
      message:
        'Ключ GEMINI_API_KEY не задан или недействителен. Проверьте переменную окружения GEMINI_API_KEY на сервере (или в .env при локальном запуске).',
      retryable: false,
    };
  }

  if (
    lower.includes('429') ||
    lower.includes('resource_exhausted') ||
    lower.includes('quota') ||
    lower.includes('rate limit')
  ) {
    const isDailyExhausted =
      lower.includes('perday') ||
      lower.includes('per_day') ||
      lower.includes('daily') ||
      lower.includes('limit: 0') ||
      lower.includes('requestsperday') ||
      lower.includes('free_tier_requests');

    if (isDailyExhausted) {
      return {
        reason: 'ai_quota',
        health: 'quota_exhausted',
        quotaScope: 'daily',
        message:
          'Дневной лимит запросов выбранной модели Gemini исчерпан (429 RESOURCE_EXHAUSTED). Повторы остановлены сразу, чтобы не тратить время; переключитесь на другую модель или продолжите после сброса квоты — уже разобранные вакансии сохранены.',
        retryable: false,
      };
    }

    return {
      reason: 'ai_quota',
      health: 'rate_limited',
      quotaScope: 'minute',
      message:
        'Достигнут минутный лимит запросов бесплатного тарифа Gemini API (429 RESOURCE_EXHAUSTED). Подождите 1–2 минуты и нажмите «Повторить неудачные» — уже разобранные вакансии сохранены в кэше.',
      retryable: true,
    };
  }

  if (
    lower.includes('503') ||
    lower.includes('500') ||
    lower.includes('unavailable') ||
    lower.includes('timeout') ||
    lower.includes('fetch failed')
  ) {
    return {
      reason: 'ai_error',
      health: 'error',
      message: `Временная ошибка соединения с Gemini API: ${msg}`,
      retryable: true,
    };
  }

  return {
    reason: 'ai_error',
    health: 'error',
    message: `Ошибка разбора через Gemini API: ${msg}`,
    retryable: false,
  };
}

/**
 * Splits vacancies into free-tier friendly batches bounded by both item count and character budget.
 */
export function buildAnalysisBatches(
  vacancies: Vacancy[],
  maxItemsPerBatch = 3,
  maxCharsPerBatch = 12000,
): Vacancy[][] {
  const boundedItems = Math.max(1, Math.min(5, maxItemsPerBatch));
  const batches: Vacancy[][] = [];
  let current: Vacancy[] = [];
  let currentChars = 0;

  for (const v of vacancies) {
    const snippetLen = Math.min(v.description.length, 4500);
    if (
      current.length > 0 &&
      (current.length >= boundedItems || currentChars + snippetLen > maxCharsPerBatch)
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
  const boundedBatchSize = Math.max(1, Math.min(5, Number(params.batchSize) || 3));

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

  const batches = buildAnalysisBatches(uncached, boundedBatchSize);
  const requiredRequests = batches.length;

  // Approximate token count for Russian/technical text (~3.2 chars/token + ~550 system prompt tokens per batch)
  let estimatedInputTokens = 0;
  for (const batch of batches) {
    const chars = batch.reduce((sum, v) => sum + Math.min(v.description.length, 4500) + v.title.length + 80, 0);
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
export async function probeGeminiModel(model: AllowedGeminiModel): Promise<{
  ok: boolean;
  health: GeminiModelHealth;
  quotaScope?: GeminiQuotaScope;
  message: string;
  totalTokens: number;
  consumeRequest: boolean;
}> {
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
    const response = await ai.models.generateContent({
      model,
      contents: 'Ответь ровно одним словом: ОК',
      config: {
        ...(model === 'gemini-4-hydrogen'
          ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }
          : {}),
      },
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
      totalTokens: 0,
      consumeRequest: false,
    };
  }
}

/**
 * Extracts structured atomic keywords for a batch of vacancies in a single Gemini API call.
 */
export async function analyzeVacancyBatch(
  vacancies: Vacancy[],
  model = DEFAULT_GEMINI_MODEL,
): Promise<BatchExtractionResult> {
  const ai = getGeminiClient();

  const payloadText = vacancies
    .map((v, idx) => {
      const trimmedDesc = v.description.slice(0, 4500);
      return [
        `=== ВАКАНСИЯ ${idx + 1} ===`,
        `vacancyId: ${v.id}`,
        `Название: ${v.title}`,
        `Описание:\n${trimmedDesc}`,
      ].join('\n');
    })
    .join('\n\n');

  const systemInstruction = `Ты — аналитик рынка труда в России. Извлеки ВСЕ ключевые требования, технологии, задачи, предметную область и личные качества из каждого описания вакансии.

Строгие правила:
1. В поле "term" указывай СТРОГО ОДНО ключевое слово или одну короткую фразу (1–4 слова). НИКОГДА не склеивай несколько навыков через запятую или слэш в одном элементе (вместо "Docker, Kubernetes" верни два отдельных элемента; допустимы только неделимые термины вроде "CI/CD", "UI/UX", "TCP/IP").
2. Сохраняй точные названия технологий (Java, JavaScript, TypeScript, C#, C++, PostgreSQL, React и т.д.). Не сокращай "JavaScript" до "Java".
3. Каждому элементу назначь ровно одну группу "group":
   - "technologies": языки программирования, фреймворки, библиотеки, БД, брокеры, инструменты, протоколы, методологии разработки.
   - "tasks": конкретные обязанности, процессы, зоны ответственности (например: "Код-ревью", "Оптимизация производительности", "Написание unit-тестов", "Проектирование архитектуры").
   - "domain": предметная область, индустрия, тип продукта (например: "Финтех", "E-commerce", "B2B SaaS", "Высоконагруженные системы", "Логистика").
   - "soft_skills": личные качества и навыки взаимодействия (например: "Самостоятельность", "Работа в команде", "Менторство", "Системное мышление").
4. Каждому элементу назначь уровень "level":
   - "required": обязательное требование или основная задача.
   - "plus": указано как "будет плюсом", "желательно", "преимущество", "приветствуется".
5. Верни JSON-массив, содержащий результат для каждого переданного vacancyId.`;

  const response = await ai.models.generateContent({
    model,
    contents: payloadText,
    config: {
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
                    enum: ['technologies', 'tasks', 'domain', 'soft_skills'],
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
  });

  const rawText = (response.text ?? '[]').trim();
  const parsed = JSON.parse(rawText) as Array<{
    vacancyId?: string;
    keywords?: ExtractedKeyword[];
  }>;

  const map = new Map<string, ExtractedKeyword[]>();
  if (Array.isArray(parsed)) {
    for (const item of parsed) {
      if (item && typeof item.vacancyId === 'string' && Array.isArray(item.keywords)) {
        map.set(item.vacancyId, sanitizeExtractedKeywords(item.keywords));
      }
    }
  }

  return {
    resultsByVacancyId: map,
    totalTokens: response.usageMetadata?.totalTokenCount ?? 0,
  };
}
