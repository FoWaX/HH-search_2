import test from 'node:test';
import assert from 'node:assert/strict';
import { runAnalysis, runCollection } from './jobManager';
import type { GeminiUsageSnapshot, Vacancy, WorkspaceState } from '../shared/types';
import { DEFAULT_STOP_WORDS } from '../shared/constants';

function makeVacancy(id: string): Vacancy {
  return {
    id,
    title: `Инженер ${id}`,
    company: 'Тест',
    area: 'Москва',
    experience: 'От 1 года до 3 лет',
    description: 'Требуется Python, PostgreSQL и Docker для разработки сервисов.',
    keySkills: ['Python'],
    source: 'manual',
    collectedAt: '2026-01-01T00:00:00.000Z',
    analysisStatus: 'pending',
    extractedKeywords: [],
  };
}

test('Item 6: runCollection stops immediately after search captcha/block and makes 0 vacancy detail requests', async () => {
  let searchPageCalls = 0;
  let detailCalls = 0;
  let similarCalls = 0;
  const savedNotices: Array<{ reason?: string; status: string }> = [];

  const page1Html = `
    <div data-qa="vacancy-serp__vacancy"><a data-qa="serp-item__title" href="/vacancy/11111111">One</a></div>
    <div data-qa="vacancy-serp__vacancy"><a data-qa="serp-item__title" href="/vacancy/22222222">Two</a></div>
  `;

  const controller = new AbortController();
  const result = await runCollection(
    {
      mode: 'search',
      query: 'Python',
      areas: ['1'],
      limit: 25,
      includeSimilar: true,
      similarLimit: 5,
    },
    25,
    5,
    controller.signal,
    {
      fetchSearchPage: async () => {
        searchPageCalls += 1;
        if (searchPageCalls === 1) {
          return { ok: true, status: 200, finalUrl: 'https://hh.ru/search/vacancy?page=0', body: page1Html };
        }
        return {
          ok: false,
          status: 200,
          finalUrl: 'https://hh.ru/account/captcha',
          body: 'Подтвердите, что вы не робот',
          block: {
            blocked: true,
            reason: 'captcha',
            message: 'hh.ru запросил капчу.',
          },
        };
      },
      fetchVacancyDetail: async () => {
        detailCalls += 1;
        return { similarIds: [], error: 'should not be called' };
      },
      fetchSimilarIds: async () => {
        similarCalls += 1;
        return { ids: [] };
      },
      upsertVacancies: () => {},
      recordNotice: (n) => savedNotices.push({ reason: n.reason, status: n.status }),
      sleep: async () => true,
    },
  );

  assert.equal(searchPageCalls, 2);
  assert.equal(detailCalls, 0, 'Must NOT open any queued vacancies after search page hit captcha');
  assert.equal(similarCalls, 0, 'Must NOT search similar vacancies after captcha');
  assert.equal(result.stopReason, 'captcha');
  assert.equal(result.collectedPrimary, 0);
  assert.equal(savedNotices[0]?.reason, 'captcha');
});

