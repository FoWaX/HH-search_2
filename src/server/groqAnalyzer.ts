import { sanitizeExtractedKeywords } from '../shared/analytics';
import { extractConversationalAtsKeywords } from '../shared/atsKeywords';
import { MAX_DESCRIPTION_CHARS } from '../shared/constants';
import { groundAndVerifyVacancyKeywords } from '../shared/grounding';
import type { AllowedGeminiModel, ExtractedKeyword, Vacancy } from '../shared/types';
import {
  DEFAULT_AI_REQUEST_TIMEOUT_MS,
  runWithAbortAndTimeout,
} from './requestControl';

export const GROQ_API_URL = 'https://api.groq.com/openai/v1/chat/completions';

export class GroqApiError extends Error {
  readonly httpStatus: number;
  readonly retryAfterSec?: number;
  readonly apiCode?: string;
  readonly apiType?: string;

  constructor(params: {
    message: string;
    httpStatus: number;
    retryAfterSec?: number;
    apiCode?: string;
    apiType?: string;
  }) {
    super(params.message);
    this.name = 'GroqApiError';
    this.httpStatus = params.httpStatus;
    this.retryAfterSec = params.retryAfterSec;
    this.apiCode = params.apiCode;
    this.apiType = params.apiType;
  }
}

export class GroqPayloadTooLargeError extends GroqApiError {
  readonly isPayloadTooLarge = true;

  constructor(message: string, retryAfterSec?: number) {
    super({
      message,
      httpStatus: 413,
      retryAfterSec,
      apiCode: 'payload_too_large',
      apiType: 'tokens',
    });
    this.name = 'GroqPayloadTooLargeError';
  }
}

export class GroqTruncatedJsonError extends SyntaxError {
  readonly isTruncatedJson = true;

  constructor(message: string) {
    super(message);
    this.name = 'GroqTruncatedJsonError';
  }
}

export function isGroqConfigured(): boolean {
  const key = process.env.GROQ_API_KEY?.trim();
  return Boolean(key && key !== 'MY_GROQ_API_KEY');
}

function getGroqApiKey(): string {
  const key = process.env.GROQ_API_KEY?.trim();
  if (!key || key === 'MY_GROQ_API_KEY') {
    throw new Error('MISSING_GROQ_API_KEY');
  }
  return key;
}

export function buildGroqSystemInstruction(baseInstruction: string): string {
  return `${baseInstruction}

Формат ответа — строго валидный JSON-объект (без markdown-обёрток и без пояснений до или после JSON) следующего вида:
{
  "items": [
    {
      "vacancyId": "строковый id вакансии из входных данных",
      "keywords": [
        {
          "term": "Ровно одно ключевое слово или короткая фраза",
          "group": "technologies | tasks | domain | soft_skills | conditions",
          "level": "required | plus"
        }
      ]
    }
  ]
}`;
}

export function stripReasoningAndMarkdown(raw: string): string {
  let cleaned = raw.trim();
  // Remove <think>...</think> blocks if reasoning model outputs thoughts
  cleaned = cleaned.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  // Strip optional ```json ... ``` fences
  const fenceMatch = cleaned.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenceMatch) {
    cleaned = fenceMatch[1].trim();
  }
  return cleaned;
}

