import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyGeminiError,
  computeDescriptionHash,
  estimateAnalysisForVacancies,
} from './geminiAnalyzer';
import type { GeminiModelUsageState, Vacancy } from '../shared/types';

function makeVacancy(id: string, description: string): Vacancy {
  return {
    id,
    title: `Разработчик ${id}`,
    company: 'ТестТех',
    area: 'Москва',
    experience: 'От 3 до 6 лет',
    description,
    keySkills: [],
    source: 'manual',
    collectedAt: '2026-01-01T00:00:00.000Z',
    analysisStatus: 'pending',
    extractedKeywords: [],
  };
}

function makeUsage(overrides: Partial<GeminiModelUsageState> = {}): GeminiModelUsageState {
  return {
    model: 'gemini-4-hydrogen',
    requestsToday: 0,
    tokensToday: 0,
    requestsLastMinute: 0,
    dailyLimit: 20,
    remainingEstimate: 20,
    lastStatus: 'unknown',
    ...overrides,
  };
}

test('estimateAnalysisForVacancies subtracts cached descriptions and computes exact batch request count', () => {
  const v1 = makeVacancy('v1', 'Требуется TypeScript и React для разработки фронтенда.');
  const v2 = makeVacancy('v2', 'Нужен Node.js, PostgreSQL и Docker для бэкенда.');
  const v3 = makeVacancy('v3', 'Опыт с Kubernetes, CI/CD и Kafka будет плюсом.');
  const v4 = makeVacancy('v4', 'Разработка аналитических сервисов на Python и SQL.');

  const cachedHashes = new Set<string>([computeDescriptionHash(v1.description, 'gemini-4-hydrogen')]);

  const estimate = estimateAnalysisForVacancies({
    vacancies: [v1, v2, v3, v4],
    cachedHashes,
    model: 'gemini-4-hydrogen',
    batchSize: 2,
    modelUsage: makeUsage({ requestsToday: 19, dailyLimit: 20, remainingEstimate: 1 }),
  });

  assert.equal(estimate.totalTarget, 4);
  assert.equal(estimate.cachedCount, 1);
  assert.equal(estimate.uncachedCount, 3);
  assert.equal(estimate.requiredRequests, 2);
  assert.equal(estimate.willExceedLimit, true);
  assert.equal(estimate.shortfallRequests, 1);
  // 1 cached + 2 from first allowed batch = 3 vacancies fit within 1 remaining request
  assert.equal(estimate.maxVacanciesWithinLimit, 3);
});

test('estimateAnalysisForVacancies marks run as exceeding limit when model is daily quota_exhausted', () => {
  const v1 = makeVacancy('v1', 'Описание вакансии с React и TypeScript.');
  const estimate = estimateAnalysisForVacancies({
    vacancies: [v1],
    cachedHashes: new Set(),
    model: 'gemini-4-hydrogen',
    batchSize: 3,
    modelUsage: makeUsage({
      lastStatus: 'quota_exhausted',
      quotaScope: 'daily',
      remainingEstimate: 0,
    }),
  });

  assert.equal(estimate.requiredRequests, 1);
  assert.equal(estimate.willExceedLimit, true);
  assert.equal(estimate.shortfallRequests, 1);
  assert.equal(estimate.maxVacanciesWithinLimit, 0);
});

test('classifyGeminiError distinguishes per-minute free_tier_requests 429 from daily RPD exhaustion and parses retryDelay', () => {
  const realPerMinuteGoogleJson = JSON.stringify({
    error: {
      code: 429,
      status: 'RESOURCE_EXHAUSTED',
      message: 'Quota exceeded for quota metric generate_content_free_tier_requests. Please retry in 37.4s.',
      details: [
        {
          '@type': 'type.googleapis.com/google.rpc.QuotaFailure',
          violations: [
            {
              quotaMetric: 'generativelanguage.googleapis.com/generate_content_free_tier_requests',
              quotaId: 'GenerateRequestsPerMinutePerProjectPerModel-FreeTier',
              quotaValue: '5',
            },
          ],
        },
        {
          '@type': 'type.googleapis.com/google.rpc.RetryInfo',
          retryDelay: '38s',
        },
      ],
    },
  });

  const minuteErr = classifyGeminiError(new Error(realPerMinuteGoogleJson));
  assert.equal(minuteErr.reason, 'ai_quota');
  assert.equal(minuteErr.health, 'rate_limited');
  assert.equal(minuteErr.quotaScope, 'minute');
  assert.equal(minuteErr.retryable, true);
  assert.equal(minuteErr.retryAfterSec, 38);
  assert.deepEqual(minuteErr.quotaIds, ['GenerateRequestsPerMinutePerProjectPerModel-FreeTier']);

  const realDailyGoogleJson = JSON.stringify({
    error: {
      code: 429,
      status: 'RESOURCE_EXHAUSTED',
      message: 'Quota exceeded for quota metric generate_content_free_tier_requests.',
      details: [
        {
          '@type': 'type.googleapis.com/google.rpc.QuotaFailure',
          violations: [
            {
              quotaMetric: 'generativelanguage.googleapis.com/generate_content_free_tier_requests',
              quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier',
              quotaValue: '20',
            },
          ],
        },
      ],
    },
  });

  const dailyErr = classifyGeminiError(new Error(realDailyGoogleJson));
  assert.equal(dailyErr.reason, 'ai_quota');
  assert.equal(dailyErr.health, 'quota_exhausted');
  assert.equal(dailyErr.quotaScope, 'daily');
  assert.equal(dailyErr.retryable, false);
  assert.equal(dailyErr.message.includes('GenerateRequestsPerDayPerProjectPerModel-FreeTier'), true);

  // Ambiguous 429 mentioning only free_tier_requests must NOT falsely claim daily exhaustion
  const ambiguousErr = classifyGeminiError(
    new Error('429 RESOURCE_EXHAUSTED: Quota exceeded for generate_content_free_tier_requests'),
  );
  assert.equal(ambiguousErr.quotaScope, 'unknown');
  assert.equal(ambiguousErr.health, 'rate_limited');
  assert.equal(ambiguousErr.retryable, true);

  // 503 UNAVAILABLE high demand
  const overloadedErr = classifyGeminiError(
    new Error('{"error":{"code":503,"message":"This model is currently experiencing high demand.","status":"UNAVAILABLE"}}'),
  );
  assert.equal(overloadedErr.httpStatus, 503);
  assert.equal(overloadedErr.apiStatus, 'UNAVAILABLE');
  assert.equal(overloadedErr.retryable, true);
});
