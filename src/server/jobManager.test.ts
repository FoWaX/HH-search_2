import test from 'node:test';
import assert from 'node:assert/strict';
import { _setActiveJobForTest, requestStopActiveJob, runAnalysis, runCollection } from './jobManager';
import type { GeminiUsageSnapshot, Vacancy, WorkspaceState } from '../shared/types';
import {
  CURRENT_PROMPT_VERSION,
  DEFAULT_STOP_WORDS,
  buildAnalyzeRequestPayload,
} from '../shared/constants';
import { queryActivityLogs } from './activityLogger';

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
  assert.equal(upsertCalls, 0);
  assert.deepEqual(storedVacancies.map((v) => v.id), ['hh-10000001', 'hh-10000002']);

  // Scenario C (Item 17): replaceExisting + captcha AFTER 1st vacancy must preserve old vacancies and keep newly collected one via upsertVacancies
  let storedAfterCaptcha: Vacancy[] = [makeVacancy('old-1'), makeVacancy('old-2')];
  let replaceCaptchaCalls = 0;
  let upsertCaptchaCalls = 0;
  const pageTwoCards = `
    <div data-qa="vacancy-serp__vacancy"><a data-qa="serp-item__title" href="/vacancy/20000001">First</a></div>
    <div data-qa="vacancy-serp__vacancy"><a data-qa="serp-item__title" href="/vacancy/20000002">Second</a></div>
  `;

  const captchaMidRes = await runCollection(
    { mode: 'search', query: 'Python', areas: ['1'], limit: 2, replaceExisting: true },
    2,
    0,
    new AbortController().signal,
    {
      fetchSearchPage: async () => ({
        ok: true,
        status: 200,
        finalUrl: 'https://hh.ru/search/vacancy?page=0',
        body: pageTwoCards,
      }),
      fetchVacancyDetail: async (hhId) => {
        if (hhId === '20000001') {
          return { vacancy: makeVacancy('hh-20000001'), similarIds: [] };
        }
        return {
          similarIds: [],
          block: {
            blocked: true,
            reason: 'captcha',
            message: 'hh.ru запросил капчу.',
          },
        };
      },
      fetchSimilarIds: async () => ({ ids: [] }),
      replaceVacancies: (items) => {
        replaceCaptchaCalls += 1;
        storedAfterCaptcha = [...items];
      },
      upsertVacancies: (items) => {
        upsertCaptchaCalls += 1;
        storedAfterCaptcha.push(...items);
      },
      recordNotice: () => {},
      sleep: async () => true,
    },
  );

  assert.equal(captchaMidRes.stopReason, 'captcha');
  assert.equal(replaceCaptchaCalls, 0, 'replaceVacancies must NOT wipe old vacancies when mid-run captcha aborts');
  assert.equal(upsertCaptchaCalls, 1, 'Collected vacancy must be appended safely via upsertVacancies');
  assert.deepEqual(
    storedAfterCaptcha.map((v) => v.id),
    ['old-1', 'old-2', 'hh-20000001'],
    'Old vacancies must remain intact alongside partial result on mid-run captcha',
  );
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

