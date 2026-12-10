import test from 'node:test';
import assert from 'node:assert/strict';
import * as XLSX from 'xlsx';
import { computeAnalytics, splitAtomicTerms } from './analytics';
import { buildExcelWorkbookBytes, buildRussianCsv, buildTwoColumnCsv } from './exportUtils';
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
});