test('Item 8 & Item 10: runAnalysis stops immediately on first User location is not supported error and counts failed request', async () => {
  const ws: WorkspaceState = {
    vacancies: [makeVacancy('v1'), makeVacancy('v2'), makeVacancy('v3')],
    resumeText: '',
    stopWords: [...DEFAULT_STOP_WORDS],
    synonymGroups: [],
    lastCollectionNotice: null,
    lastAnalysisNotice: null,
    updatedAt: '2026-01-01T00:00:00.000Z',
  };

  let batchApiCalls = 0;
  const recordedOutcomes: Array<{ status: string; consumeRequest?: boolean }> = [];

  const controller = new AbortController();
  const result = await runAnalysis(
    ['v1', 'v2', 'v3'],
    { batchSize: 1, delayMs: 1000, model: 'gemini-4-hydrogen' },
    controller.signal,
    {
      loadWs: () => ws,
      saveWs: (next) => next,
      getCached: () => null,
      setCached: () => {},
      isConfigured: () => true,
      runBatch: async () => {
        batchApiCalls += 1;
        throw new Error(
          JSON.stringify({
            error: {
              code: 400,
              message: 'User location is not supported for the API use.',
              status: 'FAILED_PRECONDITION',
            },
          }),
        );
      },
      recordOutcome: (params) => {
        recordedOutcomes.push({ status: params.status, consumeRequest: params.consumeRequest });
        const snap = makeEmptyUsageSnapshot();
        snap.models['gemini-4-hydrogen'].requestsToday = 1;
        snap.models['gemini-4-hydrogen'].requestsLastMinute = 1;
        snap.models['gemini-4-hydrogen'].remainingEstimate = 19;
        snap.models['gemini-4-hydrogen'].lastStatus = 'error';
        return snap;
      },
      recordNotice: () => {},
      sleep: async () => true,
    },
  );

  // Must stop right after the 1st request (0 retries, batches 2 and 3 never sent)
  assert.equal(batchApiCalls, 1);
  assert.equal(result.stopReason, 'ai_location_blocked');
  assert.equal(result.failed, 1);
  // Item 10: Failed API call must count as a consumed request
  assert.equal(recordedOutcomes.length, 1);
  assert.equal(recordedOutcomes[0].consumeRequest, true);
  // Remaining vacancies stay pending instead of being needlessly failed
  assert.equal(ws.vacancies[0].analysisStatus, 'failed');
  assert.equal(ws.vacancies[1].analysisStatus, 'pending');
  assert.equal(ws.vacancies[2].analysisStatus, 'pending');
});

test('replaceExisting does NOT delete old vacancies on failure and replaces only after at least one new vacancy is fetched', async () => {
  // Scenario A: search hits error / 0 vacancies -> replaceVacancies must NEVER be called
  let storedVacancies: Vacancy[] = [makeVacancy('old-1'), makeVacancy('old-2')];
  let replaceCalls = 0;

  await runCollection(
    { mode: 'search', query: 'Python', areas: ['1'], limit: 5, replaceExisting: true },
    5,
    0,
    new AbortController().signal,
    {
      fetchSearchPage: async () => ({
        ok: false,
        status: 502,
        finalUrl: 'https://hh.ru/search/vacancy',
        body: '',
        error: 'HTTP 502',
      }),
      fetchVacancyDetail: async () => ({ similarIds: [], error: 'unused' }),
      fetchSimilarIds: async () => ({ ids: [] }),
      replaceVacancies: (items) => {
        replaceCalls += 1;
        storedVacancies = [...items];
      },
      upsertVacancies: (items) => {
        storedVacancies.push(...items);
      },
      recordNotice: () => {},
      sleep: async () => true,
    },
  );

  assert.equal(replaceCalls, 0, 'Old vacancies must NOT be replaced when 0 new vacancies were fetched');
  assert.deepEqual(storedVacancies.map((v) => v.id), ['old-1', 'old-2']);

  // Scenario B: 2 new vacancies fetched -> replaceVacancies called once on 1st vacancy, upsertVacancies on 2nd
  const pageHtml = `
    <div data-qa="vacancy-serp__vacancy"><a data-qa="serp-item__title" href="/vacancy/10000001">One</a></div>
    <div data-qa="vacancy-serp__vacancy"><a data-qa="serp-item__title" href="/vacancy/10000002">Two</a></div>
  `;
  let upsertCalls = 0;

  await runCollection(
    { mode: 'search', query: 'Python', areas: ['1'], limit: 2, replaceExisting: true },
    2,
    0,
    new AbortController().signal,
    {
      fetchSearchPage: async () => ({
        ok: true,
        status: 200,
        finalUrl: 'https://hh.ru/search/vacancy?page=0',
        body: pageHtml,
      }),
      fetchVacancyDetail: async (hhId) => ({
        vacancy: makeVacancy(`hh-${hhId}`),
        similarIds: [],
      }),
      fetchSimilarIds: async () => ({ ids: [] }),
      replaceVacancies: (items) => {
        replaceCalls += 1;
        storedVacancies = [...items];
      },
      upsertVacancies: (items) => {
        upsertCalls += 1;
        storedVacancies.push(...items);
      },
      recordNotice: () => {},
      sleep: async () => true,
    },
  );

  assert.equal(replaceCalls, 1);
  assert.equal(upsertCalls, 1);
  assert.deepEqual(storedVacancies.map((v) => v.id), ['hh-10000001', 'hh-10000002']);
});