test('Item 2, Item 4 & Item 15: runAnalysis persists droppedHallucinatedCount, logs grounding check, stamps v4 promptVersion, and uses workspace totals in final notice', async () => {
  const alreadyDone: Vacancy = {
    ...makeVacancy('v-done'),
    analysisStatus: 'done',
    promptVersion: CURRENT_PROMPT_VERSION,
    extractedKeywords: [{ term: 'Python', group: 'technologies', level: 'required' }],
  };
  const targetPending = makeVacancy('v-new');

  const ws: WorkspaceState = {
    vacancies: [alreadyDone, targetPending],
    resumeText: '',
    stopWords: [...DEFAULT_STOP_WORDS],
    synonymGroups: [],
    lastCollectionNotice: null,
    lastAnalysisNotice: null,
    updatedAt: '2026-01-01T00:00:00.000Z',
  };

  const notices: Array<{ completedCount: number; expectedCount: number; message: string }> = [];

  await runAnalysis(
    ['v-new'],
    { batchSize: 1, delayMs: 1000, model: 'gemini-4-hydrogen' },
    new AbortController().signal,
    {
      loadWs: () => ws,
      saveWs: (next) => next,
      getCached: () => null,
      setCached: () => {},
      isConfigured: () => true,
      runBatch: async () => ({
        resultsByVacancyId: new Map([
          ['v-new', [{ term: 'Python', group: 'technologies', level: 'required' }]],
        ]),
        droppedByVacancyId: new Map([
          ['v-new', ['фичи', 'техдолг']],
        ]),
        totalTokens: 120,
      }),
      recordOutcome: () => makeEmptyUsageSnapshot(),
      recordNotice: (n) => notices.push({
        completedCount: n.completedCount,
        expectedCount: n.expectedCount,
        message: n.message,
      }),
      sleep: async () => true,
    },
  );

  assert.equal(targetPending.promptVersion, CURRENT_PROMPT_VERSION);
  assert.equal(targetPending.droppedHallucinatedCount, 2);
  assert.deepEqual(targetPending.droppedHallucinatedTerms, ['фичи', 'техдолг']);

  // Item 15: Notice denominator and numerator reflect entire workspace (2 of 2, not 1 of 1)
  assert.equal(notices[0]?.completedCount, 2);
  assert.equal(notices[0]?.expectedCount, 2);
  assert.equal(notices[0]?.message.includes('2 из 2'), true);

  // Item 2: Journal logs how many words were dropped per vacancy
  const recentLogs = queryActivityLogs({ category: 'gemini', limit: 20 }).entries;
  const groundingLog = recentLogs.find((e) => e.action === 'gemini.grounding.checked');
  assert.ok(groundingLog, 'Expected gemini.grounding.checked activity log entry');
  assert.equal(groundingLog.message.includes('2'), true);
});

test('Item 14: runCollection respects selectedHhIds and skips unchecked search results', async () => {
  const fetchedIds: string[] = [];
  let searchPageCalls = 0;

  const result = await runCollection(
    {
      mode: 'search',
      query: 'Python',
      areas: ['1'],
      limit: 10,
      selectedHhIds: ['55550002', '55550003'],
    },
    10,
    0,
    new AbortController().signal,
    {
      fetchSearchPage: async () => {
        searchPageCalls += 1;
        return { ok: true, status: 200, finalUrl: 'https://hh.ru/search/vacancy', body: '' };
      },
      fetchVacancyDetail: async (hhId) => {
        fetchedIds.push(hhId);
        return { vacancy: makeVacancy(`hh-${hhId}`), similarIds: [] };
      },
      fetchSimilarIds: async () => ({ ids: [] }),
      replaceVacancies: () => {},
      upsertVacancies: () => {},
      recordNotice: () => {},
      sleep: async () => true,
    },
  );

  assert.equal(searchPageCalls, 0, 'When selectedHhIds are provided, skip re-scraping search SERP pages');
  assert.deepEqual(fetchedIds, ['55550002', '55550003']);
  assert.equal(result.collectedPrimary, 2);
});

test('buildAnalyzeRequestPayload preserves active Groq model, batchSize, and delayMs for banner and force-reanalyze actions', () => {
  const bannerPayload = buildAnalyzeRequestPayload(
    { model: 'openai/gpt-oss-120b', batchSize: 1, delaySec: 15 },
    { vacancyIds: ['v1', 'v2'], forceReanalyze: true },
  );
  assert.equal(bannerPayload.model, 'openai/gpt-oss-120b');
  assert.equal(bannerPayload.batchSize, 1);
  assert.equal(bannerPayload.delayMs, 15000);
  assert.equal(bannerPayload.forceReanalyze, true);
  assert.deepEqual(bannerPayload.vacancyIds, ['v1', 'v2']);

  // Invalid/unknown override falls back to active selection, never silently downgrading to Gemini
  const unknownOverride = buildAnalyzeRequestPayload(
    { model: 'qwen/qwen3.8-27b', batchSize: 2, delaySec: 15 },
    { onlyFailedOrPending: true },
  );
  assert.equal(unknownOverride.model, 'qwen/qwen3.8-27b');
  assert.equal(unknownOverride.batchSize, 2);
  assert.equal(unknownOverride.delayMs, 15000);
});

