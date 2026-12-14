import test from 'node:test';
import assert from 'node:assert/strict';
import * as XLSX from 'xlsx';
import { computeAnalytics, splitAtomicTerms } from './analytics';
import { extractConversationalAtsKeywords } from './atsKeywords';
import { buildExcelWorkbookBytes, buildRussianCsv, buildTwoColumnCsv } from './exportUtils';
import { pruneStaleResumeOverrides } from './matcher';
import type { SynonymGroup, Vacancy } from './types';

test('splitAtomicTerms guarantees one term per cell while keeping CI/CD atomic', () => {
  assert.deepEqual(splitAtomicTerms('Docker, Kubernetes; Redis'), ['Docker', 'Kubernetes', 'Redis']);
  assert.deepEqual(splitAtomicTerms('CI/CD'), ['CI/CD']);
  assert.deepEqual(splitAtomicTerms('REST / GraphQL'), ['REST', 'GraphQL']);
  assert.deepEqual(splitAtomicTerms('• Оптимизация производительности.'), ['Оптимизация производительности']);
});

test('computeAnalytics merges synonyms without double-counting the same vacancy and applies stop-words', () => {
  const synonyms: SynonymGroup[] = [
    { id: 's1', canonical: 'PostgreSQL', aliases: ['Postgres'] },
    { id: 's2', canonical: 'JavaScript', aliases: ['JS'] },
  ];

  const vacancies: Vacancy[] = [
    {
      id: 'v1',
      title: 'Senior Frontend-разработчик',
      company: 'A',
      area: 'Москва',
      experience: 'От 3 до 6 лет',
      description: 'Desc 1',
      keySkills: ['JS', 'JavaScript', 'Postgres'],
      source: 'manual',
      collectedAt: '2026-01-01T00:00:00Z',
      analysisStatus: 'done',
      extractedKeywords: [
        { term: 'Postgres', group: 'technologies', level: 'plus' },
        { term: 'PostgreSQL', group: 'technologies', level: 'required' },
        { term: 'Опыт работы', group: 'soft_skills', level: 'required' },
        { term: 'Java', group: 'technologies', level: 'plus' },
      ],
    },
    {
      id: 'v2',
      title: 'Senior Frontend-разработчик (Удалённо)',
      company: 'B',
      area: 'Москва',
      experience: 'От 3 до 6 лет',
      description: 'Desc 2',
      keySkills: ['PostgreSQL'],
      source: 'manual',
      collectedAt: '2026-01-01T00:00:00Z',
      analysisStatus: 'done',
      extractedKeywords: [
        { term: 'PostgreSQL', group: 'technologies', level: 'required' },
        { term: 'JavaScript', group: 'technologies', level: 'required' },
      ],
    },
  ];

  const summary = computeAnalytics(vacancies, 'Пишу на JavaScript и PostgreSQL', ['опыт работы'], synonyms);

  // Stop-word "Опыт работы" must be excluded
  assert.equal(summary.textKeywords.some((k) => k.key === 'опыт работы'), false);

  // PostgreSQL appeared as both Postgres and PostgreSQL in v1, plus PostgreSQL in v2 -> vacancyCount MUST be 2 (not 3)
  const pgKw = summary.textKeywords.find((k) => k.term === 'PostgreSQL');
  assert.ok(pgKw);
  assert.equal(pgKw.vacancyCount, 2);
  assert.equal(pgKw.requiredCount, 2);
  assert.equal(pgKw.plusCount, 0);
  assert.equal(pgKw.inResume, true);

  // Java must NOT falsely match JavaScript in resume
  const javaKw = summary.textKeywords.find((k) => k.term === 'Java');
  assert.ok(javaKw);
  assert.equal(javaKw.inResume, false);

  // hhTags: JS + JavaScript in v1 merged to JavaScript (count = 1); Postgres + PostgreSQL -> PostgreSQL (count = 2)
  const pgTag = summary.hhTags.find((t) => t.tag === 'PostgreSQL');
  assert.ok(pgTag);
  assert.equal(pgTag.vacancyCount, 2);

  const jsTag = summary.hhTags.find((t) => t.tag === 'JavaScript');
  assert.ok(jsTag);
  assert.equal(jsTag.vacancyCount, 1);

  // Exact title grouping cleans "(Удалённо)"
  assert.equal(summary.titleStats.exactTitles[0]?.title, 'Senior Frontend-разработчик');
  assert.equal(summary.titleStats.exactTitles[0]?.count, 2);
});

