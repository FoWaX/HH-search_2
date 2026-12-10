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