test('runAnalysis with forceReanalyze: true re-analyzes done vacancies on newly selected Groq model bypassing cache', async () => {
  const alreadyDoneOnGemini: Vacancy = {
    ...makeVacancy('v-cmp-1'),
    analysisStatus: 'done',
    promptVersion: CURRENT_PROMPT_VERSION,
    extractedKeywords: [{ term: 'Python', group: 'technologies', level: 'required' }],
  };

  const ws: WorkspaceState = {
    vacancies: [alreadyDoneOnGemini],
    resumeText: '',
    stopWords: [...DEFAULT_STOP_WORDS],
    synonymGroups: [],
    lastCollectionNotice: null,
    lastAnalysisNotice: null,
    updatedAt: '2026-01-01T00:00:00.000Z',
  };

  const seenModels: string[] = [];
  let cacheHitsAttempted = 0;

  const res = await runAnalysis(
    ['v-cmp-1'],
    {
      vacancyIds: ['v-cmp-1'],
      forceReanalyze: true,
      batchSize: 1,
      delayMs: 1000,
      model: 'openai/gpt-oss-120b',
    },
    new AbortController().signal,
    {
      loadWs: () => ws,
      saveWs: (next) => next,
      getCached: () => {
        cacheHitsAttempted += 1;
        return [{ term: 'StaleCached', group: 'technologies', level: 'required' }];
      },
      setCached: () => {},
      isConfigured: () => true,
      runBatch: async (batch, model) => {
        seenModels.push(model ?? 'undefined');
        return {
          resultsByVacancyId: new Map([
            [
              batch[0].id,
              [
                { term: 'Python', group: 'technologies', level: 'required' },
                { term: 'Docker', group: 'technologies', level: 'required' },
              ],
            ],
          ]),
          totalTokens: 150,
        };
      },
      recordOutcome: () => makeEmptyUsageSnapshot(),
      recordNotice: () => {},
      sleep: async () => true,
    },
  );

  assert.equal(cacheHitsAttempted, 0, 'forceReanalyze must bypass local cache');
  assert.deepEqual(seenModels, ['openai/gpt-oss-120b']);
  assert.equal(res.completed, 1);
  assert.equal(alreadyDoneOnGemini.extractedKeywords.some((k) => k.term === 'Docker'), true);
});

test('Multi-query runCollection executes queries in order, deduplicates across queries, stamps metadata, and inherits on hh_similar', async () => {
  const savedVacancies: Vacancy[] = [];
  const searchUrlsSeen: string[] = [];

  const result = await runCollection(
    {
      mode: 'search',
      areas: ['1'],
      limit: 5,
      includeSimilar: true,
      similarLimit: 1,
      queries: [
        { query: 'backend python', experience: 'between1And3', limit: 2 },
        { query: 'backend python', experience: 'between3And6', limit: 2 },
        { query: 'go developer', experience: 'between3And6', limit: 2 },
      ],
    },
    5,
    1,
    new AbortController().signal,
    {
      fetchSearchPage: async (url) => {
        searchUrlsSeen.push(url);
        if (url.includes('page=1')) {
          return { ok: true, status: 200, finalUrl: url, body: '<div></div>' };
        }
        if (url.includes('between1And3')) {
          return {
            ok: true,
            status: 200,
            finalUrl: url,
            body: `
              <div data-qa="vacancy-serp__vacancy"><a data-qa="serp-item__title" href="/vacancy/30000001">Py1</a></div>
              <div data-qa="vacancy-serp__vacancy"><a data-qa="serp-item__title" href="/vacancy/30000002">Py2</a></div>
            `,
          };
        }
        if (url.includes('python') && url.includes('between3And6')) {
          // 30000002 is duplicate of query 1 and must be skipped
          return {
            ok: true,
            status: 200,
            finalUrl: url,
            body: `
              <div data-qa="vacancy-serp__vacancy"><a data-qa="serp-item__title" href="/vacancy/30000002">Py2-dup</a></div>
              <div data-qa="vacancy-serp__vacancy"><a data-qa="serp-item__title" href="/vacancy/30000003">Py3</a></div>
            `,
          };
        }
        return {
          ok: true,
          status: 200,
          finalUrl: url,
          body: `
            <div data-qa="vacancy-serp__vacancy"><a data-qa="serp-item__title" href="/vacancy/40000001">Go1</a></div>
          `,
        };
      },
      fetchVacancyDetail: async (hhId, source, _signal, similarSourceId, similarSourceTitle) => ({
        vacancy: {
          ...makeVacancy(`hh-${hhId}`),
          hhId,
          source,
          similarSourceId,
          similarSourceTitle,
        },
        similarIds: [],
      }),
      fetchSimilarIds: async () => ({ ids: ['50000001'] }),
      upsertVacancies: (items) => savedVacancies.push(...items),
      recordNotice: () => {},
      sleep: async () => true,
    },
  );

  const page0Urls = searchUrlsSeen.filter((u) => u.includes('page=0'));
  assert.equal(page0Urls.length, 3);
  assert.equal(page0Urls[0].includes('between1And3'), true);
  assert.equal(page0Urls[1].includes('between3And6') && page0Urls[1].includes('python'), true);
  assert.equal(page0Urls[2].includes('go'), true);
  assert.equal(result.collectedPrimary, 4);
  assert.equal(result.collectedSimilar, 1);
  assert.equal(result.stopReason, undefined);

  assert.deepEqual(
    savedVacancies.map((v) => ({ id: v.id, idx: v.searchQueryIndex, label: v.searchQueryLabel, source: v.source })),
    [
      { id: 'hh-30000001', idx: 1, label: 'backend python · От 1 года до 3 лет', source: 'hh_search' },
      { id: 'hh-30000002', idx: 1, label: 'backend python · От 1 года до 3 лет', source: 'hh_search' },
      { id: 'hh-30000003', idx: 2, label: 'backend python · От 3 до 6 лет', source: 'hh_search' },
      { id: 'hh-40000001', idx: 3, label: 'go developer · От 3 до 6 лет', source: 'hh_search' },
      { id: 'hh-50000001', idx: 1, label: 'backend python · От 1 года до 3 лет', source: 'hh_similar' },
    ],
  );

  assert.equal(result.queryProgress?.length, 3);
  assert.equal(result.queryProgress?.[0].collectedCount, 2);
  assert.equal(result.queryProgress?.[0].duplicatesSkipped, 0);
  assert.equal(result.queryProgress?.[1].collectedCount, 1);
  assert.equal(result.queryProgress?.[1].duplicatesSkipped, 1);
  assert.equal(result.queryProgress?.[2].collectedCount, 1);
  assert.equal(result.queryProgress?.[2].status, 'done');
});