test('Russian Excel CSV uses UTF-8 BOM, semicolon delimiter, CRLF, and neutralizes formulas', () => {
  const csv = buildRussianCsv([
    ['Навык', 'Частота', 'Формула'],
    ['React; TypeScript', 5, '=CMD|test'],
  ]);

  assert.equal(csv.startsWith('\uFEFF'), true);
  assert.equal(csv.includes('\r\n'), true);
  assert.equal(csv.includes('"React; TypeScript";5;\'=CMD|test'), true);
});

test('Excel workbook export produces valid multi-sheet XLSX with Russian headers', () => {
  const vacancies: Vacancy[] = [
    {
      id: 'v1',
      title: 'Frontend-разработчик',
      company: 'Тест',
      area: 'Москва',
      experience: '1-3 года',
      description: 'TypeScript',
      keySkills: ['TypeScript'],
      source: 'manual',
      collectedAt: '2026-01-01T00:00:00Z',
      analysisStatus: 'done',
      extractedKeywords: [{ term: 'TypeScript', group: 'technologies', level: 'required' }],
    },
  ];
  const analytics = computeAnalytics(vacancies, 'TypeScript', [], []);
  const bytes = buildExcelWorkbookBytes({
    analytics,
    vacancies,
    stopWords: [],
    synonymGroups: [],
    lastCollectionNotice: null,
    lastAnalysisNotice: null,
  });

  const wb = XLSX.read(bytes, { type: 'array' });
  assert.deepEqual(wb.SheetNames, [
    'Два столбца',
    'Слова из описаний',
    'Теги hh.ru',
    'Названия должностей',
    'Вакансии',
    'Отчёт и полнота',
  ]);

  const twoColCsv = buildTwoColumnCsv(analytics);
  assert.equal(twoColCsv.includes('TypeScript'), true);

  // Item 13: Sheet "Два столбца" must store counts and percentages as numeric cells (not strings)
  const twoColSheet = wb.Sheets['Два столбца'];
  assert.ok(twoColSheet);
  // Row 2 (index 2 in A1 notation): C2=requiredCount, D2=plusCount, E2=vacancyCount, F2=vacancyShare, I2=tag.vacancyCount, J2=tag.vacancyShare
  for (const addr of ['C2', 'D2', 'E2', 'F2', 'I2', 'J2']) {
    const cell = twoColSheet[addr];
    assert.ok(cell, `Expected cell ${addr} on sheet Два столбца`);
    assert.equal(cell.t, 'n', `Expected cell ${addr} to be numeric, got type=${cell.t} value=${cell.v}`);
    assert.equal(typeof cell.v, 'number');
  }
});

test('Item 1: splitAtomicTerms preserves leading digits/dots (1С, .NET, 44-ФЗ, 3D) and TCP/IP стек while stripping only list markers', () => {
  assert.deepEqual(splitAtomicTerms('1С'), ['1С']);
  assert.deepEqual(splitAtomicTerms('.NET'), ['.NET']);
  assert.deepEqual(splitAtomicTerms('44-ФЗ'), ['44-ФЗ']);
  assert.deepEqual(splitAtomicTerms('3D'), ['3D']);
  assert.deepEqual(splitAtomicTerms('TCP/IP стек'), ['TCP/IP стек']);

  // Only list markers ("• ", "- ", "1. ", "2) ") should be stripped
  assert.deepEqual(splitAtomicTerms('• 1С'), ['1С']);
  assert.deepEqual(splitAtomicTerms('- .NET'), ['.NET']);
  assert.deepEqual(splitAtomicTerms('1. 44-ФЗ'), ['44-ФЗ']);
  assert.deepEqual(splitAtomicTerms('2) 3D'), ['3D']);
  assert.deepEqual(splitAtomicTerms('1. Python, 2) Docker'), ['Python', 'Docker']);
  assert.deepEqual(splitAtomicTerms('CI/CD / Docker'), ['CI/CD', 'Docker']);
});