test('runCollection loads already-found vacancies on ordinary search-page network error and reports incomplete collection', async () => {
  let searchCalls = 0;
  const fetchedIds: string[] = [];
  const savedVacancies: Vacancy[] = [];
  const notices: Array<{ status: string; reason?: string; message: string }> = [];

  const page1Html = `
    <div data-qa="vacancy-serp__vacancy"><a data-qa="serp-item__title" href="/vacancy/30000001">One</a></div>
    <div data-qa="vacancy-serp__vacancy"><a data-qa="serp-item__title" href="/vacancy/30000002">Two</a></div>
  `;

  const result = await runCollection(
    { mode: 'search', query: 'Python', areas: ['1'], limit: 25 },
    25,
    0,
    new AbortController().signal,
    {
      fetchSearchPage: async () => {
        searchCalls += 1;
        if (searchCalls === 1) {
          return { ok: true, status: 200, finalUrl: 'https://hh.ru/search/vacancy?page=0', body: page1Html };
        }
        return {
          ok: false,
          status: 502,
          finalUrl: 'https://hh.ru/search/vacancy?page=1',
          body: '',
          error: 'HTTP 502 Bad Gateway',
        };
      },
      fetchVacancyDetail: async (hhId) => {
        fetchedIds.push(hhId);
        return { vacancy: makeVacancy(`hh-${hhId}`), similarIds: [] };
      },
      fetchSimilarIds: async () => ({ ids: [] }),
      replaceVacancies: () => {},
      upsertVacancies: (items) => savedVacancies.push(...items),
      recordNotice: (n) => notices.push({ status: n.status, reason: n.reason, message: n.message }),
      sleep: async () => true,
    },
  );

  assert.equal(searchCalls, 2);
  assert.deepEqual(fetchedIds, ['30000001', '30000002']);
  assert.equal(savedVacancies.length, 2);
  assert.equal(result.collectedPrimary, 2);
  assert.equal(result.stopReason, 'network_error');
  assert.equal(notices[0]?.status, 'partial');
  assert.equal(notices[0]?.reason, 'network_error');
  assert.equal(notices[0]?.message.toLowerCase().includes('неполный'), true);
});

test('runAnalysis persists the successful half of a split batch even when the second half fails', async () => {
  const ws: WorkspaceState = {
    vacancies: [makeVacancy('v1'), makeVacancy('v2'), makeVacancy('v3'), makeVacancy('v4')],
    resumeText: '',
    stopWords: [...DEFAULT_STOP_WORDS],
    synonymGroups: [],
    lastCollectionNotice: null,
    lastAnalysisNotice: null,
    updatedAt: '2026-01-01T00:00:00.000Z',
  };

  const cachedHashes: string[] = [];

  const result = await runAnalysis(
    ['v1', 'v2', 'v3', 'v4'],
    { batchSize: 4, delayMs: 1000, model: 'gemini-4-hydrogen' },
    new AbortController().signal,
    {
      loadWs: () => ws,
      saveWs: (next) => next,
      getCached: () => null,
      setCached: (hash) => cachedHashes.push(hash),
      isConfigured: () => true,
      runBatch: async (sub) => {
        if (sub.length === 4) {
          throw new SyntaxError('Unexpected end of JSON input');
        }
        if (sub.some((v) => v.id === 'v3')) {
          throw new Error(
            JSON.stringify({
              error: {
                code: 429,
                status: 'RESOURCE_EXHAUSTED',
                message: 'Quota exceeded for GenerateRequestsPerDayPerProjectPerModel-FreeTier',
              },
            }),
          );
        }
        const map = new Map();
        for (const v of sub) {
          map.set(v.id, [{ term: 'Python', group: 'technologies', level: 'required' }]);
        }
        return { resultsByVacancyId: map, totalTokens: 180 };
      },
      recordOutcome: () => {
        const snap = makeEmptyUsageSnapshot();
        snap.models['gemini-4-hydrogen'].requestsToday = 2;
        snap.models['gemini-4-hydrogen'].tokensToday = 180;
        snap.models['gemini-4-hydrogen'].requestsLastMinute = 2;
        snap.models['gemini-4-hydrogen'].remainingEstimate = 18;
        snap.models['gemini-4-hydrogen'].lastStatus = 'ok';
        return snap;
      },
      recordNotice: () => {},
      sleep: async () => true,
    },
  );

  assert.equal(result.completed, 2);
  assert.equal(result.failed, 2);
  assert.equal(result.stopReason, 'ai_quota');
  assert.equal(cachedHashes.length, 2);
  assert.equal(ws.vacancies.find((v) => v.id === 'v1')?.analysisStatus, 'done');
  assert.equal(ws.vacancies.find((v) => v.id === 'v2')?.analysisStatus, 'done');
  assert.equal(ws.vacancies.find((v) => v.id === 'v3')?.analysisStatus, 'failed');
  assert.equal(ws.vacancies.find((v) => v.id === 'v4')?.analysisStatus, 'failed');
});