export function parseGroqVacancyJson(rawText: string): Array<{ vacancyId?: string; keywords?: ExtractedKeyword[] }> {
  const cleaned = stripReasoningAndMarkdown(rawText);
  if (!cleaned) {
    throw new GroqTruncatedJsonError('Получен пустой JSON-ответ от модели Groq.');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch (err) {
    // Attempt recovery if model added trailing/leading non-JSON text around object/array
    const firstBrace = cleaned.indexOf('{');
    const lastBrace = cleaned.lastIndexOf('}');
    const firstBracket = cleaned.indexOf('[');
    const lastBracket = cleaned.lastIndexOf(']');
    let recovered = false;

    if (firstBrace >= 0 && lastBrace > firstBrace) {
      try {
        parsed = JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
        recovered = true;
      } catch {
        // Fall through
      }
    }
    if (!recovered && firstBracket >= 0 && lastBracket > firstBracket) {
      try {
        parsed = JSON.parse(cleaned.slice(firstBracket, lastBracket + 1));
        recovered = true;
      } catch {
        // Fall through
      }
    }
    if (!recovered) {
      throw new GroqTruncatedJsonError(
        `Ответ Groq оборван или содержит некорректный JSON: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  if (Array.isArray(parsed)) {
    return parsed as Array<{ vacancyId?: string; keywords?: ExtractedKeyword[] }>;
  }

  if (parsed && typeof parsed === 'object') {
    const rec = parsed as Record<string, unknown>;
    for (const key of ['items', 'vacancies', 'results', 'data']) {
      if (Array.isArray(rec[key])) {
        return rec[key] as Array<{ vacancyId?: string; keywords?: ExtractedKeyword[] }>;
      }
    }
    if (typeof rec.vacancyId === 'string' && Array.isArray(rec.keywords)) {
      return [rec as { vacancyId?: string; keywords?: ExtractedKeyword[] }];
    }
  }

  throw new GroqTruncatedJsonError(
    'Ответ Groq имеет некорректную структуру JSON (ожидался объект с полем items).',
  );
}

function parseGroqRetryAfterSeconds(headerVal: string | null, message: string): number | undefined {
  if (headerVal) {
    const n = Number(headerVal);
    if (Number.isFinite(n) && n > 0) return Math.ceil(n);
    const secMatch = headerVal.match(/(\d+(?:\.\d+)?)\s*s/i);
    if (secMatch) {
      const val = Number(secMatch[1]);
      if (Number.isFinite(val) && val > 0) return Math.ceil(val);
    }
  }
  const msgMatch = message.match(/try again in\s+(\d+(?:\.\d+)?)\s*s/i);
  if (msgMatch) {
    const val = Number(msgMatch[1]);
    if (Number.isFinite(val) && val > 0) return Math.ceil(val);
  }
  return undefined;
}

async function parseGroqHttpError(res: Response): Promise<GroqApiError> {
  const retryHeader =
    res.status === 429 || res.status === 503
      ? res.headers.get('retry-after') || res.headers.get('x-ratelimit-reset-tokens')
      : null;
  const rawBody = await res.text().catch(() => '');
  let apiMessage = rawBody.trim();
  let apiCode: string | undefined;
  let apiType: string | undefined;

  if (rawBody) {
    try {
      const parsed = JSON.parse(rawBody) as {
        error?: { message?: string; code?: string; type?: string };
      };
      if (parsed?.error) {
        if (typeof parsed.error.message === 'string') apiMessage = parsed.error.message;
        if (typeof parsed.error.code === 'string') apiCode = parsed.error.code;
        if (typeof parsed.error.type === 'string') apiType = parsed.error.type;
      }
    } catch {
      // Keep rawBody text
    }
  }

  const retryAfterSec =
    res.status === 429 || res.status === 503
      ? parseGroqRetryAfterSeconds(retryHeader, apiMessage)
      : undefined;
  const fullPayload = JSON.stringify({
    error: {
      code: res.status,
      status: res.status === 503 ? 'UNAVAILABLE' : apiCode || `HTTP_${res.status}`,
      type: apiType,
      message: apiMessage || `Groq HTTP ${res.status}`,
    },
  });

  if (res.status === 413 || apiMessage.toLowerCase().includes('request too large')) {
    return new GroqPayloadTooLargeError(fullPayload, retryAfterSec);
  }

  return new GroqApiError({
    message: fullPayload,
    httpStatus: res.status,
    retryAfterSec,
    apiCode,
    apiType,
  });
}

export function getDefaultReasoningEffort(model: AllowedGeminiModel): 'none' | 'low' | undefined {
  if (model === 'openai/gpt-oss-120b' || model === 'openai/gpt-oss-20b') {
    return 'low';
  }
  if (model === 'qwen/qwen3.8-27b') {
    return 'none';
  }
  return undefined;
}

export function isGroqJsonValidationError(err: unknown): boolean {
  if (!(err instanceof GroqApiError)) return false;
  if (err.httpStatus !== 400) return false;
  const code = (err.apiCode ?? '').toLowerCase();
  const msg = err.message.toLowerCase();
  return (
    code === 'json_validate_failed' ||
    msg.includes('json_validate_failed') ||
    msg.includes('failed to validate json') ||
    msg.includes('failed to generate json')
  );
}

export async function callGroqChatCompletion(params: {
  model: AllowedGeminiModel;
  messages: Array<{ role: 'system' | 'user'; content: string }>;
  jsonMode?: boolean;
  maxCompletionTokens?: number;
  reasoningEffort?: 'none' | 'low' | 'medium' | 'high';
  fetchImpl?: typeof fetch;
  apiKey?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<{ content: string; finishReason?: string; totalTokens: number }> {
  const key = params.apiKey ?? getGroqApiKey();
  const fetchFn = params.fetchImpl ?? fetch;
  const timeoutMs = params.timeoutMs ?? DEFAULT_AI_REQUEST_TIMEOUT_MS;

  const body: Record<string, unknown> = {
    model: params.model,
    messages: params.messages,
    temperature: 0.1,
  };
  const effort = params.reasoningEffort ?? getDefaultReasoningEffort(params.model);
  if (effort) {
    body.reasoning_effort = effort;
  }
  if (params.jsonMode) {
    body.response_format = { type: 'json_object' };
  }
  if (typeof params.maxCompletionTokens === 'number') {
    body.max_completion_tokens = params.maxCompletionTokens;
  }

  return runWithAbortAndTimeout({
    signal: params.signal,
    timeoutMs,
    providerLabel: 'Groq',
    task: async (reqSignal) => {
      const res = await fetchFn(GROQ_API_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${key}`,
        },
        body: JSON.stringify(body),
        signal: reqSignal,
      });

      if (!res.ok) {
        throw await parseGroqHttpError(res);
      }

      const data = (await res.json()) as {
        choices?: Array<{
          finish_reason?: string;
          message?: { content?: string | null };
        }>;
        usage?: { total_tokens?: number };
      };

      const firstChoice = data.choices?.[0];
      return {
        content: typeof firstChoice?.message?.content === 'string' ? firstChoice.message.content : '',
        finishReason: firstChoice?.finish_reason,
        totalTokens: typeof data.usage?.total_tokens === 'number' ? data.usage.total_tokens : 0,
      };
    },
  });
}