test('24/7 must NOT be split by slash in splitAtomicTerms', () => {
  assert.deepEqual(splitAtomicTerms('24/7'), ['24/7']);
  assert.deepEqual(splitAtomicTerms('Поддержка 24/7'), ['Поддержка 24/7']);
  assert.deepEqual(splitAtomicTerms('Дежурства 24/7, мониторинг'), ['Дежурства 24/7', 'мониторинг']);
  assert.deepEqual(splitAtomicTerms('24/7 / on-call'), ['24/7', 'on-call']);
  assert.deepEqual(splitAtomicTerms('Поддержка 24/7/365'), ['Поддержка 24/7/365']);
});

test('3-status resume analytics, manual overrides, and separate Excel reporting for similar matches', () => {
  const vacancies: Vacancy[] = [
    {
      id: 'v1',
      title: 'DevOps-инженер',
      company: 'Тест',
      area: 'Москва',
      experience: '3-6 лет',
      description: 'Linux, Администрирование, Kubernetes',
      keySkills: ['Linux', 'Администрирование', 'Kubernetes'],
      source: 'manual',
      collectedAt: '2026-01-01T00:00:00Z',
      analysisStatus: 'done',
      extractedKeywords: [
        { term: 'Linux', group: 'technologies', level: 'required' },
        { term: 'Администрирование', group: 'tasks', level: 'required' },
        { term: 'Kubernetes', group: 'technologies', level: 'required' },
      ],
    },
  ];

  const resume = 'Работал с Linux и администрировал серверы в проде.';
  const baseAnalytics = computeAnalytics(vacancies, resume, [], []);

  const linuxKw = baseAnalytics.textKeywords.find((k) => k.term === 'Linux');
  const adminKw = baseAnalytics.textKeywords.find((k) => k.term === 'Администрирование');
  const k8sKw = baseAnalytics.textKeywords.find((k) => k.term === 'Kubernetes');

  assert.equal(linuxKw?.resumeStatus, 'present');
  assert.equal(linuxKw?.inResume, true);
  // "Похоже, проверь" must NOT be counted as "Есть" (inResume === false)
  assert.equal(adminKw?.resumeStatus, 'similar');
  assert.equal(adminKw?.inResume, false);
  assert.equal(adminKw?.resumeSnippet?.includes('администрировал'), true);
  assert.equal(k8sKw?.resumeStatus, 'absent');
  assert.equal(k8sKw?.inResume, false);

  // Excel must label "Похоже, проверь" separately and report its count/percentage separately from "Есть"
  const bytes = buildExcelWorkbookBytes({
    analytics: baseAnalytics,
    vacancies,
    stopWords: [],
    synonymGroups: [],
    lastCollectionNotice: null,
    lastAnalysisNotice: null,
  });
  const wb = XLSX.read(bytes, { type: 'array' });
  const twoColRows = XLSX.utils.sheet_to_json<Array<string | number>>(wb.Sheets['Два столбца'], { header: 1 });
  const adminRow = twoColRows.find((r) => r[0] === 'Администрирование');
  assert.ok(adminRow);
  assert.equal(adminRow[6], 'Похоже, проверь');

  const reportRows = XLSX.utils.sheet_to_json<Array<string | number>>(wb.Sheets['Отчёт и полнота'], { header: 1 });
  const presentRow = reportRows.find((r) => r[0] === 'Резюме — слова из описаний: Есть (шт.)');
  const similarRow = reportRows.find((r) => r[0] === 'Резюме — слова из описаний: Похоже, проверь (шт.)');
  const absentRow = reportRows.find((r) => r[0] === 'Резюме — слова из описаний: Нет (шт.)');
  assert.equal(presentRow?.[1], 1);
  assert.equal(similarRow?.[1], 1);
  assert.equal(absentRow?.[1], 1);

  // Manual override: clicking "Засчитать" promotes similar -> present; clicking "Нет" sets absent
  const savedPhrase = adminKw?.resumeSnippet ?? '';
  assert.ok(savedPhrase.includes('администрировал'));

  const confirmed = computeAnalytics(vacancies, resume, [], [], {
    администрирование: { decision: 'present', phrase: savedPhrase },
  });
  assert.equal(confirmed.textKeywords.find((k) => k.term === 'Администрирование')?.resumeStatus, 'present');
  assert.equal(confirmed.textKeywords.find((k) => k.term === 'Администрирование')?.inResume, true);

  const rejected = computeAnalytics(vacancies, resume, [], [], {
    администрирование: { decision: 'absent', phrase: savedPhrase },
  });
  assert.equal(rejected.textKeywords.find((k) => k.term === 'Администрирование')?.resumeStatus, 'absent');
  assert.equal(rejected.textKeywords.find((k) => k.term === 'Администрирование')?.inResume, false);
});