function makeEmptyUsageSnapshot(): GeminiUsageSnapshot {
  return {
    usageDateUtc: '2026-01-01',
    models: {
      'gemini-4-hydrogen': {
        model: 'gemini-4-hydrogen' as const,
        provider: 'gemini' as const,
        requestsToday: 0,
        tokensToday: 0,
        requestsLastMinute: 0,
        dailyLimit: 20,
        remainingEstimate: 20,
        lastStatus: 'unknown' as const,
      },
      'gemini-3.5-flash-lite': {
        model: 'gemini-3.5-flash-lite' as const,
        provider: 'gemini' as const,
        requestsToday: 0,
        tokensToday: 0,
        requestsLastMinute: 0,
        dailyLimit: 20,
        remainingEstimate: 20,
        lastStatus: 'unknown' as const,
      },
      'openai/gpt-oss-120b': {
        model: 'openai/gpt-oss-120b' as const,
        provider: 'groq' as const,
        requestsToday: 0,
        tokensToday: 0,
        requestsLastMinute: 0,
        dailyLimit: 100,
        remainingEstimate: 100,
        lastStatus: 'unknown' as const,
      },
      'qwen/qwen3.8-27b': {
        model: 'qwen/qwen3.8-27b' as const,
        provider: 'groq' as const,
        requestsToday: 0,
        tokensToday: 0,
        requestsLastMinute: 0,
        dailyLimit: 100,
        remainingEstimate: 100,
        lastStatus: 'unknown' as const,
      },
      'openai/gpt-oss-20b': {
        model: 'openai/gpt-oss-20b' as const,
        provider: 'groq' as const,
        requestsToday: 0,
        tokensToday: 0,
        requestsLastMinute: 0,
        dailyLimit: 100,
        remainingEstimate: 100,
        lastStatus: 'unknown' as const,
      },
    },
  };
}

function make503Error() {
  return new Error(
    JSON.stringify({
      error: {
        code: 503,
        message: 'This model is currently experiencing high demand. Spikes in demand are usually temporary.',
        status: 'UNAVAILABLE',
      },
    }),
  );
}

test('503 on first batch waits 30s between 3 attempts and stops run without attempting remaining batches', async () => {
  const ws: WorkspaceState = {
    vacancies: [
      makeVacancy('v1'),
      makeVacancy('v2'),
      makeVacancy('v3'),
      makeVacancy('v4'),
      makeVacancy('v5'),
      makeVacancy('v6'),
    ],
    resumeText: '',
    stopWords: [...DEFAULT_STOP_WORDS],
    synonymGroups: [],
    lastCollectionNotice: null,
    lastAnalysisNotice: null,
    updatedAt: '2026-01-01T00:00:00.000Z',
  };

  let apiCalls = 0;
  const sleepDelays: number[] = [];
  const notices: Array<{ status: string; reason?: string; message: string }> = [];

  const result = await runAnalysis(
    ['v1', 'v2', 'v3', 'v4', 'v5', 'v6'],
    { batchSize: 2, delayMs: 4500, model: 'gemini-4-hydrogen' },
    new AbortController().signal,
    {
      loadWs: () => ws,
      saveWs: (next) => next,
      getCached: () => null,
      setCached: () => {},
      isConfigured: () => true,
      runBatch: async () => {
        apiCalls += 1;
        throw make503Error();
      },
      recordOutcome: () => makeEmptyUsageSnapshot(),
      recordNotice: (n) => notices.push({ status: n.status, reason: n.reason, message: n.message }),
      sleep: async (ms) => {
        sleepDelays.push(ms);
        return true;
      },
    },
  );

  assert.equal(apiCalls, 3, 'Must attempt batch 1 exactly 3 times and never send batches 2 or 3');
  assert.deepEqual(sleepDelays, [30_000, 30_000], 'Must wait 30s before attempt 2 and 30s before attempt 3');
  assert.equal(result.completed, 0);
  assert.equal(result.failed, 2);
  assert.equal(result.stopReason, 'ai_error');
  assert.equal(ws.vacancies[0].analysisStatus, 'failed');
  assert.equal(ws.vacancies[1].analysisStatus, 'failed');
  assert.equal(ws.vacancies[2].analysisStatus, 'pending');
  assert.equal(ws.vacancies[3].analysisStatus, 'pending');
  assert.equal(ws.vacancies[4].analysisStatus, 'pending');
  assert.equal(ws.vacancies[5].analysisStatus, 'pending');
  assert.equal(notices[0]?.status, 'error');
  assert.equal(notices[0]?.message.includes('503'), true);
  assert.equal(notices[0]?.message.includes('30 сек'), true);
});

