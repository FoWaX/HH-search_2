import test from 'node:test';
import assert from 'node:assert/strict';
import {
  GroqApiError,
  GroqPayloadTooLargeError,
  GroqTruncatedJsonError,
  analyzeVacancyBatchWithGroq,
  callGroqChatCompletion,
  parseGroqVacancyJson,
} from './groqAnalyzer';
import { RequestTimeoutError } from './requestControl';
import {
  EXTRACTION_SYSTEM_INSTRUCTION,
  classifyGeminiError,
  estimateAnalysisForVacancies,
  executeBatchWithSplitRecovery,
} from './geminiAnalyzer';
import { buildGroqSystemInstruction } from './groqAnalyzer';
import { MAX_GROQ_BATCH_CHARS } from '../shared/constants';
import type { GeminiModelUsageState, Vacancy } from '../shared/types';

function makeVacancy(id: string, description: string): Vacancy {
  return {
    id,
    title: `Инженер ${id}`,
    company: 'ТестТех',
    area: 'Москва',
    experience: 'От 1 года до 3 лет',
    description,
    keySkills: [],
    source: 'manual',
    collectedAt: '2026-01-01T00:00:00.000Z',
    analysisStatus: 'pending',
    extractedKeywords: [],
  };
}

function makeGroqUsage(overrides: Partial<GeminiModelUsageState> = {}): GeminiModelUsageState {
  return {
    model: 'openai/gpt-oss-120b',
    provider: 'groq',
    requestsToday: 0,
    tokensToday: 0,
    requestsLastMinute: 0,
    dailyLimit: 100,
    remainingEstimate: 100,
    lastStatus: 'unknown',
    ...overrides,
  };
}

test('parseGroqVacancyJson handles { items }, raw arrays, <think> blocks, markdown fences, and rejects truncated JSON', () => {
  const fromItems = parseGroqVacancyJson(
    JSON.stringify({
      items: [
        {
          vacancyId: 'v1',
          keywords: [{ term: 'PostgreSQL', group: 'technologies', level: 'required' }],
        },
      ],
    }),
  );
  assert.equal(fromItems.length, 1);
  assert.equal(fromItems[0].vacancyId, 'v1');

  const fromReasoningFence = parseGroqVacancyJson(`<think>
Analyzing requirements carefully...
</think>
\`\`\`json
[{"vacancyId":"v2","keywords":[{"term":"Docker","group":"technologies","level":"plus"}]}]
\`\`\``);
  assert.equal(fromReasoningFence.length, 1);
  assert.equal(fromReasoningFence[0].vacancyId, 'v2');

  assert.throws(
    () => parseGroqVacancyJson('{"items":[{"vacancyId":"v1","keywords":[{"term":"Go"'),
    (err) => err instanceof GroqTruncatedJsonError,
  );
});