test('Manual resume match overrides are bound to the matched phrase and reset when resume text changes', () => {
  const vacancies: Vacancy[] = [
    {
      id: 'v1',
      title: 'Системный администратор',
      company: 'Тест',
      area: 'Москва',
      experience: '3-6 лет',
      description: 'Администрирование и проектирование систем.',
      keySkills: ['Администрирование'],
      source: 'manual',
      collectedAt: '2026-01-01T00:00:00Z',
      analysisStatus: 'done',
      extractedKeywords: [
        { term: 'Администрирование', group: 'tasks', level: 'required' },
        { term: 'Проектирование', group: 'tasks', level: 'required' },
      ],
    },
  ];

  const resumeV1 = 'Опыт: администрировал серверы Linux и участвовал в проекте миграции.';
  const firstRun = computeAnalytics(vacancies, resumeV1, [], []);
  const adminFirst = firstRun.textKeywords.find((k) => k.term === 'Администрирование');
  const projFirst = firstRun.textKeywords.find((k) => k.term === 'Проектирование');
  assert.equal(adminFirst?.resumeStatus, 'similar');
  assert.equal(projFirst?.resumeStatus, 'similar');

  const overrides = {
    администрирование: { decision: 'present' as const, phrase: adminFirst!.resumeSnippet! },
    проектирование: { decision: 'absent' as const, phrase: projFirst!.resumeSnippet! },
  };

  // While phrases remain in resumeV1, both manual overrides apply
  const applied = computeAnalytics(vacancies, resumeV1, [], [], overrides);
  assert.equal(applied.textKeywords.find((k) => k.term === 'Администрирование')?.resumeStatus, 'present');
  assert.equal(applied.textKeywords.find((k) => k.term === 'Администрирование')?.resumeOverride, 'present');
  assert.equal(applied.textKeywords.find((k) => k.term === 'Проектирование')?.resumeStatus, 'absent');
  assert.equal(applied.textKeywords.find((k) => k.term === 'Проектирование')?.resumeOverride, 'absent');

  // Switch to a completely different resume where neither phrase exists -> both overrides MUST reset
  const resumeV2 = 'Разрабатывал мобильные приложения на Swift и Kotlin.';
  const afterFullChange = computeAnalytics(vacancies, resumeV2, [], [], overrides);
  assert.equal(afterFullChange.textKeywords.find((k) => k.term === 'Администрирование')?.resumeStatus, 'absent');
  assert.equal(afterFullChange.textKeywords.find((k) => k.term === 'Администрирование')?.resumeOverride, undefined);
  assert.equal(afterFullChange.textKeywords.find((k) => k.term === 'Проектирование')?.resumeStatus, 'absent');
  assert.equal(afterFullChange.textKeywords.find((k) => k.term === 'Проектирование')?.resumeOverride, undefined);
  assert.deepEqual(pruneStaleResumeOverrides(overrides, resumeV2), {});

  // Switch to a resume with a DIFFERENT phrase sharing the root -> old override resets back to 'similar' for re-check
  const resumeV3 = 'Опыт: администрировал офисную сеть на Windows.';
  const afterPartialChange = computeAnalytics(vacancies, resumeV3, [], [], overrides);
  assert.equal(afterPartialChange.textKeywords.find((k) => k.term === 'Администрирование')?.resumeStatus, 'similar');
  assert.equal(afterPartialChange.textKeywords.find((k) => k.term === 'Администрирование')?.resumeOverride, undefined);
});

