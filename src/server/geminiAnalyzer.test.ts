import test from 'node:test';
import assert from 'node:assert/strict';
import {
  EXTRACTION_SYSTEM_INSTRUCTION,
  PROMPT_VERSION,
  TruncatedJsonResponseError,
  buildAnalysisBatches,
  classifyGeminiError,
  computeDescriptionHash,
  estimateAnalysisForVacancies,
  executeBatchWithSplitRecovery,
  prepareDescriptionForPrompt,
} from './geminiAnalyzer';
import {
  groundAndVerifyVacancyKeywords,
  verifyTermLevelInDescription,
} from '../shared/grounding';
import type { ExtractedKeyword, GeminiModelUsageState, Vacancy } from '../shared/types';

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

test('Item 1 & Item 2 & Item 4: PROMPT_VERSION is bumped to v4 and descriptions up to 18000 chars are not truncated', () => {
  assert.notEqual(PROMPT_VERSION, 'v3-ru-atomic-ats-4groups');
  assert.equal(PROMPT_VERSION, 'v4-ru-atomic-grounded-5groups');

  const text10k = 'A'.repeat(10000);
  const prep10k = prepareDescriptionForPrompt(text10k);
  assert.equal(prep10k.truncated, false);
  assert.equal(prep10k.text.length, 10000);

  const text18k = 'B'.repeat(18000);
  const prep18k = prepareDescriptionForPrompt(text18k);
  assert.equal(prep18k.truncated, false);
  assert.equal(prep18k.text.length, 18000);

  const text21k = 'C'.repeat(21500);
  const prep21k = prepareDescriptionForPrompt(text21k);
  assert.equal(prep21k.truncated, true);
  assert.equal(prep21k.originalLength, 21500);
  assert.equal(prep21k.text.length, 18000);
});

test('Item 3: buildAnalysisBatches packs up to 12 vacancies and 55000 chars, and split recovery halves batches on truncated JSON', async () => {
  const shortVacancies = Array.from({ length: 12 }, (_, idx) =>
    makeVacancy(`v${idx + 1}`, 'Опыт разработки на TypeScript и React. '.repeat(40)),
  );
  const oneBatch = buildAnalysisBatches(shortVacancies, 12);
  assert.equal(oneBatch.length, 1);
  assert.equal(oneBatch[0].length, 12);

  // Character cap of 55000 splits when total chars exceed 55000
  const largeVacancies = Array.from({ length: 5 }, (_, idx) =>
    makeVacancy(`big${idx + 1}`, 'X'.repeat(15000)),
  );
  const charBatches = buildAnalysisBatches(largeVacancies, 12);
  // 3 * 15000 = 45000 <= 55000; 4th would be 60000 > 55000 -> [3, 2]
  assert.equal(charBatches.length, 2);
  assert.equal(charBatches[0].length, 3);
  assert.equal(charBatches[1].length, 2);

  // Split recovery: batch of 4 fails with truncated JSON, splits into 2+2 and succeeds
  const batch4 = shortVacancies.slice(0, 4);
  const attemptedSizes: number[] = [];
  const splits: Array<[number, number, number]> = [];

  const recovered = await executeBatchWithSplitRecovery({
    batch: batch4,
    onSplit: (orig, left, right) => splits.push([orig, left, right]),
    runBatch: async (sub) => {
      attemptedSizes.push(sub.length);
      if (sub.length > 2) {
        throw new TruncatedJsonResponseError('Unexpected end of JSON input');
      }
      const map = new Map();
      for (const v of sub) {
        map.set(v.id, [{ term: 'TypeScript', group: 'technologies', level: 'required' }]);
      }
      return { resultsByVacancyId: map, totalTokens: sub.length * 100 };
    },
  });

  assert.deepEqual(attemptedSizes, [4, 2, 2]);
  assert.deepEqual(splits, [[4, 2, 2]]);
  assert.equal(recovered.splitCount, 1);
  assert.equal(recovered.totalTokens, 400);
  assert.equal(recovered.resultsByVacancyId.size, 4);
});

test('Item 8: classifyGeminiError detects User location is not supported and marks it non-retryable', () => {
  const errPayload = JSON.stringify({
    error: {
      code: 400,
      message: 'User location is not supported for the API use.',
      status: 'FAILED_PRECONDITION',
    },
  });
  const classified = classifyGeminiError(new Error(errPayload));
  assert.equal(classified.reason, 'ai_location_blocked');
  assert.equal(classified.retryable, false);
  assert.equal(classified.health, 'error');
  assert.equal(classified.message.includes('User location is not supported'), true);
});