test('503 on second batch preserves first batch, waits 30s x 2 retries (3 attempts), and stops before third batch', async () => {
  const ws: WorkspaceState = {
    vacancies: [makeVacancy('v1'), makeVacancy('v2'), makeVacancy('v3')],
    resumeText: '',
    stopWords: [...DEFAULT_STOP_WORDS],
    synonymGroups: [],
    lastCollectionNotice: null,
    lastAnalysisNotice: null,
    updatedAt: '2026-01-01T00:00:00.000Z',
  };

  let apiCalls = 0;
  const sleepDelays: number[] = [];

  const result = await runAnalysis(
    ['v1', 'v2', 'v3'],
    { batchSize: 1, delayMs: 4500, model: 'gemini-4-hydrogen' },
    new AbortController().signal,
    {
      loadWs: () => ws,
      saveWs: (next) => next,
      getCached: () => null,
      setCached: () => {},
      isConfigured: () => true,
      runBatch: async (sub) => {
        apiCalls += 1;
        if (sub[0].id === 'v1') {
          const map = new Map();
          map.set('v1', [{ term: 'Python', group: 'technologies', level: 'required' }]);
          return { resultsByVacancyId: map, totalTokens: 120 };
        }
        throw make503Error();
      },
      recordOutcome: () => makeEmptyUsageSnapshot(),
      recordNotice: () => {},
      sleep: async (ms) => {
        sleepDelays.push(ms);
        return true;
      },
    },
  );

  // 1 call for batch 1 + 3 calls for batch 2; batch 3 never attempted
  assert.equal(apiCalls, 4);
  assert.deepEqual(sleepDelays, [4500, 30_000, 30_000]);
  assert.equal(result.completed, 1);
  assert.equal(result.failed, 1);
  assert.equal(result.stopReason, 'ai_error');
  assert.equal(ws.vacancies[0].analysisStatus, 'done');
  assert.equal(ws.vacancies[1].analysisStatus, 'failed');
  assert.equal(ws.vacancies[2].analysisStatus, 'pending');
});

test('503 recovers on 3rd attempt after two 30s waits and continues to remaining batches', async () => {
  const ws: WorkspaceState = {
    vacancies: [makeVacancy('v1'), makeVacancy('v2')],
    resumeText: '',
    stopWords: [...DEFAULT_STOP_WORDS],
    synonymGroups: [],
    lastCollectionNotice: null,
    lastAnalysisNotice: null,
    updatedAt: '2026-01-01T00:00:00.000Z',
  };

  let v1Attempts = 0;
  let totalCalls = 0;
  const sleepDelays: number[] = [];

  const result = await runAnalysis(
    ['v1', 'v2'],
    { batchSize: 1, delayMs: 4500, model: 'gemini-4-hydrogen' },
    new AbortController().signal,
    {
      loadWs: () => ws,
      saveWs: (next) => next,
      getCached: () => null,
      setCached: () => {},
      isConfigured: () => true,
      runBatch: async (sub) => {
        totalCalls += 1;
        if (sub[0].id === 'v1') {
          v1Attempts += 1;
          if (v1Attempts < 3) {
            throw make503Error();
          }
        }
        const map = new Map();
        map.set(sub[0].id, [{ term: 'Python', group: 'technologies', level: 'required' }]);
        return { resultsByVacancyId: map, totalTokens: 100 };
      },
      recordOutcome: () => makeEmptyUsageSnapshot(),
      recordNotice: () => {},
      sleep: async (ms) => {
        sleepDelays.push(ms);
        return true;
      },
    },
  );

  assert.equal(v1Attempts, 3);
  assert.equal(totalCalls, 4);
  assert.deepEqual(sleepDelays, [30_000, 30_000, 4500]);
  assert.equal(result.completed, 2);
  assert.equal(result.failed, 0);
  assert.equal(result.stopReason, undefined);
  assert.equal(ws.vacancies[0].analysisStatus, 'done');
  assert.equal(ws.vacancies[1].analysisStatus, 'done');
});