test('extractConversationalAtsKeywords complements formal extraction with everyday IT/ATS keywords without false positives', () => {
  const itDescription = [
    'Обязанности:',
    '— Поддержка сервисов в проде, разбор инцидентов и деплой релизов',
    '— Настройка мониторинга, логов, бэкапов и контроль SLA и KPI',
    '— Разгребание легаси и техдолга, сбор метрик и аналитики',
    'Будет плюсом:',
    '— Опыт с хайлоадом и быстрыми хотфиксами',
  ].join('\n');

  const extracted = extractConversationalAtsKeywords(itDescription);
  const byTerm = new Map(extracted.map((k) => [k.term, k]));

  for (const expected of ['прод', 'инциденты', 'деплой', 'релизы', 'мониторинг', 'логи', 'бэкапы', 'SLA', 'KPI', 'легаси', 'техдолг', 'метрики', 'аналитика']) {
    assert.ok(byTerm.has(expected), `Expected ATS keyword "${expected}" to be extracted`);
    assert.equal(byTerm.get(expected)?.level, 'required');
  }
  assert.equal(byTerm.get('хайлоад')?.level, 'plus');
  assert.equal(byTerm.get('хотфиксы')?.level, 'plus');

  // False-positive guard: "продукта"/"продажи" must NOT match "прод"; "логика"/"логистика" must NOT match "логи"; URLs/emails ignored
  const noisyText = 'Развитие продукта и продажи, бизнес-логика и логистика. Пишите на metrics@company.ru или https://deploy.example.com/sla';
  const noisyExtracted = extractConversationalAtsKeywords(noisyText).map((k) => k.term);
  assert.equal(noisyExtracted.includes('прод'), false);
  assert.equal(noisyExtracted.includes('логи'), false);
  assert.equal(noisyExtracted.includes('метрики'), false);
  assert.equal(noisyExtracted.includes('деплой'), false);
  assert.equal(noisyExtracted.includes('SLA'), false);

  // Screenshot-style keywords (marketing example) also work cleanly
  const marketingDesc = 'Аналитика и метрики: ROI, KPI, LTV, проверка гипотез, ключевые показатели, соцсети и конкуренты.';
  const mTerms = extractConversationalAtsKeywords(marketingDesc).map((k) => k.term);
  for (const expected of ['аналитика', 'метрики', 'ROI', 'KPI', 'LTV', 'гипотезы', 'ключевые показатели', 'показатели', 'соцсети', 'конкуренты']) {
    assert.ok(mTerms.includes(expected), `Expected "${expected}" in marketing ATS extraction`);
  }

  // computeAnalytics keeps existing Gemini keywords AND complements them with ATS keywords
  const vacancy: Vacancy = {
    id: 'v-ats',
    title: 'Backend-разработчик',
    company: 'Тех',
    area: 'Москва',
    experience: '3-6 лет',
    description: itDescription,
    keySkills: ['Go'],
    source: 'manual',
    collectedAt: '2026-01-01T00:00:00Z',
    analysisStatus: 'done',
    extractedKeywords: [
      { term: 'Go', group: 'technologies', level: 'required' },
      { term: 'PostgreSQL', group: 'technologies', level: 'required' },
    ],
  };
  const summary = computeAnalytics([vacancy], '', [], []);
  const terms = summary.textKeywords.map((k) => k.term);
  assert.equal(terms.includes('Go'), true);
  assert.equal(terms.includes('PostgreSQL'), true);
  assert.equal(terms.includes('прод'), true);
  assert.equal(terms.includes('деплой'), true);
  assert.equal(terms.includes('инциденты'), true);
  assert.equal(terms.includes('SLA'), true);
});