test('executeBatchWithSplitRecovery saves results of the successful half even if the other half fails', async () => {
  const vacancies = [
    makeVacancy('v1', 'Описание 1'),
    makeVacancy('v2', 'Описание 2'),
    makeVacancy('v3', 'Описание 3'),
    makeVacancy('v4', 'Описание 4'),
  ];

  // Case A: batch of 4 truncates -> splits into [v1,v2] (succeeds) and [v3,v4] (fails with 503)
  const partialLeftOk = await executeBatchWithSplitRecovery({
    batch: vacancies,
    runBatch: async (sub) => {
      if (sub.length === 4) {
        throw new TruncatedJsonResponseError('Unexpected end of JSON input');
      }
      if (sub.some((v) => v.id === 'v3')) {
        throw new Error('{"error":{"code":503,"status":"UNAVAILABLE","message":"High demand"}}');
      }
      const map = new Map();
      for (const v of sub) {
        map.set(v.id, [{ term: 'Python', group: 'technologies', level: 'required' }]);
      }
      return { resultsByVacancyId: map, totalTokens: 250 };
    },
  });

  assert.equal(partialLeftOk.splitCount, 1);
  assert.equal(partialLeftOk.totalTokens, 250);
  assert.deepEqual(Array.from(partialLeftOk.resultsByVacancyId.keys()).sort(), ['v1', 'v2']);
  assert.deepEqual(Array.from(partialLeftOk.failedVacancyErrors.keys()).sort(), ['v3', 'v4']);
  assert.ok(partialLeftOk.lastError);

  // Case B: batch of 2 truncates -> splits into [v1] (still truncates) and [v2] (succeeds)
  const partialRightOk = await executeBatchWithSplitRecovery({
    batch: vacancies.slice(0, 2),
    runBatch: async (sub) => {
      if (sub.length === 2 || sub[0].id === 'v1') {
        throw new TruncatedJsonResponseError('Unexpected end of JSON input');
      }
      const map = new Map();
      map.set('v2', [{ term: 'Docker', group: 'technologies', level: 'required' }]);
      return { resultsByVacancyId: map, totalTokens: 120 };
    },
  });

  assert.deepEqual(Array.from(partialRightOk.resultsByVacancyId.keys()), ['v2']);
  assert.deepEqual(Array.from(partialRightOk.failedVacancyErrors.keys()), ['v1']);
  assert.equal(partialRightOk.totalTokens, 120);
});

test('Item 1: EXTRACTION_SYSTEM_INSTRUCTION excludes copyable example words and mandates strict text grounding', () => {
  const lowerPrompt = EXTRACTION_SYSTEM_INSTRUCTION.toLowerCase();
  assert.equal(
    lowerPrompt.includes('возвращай только слова и фразы, которые есть в тексте вакансии, ничего не добавляй от себя'),
    true,
  );
  for (const forbiddenExample of [
    'деплой',
    'мониторинг',
    'логи',
    'техдолг',
    'фичи',
    'багфиксинг',
    'kpi',
    'sla',
    'roi',
  ]) {
    const wordRe = new RegExp(`(?<![a-zа-яё])${forbiddenExample}(?![a-zа-яё])`, 'i');
    assert.equal(
      wordRe.test(lowerPrompt),
      false,
      `Prompt must NOT contain copyable example word "${forbiddenExample}"`,
    );
  }
});

test('Item 2 & Item 3: grounding verifies stems/EN-RU equivalents, drops hallucinations, and assigns plus only inside plus sections', () => {
  const description = [
    'Обязанности:',
    '• Настройка deploy-пайплайнов и разбор logs приложений.',
    '• Развитие архитектуры и оптимизация запросов.',
    '',
    'Будет плюсом:',
    '• Знание Kubernetes.',
  ].join('\n');

  const rawKeywords: ExtractedKeyword[] = [
    { term: 'деплой', group: 'tasks', level: 'plus' },
    { term: 'логи', group: 'tasks', level: 'required' },
    { term: 'Kubernetes', group: 'technologies', level: 'required' },
    { term: 'багфиксинг', group: 'tasks', level: 'required' },
    { term: 'техдолг', group: 'tasks', level: 'plus' },
  ];

  const grounded = groundAndVerifyVacancyKeywords({
    aiKeywords: rawKeywords,
    atsKeywords: [],
    description,
  });
  assert.deepEqual(grounded.droppedTerms.sort(), ['багфиксинг', 'техдолг']);

  const byTerm = new Map(grounded.keywords.map((k) => [k.term.toLowerCase(), k]));
  assert.equal(byTerm.get('деплой')?.level, 'required', 'deploy in Обязанности -> required');
  assert.equal(byTerm.get('логи')?.level, 'required', 'logs in Обязанности -> required');
  assert.equal(byTerm.get('kubernetes')?.level, 'plus', 'Kubernetes only in Будет плюсом -> plus');

  // Direct level verifier check
  const splitDesc = 'Требования:\n• Интеграции со сторонними сервисами.\nБудет преимуществом:\n• Опыт с Kafka.';
  assert.equal(verifyTermLevelInDescription('интеграции', 'plus', splitDesc), 'required');
  assert.equal(verifyTermLevelInDescription('Kafka', 'required', splitDesc), 'plus');
});

