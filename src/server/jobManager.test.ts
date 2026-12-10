import test from 'node:test';
import assert from 'node:assert/strict';
import { runAnalysis, runCollection } from './jobManager';
import type { Vacancy, WorkspaceState } from '../shared/types';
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
        return {
          usageDateUtc: '2026-01-01',
          models: {
            'gemini-4-hydrogen': {
              model: 'gemini-4-hydrogen',
              requestsToday: 1,
              tokensToday: 0,
              requestsLastMinute: 1,
              dailyLimit: 20,
              remainingEstimate: 19,
              lastStatus: 'error',
            },
            'gemini-3.5-flash-lite': {
              model: 'gemini-3.5-flash-lite',
              requestsToday: 0,
              tokensToday: 0,
              requestsLastMinute: 0,
              dailyLimit: 20,
              remainingEstimate: 20,
              lastStatus: 'unknown',
            },
          },
        };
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
      recordOutcome: () => ({
        usageDateUtc: '2026-01-01',
        models: {
          'gemini-4-hydrogen': {
            model: 'gemini-4-hydrogen',
            requestsToday: 2,
            tokensToday: 180,
            requestsLastMinute: 2,
            dailyLimit: 20,
            remainingEstimate: 18,
            lastStatus: 'ok',
          },
          'gemini-3.5-flash-lite': {
            model: 'gemini-3.5-flash-lite',
            requestsToday: 0,
            tokensToday: 0,
            requestsLastMinute: 0,
            dailyLimit: 20,
            remainingEstimate: 20,
            lastStatus: 'unknown',
          },
        },
      }),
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