test('Merges phrase/inflection/case/spelling variants: Интеграция с X, Nest.js/NestJS, ревью/Код-ревью', () => {
  const vacancies: Vacancy[] = [
    {
      id: 'v1',
      title: 'Backend-разработчик',
      company: 'Alpha',
      area: 'Москва',
      experience: '3-6 лет',
      description: 'NestJS и ревью кода',
      keySkills: ['Nest.js', 'Java'],
      source: 'hh_search',
      collectedAt: '2026-01-01T00:00:00Z',
      analysisStatus: 'done',
      extractedKeywords: [
        { term: 'Интеграция с 1С', group: 'tasks', level: 'required' },
        { term: 'Nest.js', group: 'technologies', level: 'required' },
        { term: 'ревью', group: 'tasks', level: 'plus' },
        { term: 'рефакторинг', group: 'tasks', level: 'required' },
        { term: 'Java', group: 'technologies', level: 'required' },
      ],
    },
    {
      id: 'v2',
      title: 'Backend-разработчик',
      company: 'Beta',
      area: 'Москва',
      experience: '3-6 лет',
      description: 'Nest.js и Код-ревью',
      keySkills: ['NestJS', 'JavaScript'],
      source: 'hh_search',
      collectedAt: '2026-01-01T00:00:00Z',
      analysisStatus: 'done',
      extractedKeywords: [
        { term: 'Интеграции с 1С', group: 'tasks', level: 'required' },
        { term: 'NestJS', group: 'technologies', level: 'required' },
        { term: 'Код-ревью', group: 'tasks', level: 'required' },
        { term: 'Рефакторинг', group: 'tasks', level: 'required' },
        { term: 'JavaScript', group: 'technologies', level: 'required' },
      ],
    },
    {
      id: 'v3',
      title: 'Backend-разработчик',
      company: 'Gamma',
      area: 'Москва',
      experience: '3-6 лет',
      description: 'nestjs, code review',
      keySkills: ['nestjs'],
      source: 'hh_search',
      collectedAt: '2026-01-01T00:00:00Z',
      analysisStatus: 'done',
      extractedKeywords: [
        { term: 'интеграции с 1С', group: 'tasks', level: 'plus' },
        { term: 'nestjs', group: 'technologies', level: 'required' },
        { term: 'Code Review', group: 'tasks', level: 'required' },
      ],
    },
  ];

  // Must merge automatically EVEN with empty synonymGroups (existing saved workspaces)
  const summary = computeAnalytics(vacancies, 'Опыт с NestJS и проведением ревью.', [], []);

  const integrationRows = summary.textKeywords.filter((k) => k.term.toLowerCase().includes('1с'));
  assert.equal(integrationRows.length, 1);
  assert.equal(integrationRows[0].term, 'Интеграция с 1С');
  assert.equal(integrationRows[0].vacancyCount, 3);
  assert.equal(integrationRows[0].requiredCount, 2);
  assert.equal(integrationRows[0].plusCount, 1);

  const nestRows = summary.textKeywords.filter((k) => k.term.toLowerCase().includes('nest'));
  assert.equal(nestRows.length, 1);
  assert.equal(nestRows[0].vacancyCount, 3);
  assert.equal(nestRows[0].inResume, true);

  const nestTagRows = summary.hhTags.filter((t) => t.tag.toLowerCase().includes('nest'));
  assert.equal(nestTagRows.length, 1);
  assert.equal(nestTagRows[0].vacancyCount, 3);
  assert.equal(nestTagRows[0].inResume, true);

  const reviewRows = summary.textKeywords.filter((k) => k.term.toLowerCase().includes('ревью'));
  assert.equal(reviewRows.length, 1);
  assert.equal(reviewRows[0].term, 'Код-ревью');
  assert.equal(reviewRows[0].vacancyCount, 3);
  assert.equal(reviewRows[0].inResume, true);

  const refactorRows = summary.textKeywords.filter((k) => k.term.toLowerCase() === 'рефакторинг');
  assert.equal(refactorRows.length, 1);
  assert.equal(refactorRows[0].term, 'Рефакторинг');
  assert.equal(refactorRows[0].vacancyCount, 2);

  // Strict non-regression: Java and JavaScript remain strictly separate
  assert.equal(summary.textKeywords.some((k) => k.term === 'Java'), true);
  assert.equal(summary.textKeywords.some((k) => k.term === 'JavaScript'), true);
});