test('Item 6: ООО ЦУП (Python + Frappe) drops hallucinated buzzwords and fixes интеграции=required while keeping Docker/CI/CD/Git/ERPNext=plus', () => {
  const cupText = [
    'Цель роли: Разрабатывать и сопровождать серверную часть корпоративных ИТ-решений на базе Python и Frappe, обеспечивая техническую реализацию требований бизнеса, которые формализует аналитик, и эффективно используя инструменты искусственного интеллекта для ускорения и повышения качества разработки. Ключевые обязанности:',
    '• Разработка и поддержка backend-компонентов на Python с использованием фреймворка Frappe (ERPNext и кастомные приложения).',
    '• Реализация функциональных требований, описанных аналитиком (ТЗ, user stories, BPMN/UML-схемы), с уточнением деталей у аналитика и бизнес-заказчика.',
    '• Проектирование и оптимизация структуры данных, API, бизнес-логики и интеграций.',
    '• Участие в проектировании, тестировании, приёмке и запуске решений совместно с аналитиком и командой.',
    '• Активное применение AI-инструментов (GitHub Copilot, ChatGPT, Codeium и др.) для генерации кода, написания тестов, рефакторинга, документирования и поиска решений.',
    '• Сопровождение и документирование кода, участие в код-ревью, поддержание актуальности технической документации.',
    '• Выявление технических рисков и узких мест на ранних этапах, предложение способов их устранения.  Обязательные требования:',
    '• Опыт коммерческой разработки на Python от 3 лет.',
    '• Уверенное владение фреймворком Frappe (опыт создания/кастомизации приложений, знание архитектуры, ORM, API, хуков).',
    '• Опыт работы с базами данных (MySQL/MariaDB, PostgreSQL) и написания SQL-запросов.',
    '• Понимание принципов REST API, интеграций и микросервисной архитектуры (плюсом).',
    '• Навык эффективного использования AI-инструментов в повседневной разработке (генерация кода, тестов, документации, анализ ошибок).',
    '• Умение читать и понимать проектные артефакты аналитика (user stories, BPMN/UML-диаграммы, ТЗ).',
    '• Опыт работы в команде, взаимодействия с бизнес-заказчиками и аналитиками.',
    '• Высшее образование (техническое, ИТ или смежное).  Будет преимуществом:',
    '• Опыт участия в проектах в сфере электроэнергетики (цифровизация, автоматизация технологических процессов, учёт ресурсов, диспетчеризация).',
    '• Знание отраслевой специфики энергетики и нормативной базы.',
    '• Опыт работы с ERP-системами (ERPNext).',
    '• Знание Docker, CI/CD, Git.  Личностные качества:',
    '• Аналитическое мышление, системность.',
    '• Коммуникабельность, умение работать в команде.',
    '• Готовность к многозадачности и работе в условиях меняющихся требований.',
  ].join('\n');

  const simulatedHallucinatedAiOutput: ExtractedKeyword[] = [
    { term: 'Python', group: 'technologies', level: 'required' },
    { term: 'Frappe', group: 'technologies', level: 'required' },
    { term: 'ERPNext', group: 'technologies', level: 'required' },
    { term: 'интеграции', group: 'tasks', level: 'plus' },
    { term: 'Docker', group: 'technologies', level: 'plus' },
    { term: 'CI/CD', group: 'technologies', level: 'plus' },
    { term: 'Git', group: 'technologies', level: 'plus' },
    // Hallucinations absent from ЦУП text:
    { term: 'фичи', group: 'tasks', level: 'required' },
    { term: 'багфиксинг', group: 'tasks', level: 'required' },
    { term: 'деплой', group: 'tasks', level: 'required' },
    { term: 'мониторинг', group: 'tasks', level: 'required' },
    { term: 'логирование', group: 'tasks', level: 'required' },
    { term: 'техдолг', group: 'tasks', level: 'plus' },
  ];

  const grounded = groundAndVerifyVacancyKeywords({
    aiKeywords: simulatedHallucinatedAiOutput,
    atsKeywords: [],
    description: cupText,
  });
  const keptTerms = new Set(grounded.keywords.map((k) => k.term.toLowerCase()));
  const droppedSet = new Set(grounded.droppedTerms.map((t) => t.toLowerCase()));

  for (const hallucinated of ['фичи', 'багфиксинг', 'деплой', 'мониторинг', 'логирование', 'техдолг']) {
    assert.equal(keptTerms.has(hallucinated), false, `Hallucinated word "${hallucinated}" must be dropped`);
    assert.equal(droppedSet.has(hallucinated), true, `"${hallucinated}" must be recorded in droppedTerms`);
  }

  const byLower = new Map(grounded.keywords.map((k) => [k.term.toLowerCase(), k]));
  assert.equal(byLower.get('интеграции')?.level, 'required');
  assert.equal(byLower.get('docker')?.level, 'plus');
  assert.equal(byLower.get('ci/cd')?.level, 'plus');
  assert.equal(byLower.get('git')?.level, 'plus');
  // ERPNext appears only parenthetically in Ключевые обязанности ("(ERPNext и кастомные приложения)") + explicitly under Будет преимуществом -> plus!
  assert.equal(byLower.get('erpnext')?.level, 'plus');
});