test('runAnalysis checks GROQ_API_KEY via isConfigured(model) for Groq models and enforces 14000-char Groq batch split', async () => {
  const wsMissing: WorkspaceState = {
    vacancies: [makeVacancy('g1'), makeVacancy('g2')],
    resumeText: '',
    stopWords: [...DEFAULT_STOP_WORDS],
    synonymGroups: [],
    lastCollectionNotice: null,
    lastAnalysisNotice: null,
    updatedAt: '2026-01-01T00:00:00.000Z',
  };

  let checkedModel: string | undefined;
  let batchCalled = false;
  const missingResult = await runAnalysis(
    ['g1', 'g2'],
    { batchSize: 2, delayMs: 12000, model: 'openai/gpt-oss-120b' },
    new AbortController().signal,
    {
      loadWs: () => wsMissing,
      saveWs: (next) => next,
      getCached: () => null,
      setCached: () => {},
      isConfigured: (m) => {
        checkedModel = m;
        return false;
      },
      runBatch: async () => {
        batchCalled = true;
        return { resultsByVacancyId: new Map(), totalTokens: 0 };
      },
      recordOutcome: () => makeEmptyUsageSnapshot(),
      recordNotice: () => {},
      sleep: async () => true,
    },
  );

  assert.equal(checkedModel, 'openai/gpt-oss-120b');
  assert.equal(batchCalled, false);
  assert.equal(missingResult.stopReason, 'missing_api_key');
  assert.equal(missingResult.warningMessage?.includes('GROQ_API_KEY'), true);

  // Configured Groq run with 3 vacancies x 4000 chars: even with batchSize=3, 9500-char Groq limit splits into [2, 1]
  const vA = { ...makeVacancy('ga'), description: 'X'.repeat(4000) };
  const vB = { ...makeVacancy('gb'), description: 'Y'.repeat(4000) };
  const vC = { ...makeVacancy('gc'), description: 'Z'.repeat(4000) };
  const wsGroq: WorkspaceState = {
    vacancies: [vA, vB, vC],
    resumeText: '',
    stopWords: [...DEFAULT_STOP_WORDS],
    synonymGroups: [],
    lastCollectionNotice: null,
    lastAnalysisNotice: null,
    updatedAt: '2026-01-01T00:00:00.000Z',
  };

  const sentBatches: Array<{ size: number; model: string }> = [];
  const groqResult = await runAnalysis(
    ['ga', 'gb', 'gc'],
    { batchSize: 3, delayMs: 12000, model: 'qwen/qwen3.8-27b' },
    new AbortController().signal,
    {
      loadWs: () => wsGroq,
      saveWs: (next) => next,
      getCached: () => null,
      setCached: () => {},
      isConfigured: (m) => m === 'qwen/qwen3.8-27b',
      runBatch: async (sub, model) => {
        sentBatches.push({ size: sub.length, model: model ?? '' });
        const map = new Map();
        for (const v of sub) {
          map.set(v.id, [{ term: 'Python', group: 'technologies', level: 'required' }]);
        }
        return { resultsByVacancyId: map, totalTokens: 150 };
      },
      recordOutcome: () => makeEmptyUsageSnapshot(),
      recordNotice: () => {},
      sleep: async () => true,
    },
  );

  assert.deepEqual(sentBatches, [
    { size: 2, model: 'qwen/qwen3.8-27b' },
    { size: 1, model: 'qwen/qwen3.8-27b' },
  ]);
  assert.equal(groqResult.completed, 3);
  assert.equal(groqResult.failed, 0);
});