test('General atsKeywords (поддержка, анализ, нагрузка, безопасность, оптимизация) require an object and never appear standalone', () => {
  const bareText = [
    'Обязанности:',
    '— Поддержка и развитие проектов в компании',
    '— Анализ и проектирование систем',
    '— Оптимизация и рефакторинг',
    '— Безопасность в компании и надежность',
    '— Работа под нагрузкой',
  ].join('\n');

  const bareTerms = extractConversationalAtsKeywords(bareText).map((k) => k.term.toLowerCase());
  for (const forbidden of ['поддержка', 'анализ', 'нагрузка', 'безопасность', 'оптимизация']) {
    assert.equal(bareTerms.includes(forbidden), false, `Bare general word "${forbidden}" must NOT be emitted`);
  }
  assert.equal(bareTerms.some((t) => t.startsWith('поддержка ')), false);
  assert.equal(bareTerms.some((t) => t.startsWith('анализ ')), false);
  assert.equal(bareTerms.some((t) => t.startsWith('оптимизация ')), false);

  const objectBoundText = [
    'Обязанности:',
    '— Поддержка пользователей и поддержка 24/7',
    '— Анализ логов и анализ требований',
    '— Оптимизация SQL-запросов и оптимизация баз данных',
    '— Информационная безопасность и безопасность данных',
    '— Высокая нагрузка, нагрузочное тестирование, снижение нагрузки на БД',
  ].join('\n');

  const extractedTerms = extractConversationalAtsKeywords(objectBoundText).map((k) => k.term);
  for (const forbidden of ['поддержка', 'анализ', 'нагрузка', 'безопасность', 'оптимизация']) {
    assert.equal(extractedTerms.includes(forbidden), false, `Standalone "${forbidden}" must NOT appear`);
  }
  for (const expected of [
    'поддержка пользователей',
    'поддержка 24/7',
    'анализ логов',
    'анализ требований',
    'оптимизация SQL-запросов',
    'оптимизация баз данных',
    'информационная безопасность',
    'безопасность данных',
    'высокая нагрузка',
    'нагрузочное тестирование',
    'нагрузка на БД',
  ]) {
    assert.ok(extractedTerms.includes(expected), `Expected object-bound ATS phrase "${expected}" in [${extractedTerms.join(', ')}]`);
  }
});

test('Excel Vacancies sheet writes "тегов нет на hh" for hh.ru vacancies with empty keySkills', () => {
  const vacancies: Vacancy[] = [
    {
      id: 'hh-1',
      hhId: '1',
      title: 'Python-разработчик',
      company: 'A',
      area: 'Москва',
      experience: '1-3 года',
      description: 'Python',
      keySkills: [],
      keySkillsStatus: 'empty_on_hh',
      source: 'hh_search',
      collectedAt: '2026-01-01T00:00:00Z',
      analysisStatus: 'done',
      extractedKeywords: [{ term: 'Python', group: 'technologies', level: 'required' }],
    },
    {
      id: 'hh-2',
      hhId: '2',
      title: 'Go-разработчик',
      company: 'B',
      area: 'Москва',
      experience: '1-3 года',
      description: 'Go',
      keySkills: [],
      keySkillsStatus: 'parse_unconfirmed',
      source: 'hh_search',
      collectedAt: '2026-01-01T00:00:00Z',
      analysisStatus: 'done',
      extractedKeywords: [{ term: 'Go', group: 'technologies', level: 'required' }],
    },
  ];
  const analytics = computeAnalytics(vacancies, '', [], []);
  const bytes = buildExcelWorkbookBytes({
    analytics,
    vacancies,
    stopWords: [],
    synonymGroups: [],
    lastCollectionNotice: null,
    lastAnalysisNotice: null,
  });
  const wb = XLSX.read(bytes, { type: 'array' });
  const rows = XLSX.utils.sheet_to_json<Array<string | number>>(wb.Sheets['Вакансии'], { header: 1 });
  assert.equal(rows[1]?.[8], 'тегов нет на hh');
  assert.equal(rows[2]?.[8], 'не прочитались');
});