test('analyzeVacancyBatchWithGroq sends OpenAI-compatible json_object request, enriches ATS keywords, and throws on finish_reason=length truncation', async () => {
  let capturedUrl = '';
  let capturedHeaders: Record<string, string> = {};
  let capturedBody: Record<string, unknown> = {};

  const v1 = makeVacancy(
    'v1',
    'Нужен бэкенд-разработчик: Python, FastAPI, Docker, мониторинг логов, дежурства и релизы в прод.',
  );
  const v2 = makeVacancy('v2', 'Опыт с PostgreSQL и CI/CD.');

  const fakeFetch: typeof fetch = async (input, init) => {
    capturedUrl = String(input);
    capturedHeaders = (init?.headers as Record<string, string>) ?? {};
    capturedBody = JSON.parse(String(init?.body ?? '{}'));

    return new Response(
      JSON.stringify({
        choices: [
          {
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                items: [
                  {
                    vacancyId: 'v1',
                    keywords: [
                      { term: 'Python', group: 'technologies', level: 'required' },
                      { term: 'FastAPI', group: 'technologies', level: 'required' },
                    ],
                  },
                  {
                    vacancyId: 'v2',
                    keywords: [{ term: 'PostgreSQL', group: 'technologies', level: 'required' }],
                  },
                ],
              }),
            },
          },
        ],
        usage: { total_tokens: 420 },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  };

  const result = await analyzeVacancyBatchWithGroq({
    vacancies: [v1, v2],
    model: 'openai/gpt-oss-120b',
    systemInstruction: 'Извлеки ключевые навыки.',
    fetchImpl: fakeFetch,
    apiKey: 'gsk_test_fake_secret_token_123456',
  });

  assert.equal(capturedUrl, 'https://api.groq.com/openai/v1/chat/completions');
  assert.equal(capturedHeaders.Authorization, 'Bearer gsk_test_fake_secret_token_123456');
  assert.deepEqual(capturedBody.response_format, { type: 'json_object' });
  assert.equal(capturedBody.model, 'openai/gpt-oss-120b');
  assert.equal(capturedBody.reasoning_effort, 'low');
  assert.equal(result.totalTokens, 420);
  assert.equal(result.resultsByVacancyId.size, 2);

  const v1Terms = (result.resultsByVacancyId.get('v1') ?? []).map((k) => k.term.toLowerCase());
  assert.equal(v1Terms.includes('python'), true);
  assert.equal(v1Terms.includes('релизы'), true);

  // If Groq hits length limit with fewer vacancies than requested -> throws GroqTruncatedJsonError
  const truncatedFetch: typeof fetch = async () =>
    new Response(
      JSON.stringify({
        choices: [
          {
            finish_reason: 'length',
            message: {
              content: JSON.stringify({
                items: [{ vacancyId: 'v1', keywords: [{ term: 'Python', group: 'technologies', level: 'required' }] }],
              }),
            },
          },
        ],
        usage: { total_tokens: 180 },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );

  await assert.rejects(
    () =>
      analyzeVacancyBatchWithGroq({
        vacancies: [v1, v2],
        model: 'qwen/qwen3.8-27b',
        systemInstruction: 'Извлеки ключевые навыки.',
        fetchImpl: truncatedFetch,
        apiKey: 'gsk_test_fake_secret_token_123456',
      }),
    (err) => err instanceof GroqTruncatedJsonError,
  );
});

test('classifyGeminiError accurately classifies Groq missing key, 401 + gsk_ redaction, 413, 429 TPM vs TPD, and 503', () => {
  const missingErr = classifyGeminiError(new Error('MISSING_GROQ_API_KEY'));
  assert.equal(missingErr.reason, 'missing_api_key');
  assert.equal(missingErr.retryable, false);
  assert.equal(missingErr.message.includes('GROQ_API_KEY'), true);

  const invalidKeyErr = classifyGeminiError(
    new GroqApiError({
      message: 'Invalid API Key gsk_1234567890abcdef1234567890',
      httpStatus: 401,
      apiCode: 'invalid_api_key',
    }),
  );
  assert.equal(invalidKeyErr.reason, 'missing_api_key');
  assert.equal(invalidKeyErr.message.includes('GROQ_API_KEY'), true);
  assert.equal(invalidKeyErr.rawDetail.includes('gsk_1234567890'), false);
  assert.equal(invalidKeyErr.rawDetail.includes('[REDACTED_GROQ_KEY]'), true);

  const payloadTooLarge = classifyGeminiError(
    new GroqPayloadTooLargeError('Request too large for model on tokens per minute (TPM): Limit 8000, Requested 9200'),
  );
  assert.equal(payloadTooLarge.httpStatus, 413);
  assert.equal(payloadTooLarge.health, 'rate_limited');
  assert.equal(payloadTooLarge.quotaScope, 'minute');
  assert.equal(payloadTooLarge.message.includes('413'), true);

  const tpmErr = classifyGeminiError(
    new GroqApiError({
      message: 'Rate limit reached on tokens per minute (TPM): Limit 8000, Used 7900, Requested 500. Please try again in 4.32s.',
      httpStatus: 429,
      retryAfterSec: 5,
    }),
  );
  assert.equal(tpmErr.reason, 'ai_quota');
  assert.equal(tpmErr.health, 'rate_limited');
  assert.equal(tpmErr.quotaScope, 'minute');
  assert.equal(tpmErr.retryable, true);
  assert.equal(tpmErr.retryAfterSec, 5);
  assert.equal(tpmErr.message.includes('Groq'), true);

  const tpdErr = classifyGeminiError(
    new GroqApiError({
      message: 'Rate limit reached on requests per day (RPD): Limit 100, Used 100.',
      httpStatus: 429,
    }),
  );
  assert.equal(tpdErr.reason, 'ai_quota');
  assert.equal(tpdErr.health, 'quota_exhausted');
  assert.equal(tpdErr.quotaScope, 'daily');
  assert.equal(tpdErr.retryable, false);
  assert.equal(tpdErr.message.includes('Groq'), true);

  const unavailableErr = classifyGeminiError(
    new GroqApiError({
      message: 'Service temporarily unavailable',
      httpStatus: 503,
    }),
  );
  assert.equal(unavailableErr.httpStatus, 503);
  assert.equal(unavailableErr.retryable, true);
  assert.equal(unavailableErr.message.includes('Groq'), true);
});

test('executeBatchWithSplitRecovery splits Groq 413 Payload Too Large batches in half and saves both halves', async () => {
  const vacancies = [
    makeVacancy('g1', 'Python и FastAPI'),
    makeVacancy('g2', 'Docker и Kubernetes'),
    makeVacancy('g3', 'PostgreSQL и Redis'),
    makeVacancy('g4', 'Kafka и ClickHouse'),
  ];

  const seenBatchSizes: number[] = [];
  const res = await executeBatchWithSplitRecovery({
    batch: vacancies,
    runBatch: async (sub) => {
      seenBatchSizes.push(sub.length);
      if (sub.length > 2) {
        throw new GroqPayloadTooLargeError('Request too large (413)');
      }
      const map = new Map();
      for (const v of sub) {
        map.set(v.id, [{ term: 'Python', group: 'technologies', level: 'required' }]);
      }
      return { resultsByVacancyId: map, totalTokens: sub.length * 90 };
    },
  });

  assert.deepEqual(seenBatchSizes, [4, 2, 2]);
  assert.equal(res.splitCount, 1);
  assert.equal(res.resultsByVacancyId.size, 4);
  assert.equal(res.totalTokens, 360);
});

test('analyzeVacancyBatchWithGroq recovers from 400 json_validate_failed on 1 vacancy by falling back to plain JSON parsing and ignores x-ratelimit-reset-tokens on 400', async () => {
  const seenResponseFormats: Array<unknown> = [];
  const v1 = makeVacancy('v1', 'Нужен Python и PostgreSQL для backend.');

  const fallbackFetch: typeof fetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    seenResponseFormats.push(body.response_format ?? null);
    if (body.response_format) {
      return new Response(
        JSON.stringify({
          error: {
            code: 'json_validate_failed',
            type: 'invalid_request_error',
            message: 'Failed to validate JSON. Please adjust your prompt.',
          },
        }),
        {
          status: 400,
          headers: {
            'Content-Type': 'application/json',
            'x-ratelimit-reset-tokens': '52s',
          },
        },
      );
    }
    return new Response(
      JSON.stringify({
        choices: [
          {
            finish_reason: 'stop',
            message: {
              content: '```json\n{"items":[{"vacancyId":"v1","keywords":[{"term":"Python","group":"technologies","level":"required"}]}]}\n```',
            },
          },
        ],
        usage: { total_tokens: 310 },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  };

  const recovered = await analyzeVacancyBatchWithGroq({
    vacancies: [v1],
    model: 'openai/gpt-oss-120b',
    systemInstruction: 'Извлеки навыки.',
    fetchImpl: fallbackFetch,
    apiKey: 'gsk_test_fake_secret_token_123456',
  });

  assert.deepEqual(seenResponseFormats, [{ type: 'json_object' }, null]);
  assert.equal(recovered.resultsByVacancyId.get('v1')?.some((k) => k.term === 'Python'), true);

  // Also ensure multi-vacancy batch throws GroqTruncatedJsonError on json_validate_failed so split recovery halves it
  const multiFailFetch: typeof fetch = async () =>
    new Response(
      JSON.stringify({
        error: {
          code: 'json_validate_failed',
          type: 'invalid_request_error',
          message: 'Failed to generate JSON.',
        },
      }),
      {
        status: 400,
        headers: { 'Content-Type': 'application/json', 'x-ratelimit-reset-tokens': '52s' },
      },
    );

  await assert.rejects(
    () =>
      analyzeVacancyBatchWithGroq({
        vacancies: [v1, makeVacancy('v2', 'Docker и Redis.')],
        model: 'openai/gpt-oss-120b',
        systemInstruction: 'Извлеки навыки.',
        fetchImpl: multiFailFetch,
        apiKey: 'gsk_test_fake_secret_token_123456',
      }),
    (err) => err instanceof GroqTruncatedJsonError,
  );

  // And if a 400 GroqApiError reaches classifyGeminiError, it must NOT attach a bogus retryAfterSec
  let caughtErr: unknown;
  try {
    await analyzeVacancyBatchWithGroq({
      vacancies: [v1],
      model: 'openai/gpt-oss-120b',
      systemInstruction: 'Извлеки навыки.',
      fetchImpl: multiFailFetch,
      apiKey: 'gsk_test_fake_secret_token_123456',
    });
  } catch (err) {
    caughtErr = err;
  }
  const classified400 = classifyGeminiError(caughtErr);
  assert.equal(classified400.httpStatus, 400);
  assert.equal(classified400.retryAfterSec, undefined);
  assert.equal(classified400.message.includes('повтор через'), false);
  assert.equal(classified400.message.includes('json_validate_failed'), true);
});

test('estimateAnalysisForVacancies uses MAX_GROQ_BATCH_CHARS (9500) for Groq models vs 55000 for Gemini', () => {
  // 3 vacancies x 4000 chars = 12000 chars total
  const vacancies = [
    makeVacancy('v1', 'A'.repeat(4000)),
    makeVacancy('v2', 'B'.repeat(4000)),
    makeVacancy('v3', 'C'.repeat(4000)),
  ];

  assert.equal(MAX_GROQ_BATCH_CHARS, 9500);

  // For Groq with batchSize=3: 2*4000=8000 <= 9500, adding 3rd=12000 > 9500 => splits into 2 batches [2, 1]
  const groqEstimate = estimateAnalysisForVacancies({
    vacancies,
    cachedHashes: new Set(),
    model: 'openai/gpt-oss-120b',
    batchSize: 3,
    modelUsage: makeGroqUsage(),
  });
  assert.equal(groqEstimate.provider, 'groq');
  assert.equal(groqEstimate.requiredRequests, 2);

  // For Gemini with batchSize=3: 12000 <= 55000 => fits in 1 batch
  const geminiEstimate = estimateAnalysisForVacancies({
    vacancies,
    cachedHashes: new Set(),
    model: 'gemini-4-hydrogen',
    batchSize: 3,
    modelUsage: {
      model: 'gemini-4-hydrogen',
      provider: 'gemini',
      requestsToday: 0,
      tokensToday: 0,
      requestsLastMinute: 0,
      dailyLimit: 20,
      remainingEstimate: 20,
      lastStatus: 'unknown',
    },
  });
  assert.equal(geminiEstimate.provider, 'gemini');
  assert.equal(geminiEstimate.requiredRequests, 1);
});

test('Item 1 & Item 2 & Item 6 (Groq): buildGroqSystemInstruction has no copyable examples and analyzeVacancyBatchWithGroq drops hallucinations and corrects levels', async () => {
  const groqPrompt = buildGroqSystemInstruction(EXTRACTION_SYSTEM_INSTRUCTION);
  const lowerPrompt = groqPrompt.toLowerCase();
  assert.equal(lowerPrompt.includes('conditions'), true);
  for (const forbidden of ['фичи', 'багфиксинг', 'деплой', 'мониторинг', 'техдолг', 'kpi', 'sla', 'roi']) {
    assert.equal(lowerPrompt.includes(forbidden), false, `Groq prompt must not include "${forbidden}"`);
  }

  const cupVacancy = makeVacancy(
    'cup-groq',
    [
      'Ключевые обязанности:',
      '• Разработка на Python и Frappe.',
      '• Проектирование структуры данных, API и интеграций.',
      'Будет преимуществом:',
      '• Знание Docker, CI/CD, Git.',
    ].join('\n'),
  );

  const mockFetch: typeof fetch = async () =>
    new Response(
      JSON.stringify({
        choices: [
          {
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                items: [
                  {
                    vacancyId: 'cup-groq',
                    keywords: [
                      { term: 'Python', group: 'technologies', level: 'required' },
                      { term: 'интеграции', group: 'tasks', level: 'plus' },
                      { term: 'Docker', group: 'technologies', level: 'plus' },
                      { term: 'фичи', group: 'tasks', level: 'required' },
                      { term: 'багфиксинг', group: 'tasks', level: 'required' },
                      { term: 'техдолг', group: 'tasks', level: 'plus' },
                    ],
                  },
                ],
              }),
            },
          },
        ],
        usage: { total_tokens: 300 },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );

  const result = await analyzeVacancyBatchWithGroq({
    vacancies: [cupVacancy],
    model: 'openai/gpt-oss-120b',
    systemInstruction: EXTRACTION_SYSTEM_INSTRUCTION,
    fetchImpl: mockFetch,
    apiKey: 'gsk_test_fake_secret_token_123456',
  });

  const dropped = new Set(result.droppedByVacancyId?.get('cup-groq') ?? []);
  assert.deepEqual(Array.from(dropped).sort(), ['багфиксинг', 'техдолг', 'фичи']);

  const keywords = result.resultsByVacancyId.get('cup-groq') ?? [];
  const byTerm = new Map(keywords.map((k) => [k.term.toLowerCase(), k]));
  assert.equal(byTerm.has('фичи'), false);
  assert.equal(byTerm.get('интеграции')?.level, 'required');
  assert.equal(byTerm.get('docker')?.level, 'plus');
});

test('callGroqChatCompletion forwards AbortSignal to fetchImpl and throws RequestTimeoutError on hang', async () => {
  let receivedSignal: AbortSignal | null | undefined;
  const hangingFetch: typeof fetch = async (_url, init) => {
    receivedSignal = init?.signal;
    return new Promise(() => {});
  };

  await assert.rejects(
    () =>
      callGroqChatCompletion({
        model: 'openai/gpt-oss-120b',
        messages: [{ role: 'user', content: 'ping' }],
        fetchImpl: hangingFetch,
        apiKey: 'gsk_test_fake_secret_token_123456',
        timeoutMs: 50,
      }),
    (err) => err instanceof RequestTimeoutError && err.providerLabel === 'Groq',
  );

  assert.equal(receivedSignal?.aborted, true, 'fetch AbortSignal must be aborted when timeout fires');

  const classified = classifyGeminiError(new RequestTimeoutError(90_000, 'Groq'));
  assert.equal(classified.httpStatus, 504);
  assert.equal(classified.retryable, false);
  assert.equal(classified.message.includes('Groq API'), true);
});