export async function analyzeVacancyBatchWithGroq(params: {
  vacancies: Vacancy[];
  model: AllowedGeminiModel;
  systemInstruction: string;
  fetchImpl?: typeof fetch;
  apiKey?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<{
  resultsByVacancyId: Map<string, ExtractedKeyword[]>;
  droppedByVacancyId: Map<string, string[]>;
  totalTokens: number;
}> {
  const { vacancies, model, systemInstruction, fetchImpl, apiKey, signal, timeoutMs } = params;

  const payloadText = vacancies
    .map((v, idx) => {
      const desc =
        v.description.length <= MAX_DESCRIPTION_CHARS
          ? v.description
          : v.description.slice(0, MAX_DESCRIPTION_CHARS);
      return [
        `=== ВАКАНСИЯ ${idx + 1} ===`,
        `vacancyId: ${v.id}`,
        `Название: ${v.title}`,
        `Описание:\n${desc}`,
      ].join('\n');
    })
    .join('\n\n');

  const messages: Array<{ role: 'system' | 'user'; content: string }> = [
    { role: 'system', content: buildGroqSystemInstruction(systemInstruction) },
    { role: 'user', content: payloadText },
  ];

  let completion: { content: string; finishReason?: string; totalTokens: number };
  try {
    completion = await callGroqChatCompletion({
      model,
      messages,
      jsonMode: true,
      maxCompletionTokens: 4096,
      fetchImpl,
      apiKey,
      signal,
      timeoutMs,
    });
  } catch (err) {
    if (isGroqJsonValidationError(err)) {
      if (vacancies.length > 1) {
        throw new GroqTruncatedJsonError(
          `Groq не смог сформировать валидный JSON для пакета из ${vacancies.length} вакансий — делим пакет.`,
        );
      }
      // Single vacancy: retry once without strict json_object validator so parseGroqVacancyJson can extract JSON cleanly
      completion = await callGroqChatCompletion({
        model,
        messages,
        jsonMode: false,
        maxCompletionTokens: 4096,
        fetchImpl,
        apiKey,
        signal,
        timeoutMs,
      });
    } else {
      throw err;
    }
  }

  let parsedItems: Array<{ vacancyId?: string; keywords?: ExtractedKeyword[] }>;
  try {
    parsedItems = parseGroqVacancyJson(completion.content);
  } catch (err) {
    if (completion.finishReason === 'length' && !(err instanceof GroqTruncatedJsonError)) {
      throw new GroqTruncatedJsonError('Ответ Groq оборвался по лимиту длины (finish_reason=length).');
    }
    throw err;
  }

  if (completion.finishReason === 'length' && parsedItems.length < vacancies.length) {
    throw new GroqTruncatedJsonError(
      `Ответ Groq оборвался (finish_reason=length): получено ${parsedItems.length} из ${vacancies.length} вакансий.`,
    );
  }

  const descriptionById = new Map(vacancies.map((v) => [v.id, v.description]));
  const map = new Map<string, ExtractedKeyword[]>();
  const droppedByVacancyId = new Map<string, string[]>();
  for (const item of parsedItems) {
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
    totalTokens: completion.totalTokens,
  };
}