test('Multi-query runCollection stops remaining queries on captcha while preserving prior collected vacancies', async () => {
  const stored: Vacancy[] = [makeVacancy('existing-1')];
  let replaceCalled = 0;

  const res = await runCollection(
    {
      mode: 'search',
      areas: ['1'],
      limit: 5,
      replaceExisting: true,
      queries: [
        { query: 'python', experience: 'between1And3', limit: 1 },
        { query: 'go', experience: 'between3And6', limit: 1 },
        { query: 'rust', experience: 'between3And6', limit: 1 },
      ],
    },
    5,
    0,
    new AbortController().signal,
    {
      fetchSearchPage: async (url) => {
        if (url.includes('python')) {
          return {
            ok: true,
            status: 200,
            finalUrl: url,
            body: `<div data-qa="vacancy-serp__vacancy"><a data-qa="serp-item__title" href="/vacancy/60000001">Py</a></div>`,
          };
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
      fetchVacancyDetail: async (hhId, source) => ({
        vacancy: { ...makeVacancy(`hh-${hhId}`), hhId, source },
        similarIds: [],
      }),
      fetchSimilarIds: async () => ({ ids: [] }),
      replaceVacancies: () => {
        replaceCalled += 1;
      },
      upsertVacancies: (items) => stored.push(...items),
      recordNotice: () => {},
      sleep: async () => true,
    },
  );

  assert.equal(res.stopReason, 'captcha');
  assert.equal(res.collectedPrimary, 1);
  assert.equal(replaceCalled, 0, 'Must NOT wipe existing vacancies on mid-run captcha');
  assert.deepEqual(stored.map((v) => v.id), ['existing-1', 'hh-60000001']);
  assert.equal(res.queryProgress?.[0].status, 'done');
  assert.equal(res.queryProgress?.[1].status, 'error');
  assert.equal(res.queryProgress?.[2].status, 'skipped');
});

test('runAnalysis stops immediately when signal is aborted while runBatch hangs forever and skips error outcome recording', async () => {
  const ws: WorkspaceState = {
    vacancies: [makeVacancy('hang-1'), makeVacancy('hang-2')],
    resumeText: '',
    stopWords: [...DEFAULT_STOP_WORDS],
    synonymGroups: [],
    lastCollectionNotice: null,
    lastAnalysisNotice: null,
    updatedAt: '2026-01-01T00:00:00.000Z',
  };

  let receivedSignal: AbortSignal | undefined;
  let recordedOutcomes = 0;
  const controller = new AbortController();

  const startedAt = Date.now();
  const promise = runAnalysis(
    ['hang-1', 'hang-2'],
    { batchSize: 2, delayMs: 1000, model: 'gemini-4-hydrogen' },
    controller.signal,
    {
      loadWs: () => ws,
      saveWs: (next) => next,
      getCached: () => null,
      setCached: () => {},
      isConfigured: () => true,
      requestTimeoutMs: 5000,
      runBatch: async (_vacancies, _model, reqSignal) => {
        receivedSignal = reqSignal;
        // Simulate an SDK call that ignores abortSignal and never resolves
        return new Promise(() => {});
      },
      recordOutcome: () => {
        recordedOutcomes += 1;
        return makeEmptyUsageSnapshot();
      },
      recordNotice: () => {},
      sleep: async () => true,
    },
  );

  // Abort shortly after the batch starts
  setTimeout(() => controller.abort(), 30);

  const result = await promise;
  const elapsedMs = Date.now() - startedAt;

  assert.equal(result.stopReason, 'stopped_by_user');
  assert.equal(receivedSignal?.aborted, true, 'AbortSignal must be forwarded and aborted');
  assert.equal(recordedOutcomes, 0, 'User-initiated abort must not be counted as an API error');
  assert.equal(elapsedMs < 1000, true, `Expected immediate abort (<1000ms), got ${elapsedMs}ms`);
});

test('runAnalysis times out a hanging runBatch promptly with a clear Russian error message and does not retry infinitely', async () => {
  const ws: WorkspaceState = {
    vacancies: [makeVacancy('to-1')],
    resumeText: '',
    stopWords: [...DEFAULT_STOP_WORDS],
    synonymGroups: [],
    lastCollectionNotice: null,
    lastAnalysisNotice: null,
    updatedAt: '2026-01-01T00:00:00.000Z',
  };

  let attempts = 0;
  const controller = new AbortController();
  const savedErrors: string[] = [];

  const result = await runAnalysis(
    ['to-1'],
    { batchSize: 1, delayMs: 1000, model: 'gemini-4-hydrogen' },
    controller.signal,
    {
      loadWs: () => ws,
      saveWs: (next) => {
        for (const v of next.vacancies) {
          if (v.analysisError) savedErrors.push(v.analysisError);
        }
        return next;
      },
      getCached: () => null,
      setCached: () => {},
      isConfigured: () => true,
      requestTimeoutMs: 60,
      runBatch: async () => {
        attempts += 1;
        return new Promise(() => {});
      },
      recordOutcome: () => makeEmptyUsageSnapshot(),
      recordNotice: () => {},
      sleep: async () => true,
    },
  );

  assert.equal(attempts, 1, 'Timeout must fail fast without retrying multiple times');
  assert.equal(result.failed, 1);
  assert.equal(savedErrors.length > 0, true);
  assert.equal(savedErrors[0].includes('Превышено время ожидания ответа от Gemini API'), true);
});

test('requestStopActiveJob transitions running -> stopping -> stopped (force-stop) cleanly', () => {
  const controller = new AbortController();
  _setActiveJobForTest(
    {
      id: 'analyze-test-force-stop',
      kind: 'analysis',
      status: 'running',
      stage: 'Пакет 1 из 3…',
      completed: 4,
      total: 12,
      failed: 0,
      fromCache: 0,
      startedAt: new Date().toISOString(),
    },
    controller,
  );

  try {
    const persisted: Array<{ kind: string; status: string; message: string }> = [];
    const first = requestStopActiveJob({
      persistNotice: (kind, notice) => persisted.push({ kind, status: notice.status, message: notice.message }),
    });
    assert.equal(first?.status, 'stopping');
    assert.equal(controller.signal.aborted, true);
    assert.equal(persisted.length, 0);

    const second = requestStopActiveJob({
      persistNotice: (kind, notice) => persisted.push({ kind, status: notice.status, message: notice.message }),
    });
    assert.equal(second?.status, 'stopped');
    assert.equal(second?.reason, 'stopped_by_user');
    assert.equal(second?.completed, 4);
    assert.equal(second?.total, 12);
    assert.equal(second?.finishedAt !== undefined, true);
    assert.equal(persisted.length, 1);
    assert.equal(persisted[0].kind, 'analysis');
    assert.equal(persisted[0].status, 'stopped');
  } finally {
    _setActiveJobForTest(null, null);
  }
});
