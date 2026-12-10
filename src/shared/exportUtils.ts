import * as XLSX from 'xlsx';
import { KEYWORD_GROUP_LABELS } from './constants';
import type { AnalyticsSummary, RunNotice, SynonymGroup, Vacancy } from './types';

/**
 * Prevents spreadsheet formula injection while keeping pure numeric values untouched.
 */
export function sanitizeSpreadsheetCell(value: string | number | boolean | null | undefined): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  const str = String(value);
  if (/^[=+\-@\t\r]/.test(str)) {
    return `'${str}`;
  }
  return str;
}

/**
 * Formats a 2D table as Russian Excel-compatible CSV:
 * - UTF-8 BOM (\uFEFF) so Cyrillic opens cleanly without mojibake
 * - Semicolon (;) field delimiter for Russian locale Excel
 * - CRLF (\r\n) line endings and RFC-4180 quoting
 */
export function buildRussianCsv(rows: Array<Array<string | number | boolean | null | undefined>>): string {
  const lines = rows.map((row) =>
    row
      .map((cell) => {
        const safe = sanitizeSpreadsheetCell(cell);
        const needsQuotes = /[;"\r\n]/.test(safe);
        if (needsQuotes) {
          return `"${safe.replace(/"/g, '""')}"`;
        }
        return safe;
      })
      .join(';'),
  );
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

export function buildTwoColumnCsv(analytics: AnalyticsSummary): string {
  const header = [
    'Слово / фраза из описания',
    'Группа',
    'Обязательно (вак.)',
    'Будет плюсом (вак.)',
    'Всего в текстах (вак.)',
    'Доля текстов (%)',
    'В резюме (текст)',
    'Тег hh.ru',
    'Частота тега (вак.)',
    'Доля тегов (%)',
    'В резюме (тег)',
  ];

  const maxLen = Math.max(analytics.textKeywords.length, analytics.hhTags.length);
  const rows: Array<Array<string | number>> = [header];

  for (let i = 0; i < maxLen; i += 1) {
    const kw = analytics.textKeywords[i];
    const tag = analytics.hhTags[i];
    rows.push([
      kw ? kw.term : '',
      kw ? KEYWORD_GROUP_LABELS[kw.group] : '',
      kw ? kw.requiredCount : '',
      kw ? kw.plusCount : '',
      kw ? kw.vacancyCount : '',
      kw ? kw.vacancyShare.toString().replace('.', ',') : '',
      kw ? (kw.inResume ? 'Да' : 'Нет') : '',
      tag ? tag.tag : '',
      tag ? tag.vacancyCount : '',
      tag ? tag.vacancyShare.toString().replace('.', ',') : '',
      tag ? (tag.inResume ? 'Да' : 'Нет') : '',
    ]);
  }

  return buildRussianCsv(rows);
}

export function buildMissingResumeCsv(analytics: AnalyticsSummary): string {
  const header = ['Источник', 'Навык / требование', 'Группа', 'Обязательно (вак.)', 'Будет плюсом (вак.)', 'Всего вакансий', 'Доля (%)'];
  const rows: Array<Array<string | number>> = [header];

  for (const kw of analytics.textKeywords) {
    if (kw.inResume) continue;
    rows.push([
      'Описание (ИИ)',
      kw.term,
      KEYWORD_GROUP_LABELS[kw.group],
      kw.requiredCount,
      kw.plusCount,
      kw.vacancyCount,
      kw.vacancyShare.toString().replace('.', ','),
    ]);
  }

  for (const tag of analytics.hhTags) {
    if (tag.inResume) continue;
    rows.push([
      'Тег hh.ru',
      tag.tag,
      'Ключевой навык hh.ru',
      '',
      '',
      tag.vacancyCount,
      tag.vacancyShare.toString().replace('.', ','),
    ]);
  }

  return buildRussianCsv(rows);
}

export function buildExcelWorkbookBytes(params: {
  analytics: AnalyticsSummary;
  vacancies: Vacancy[];
  stopWords: string[];
  synonymGroups: SynonymGroup[];
  lastCollectionNotice: RunNotice | null;
  lastAnalysisNotice: RunNotice | null;
}): Uint8Array {
  const { analytics, vacancies, stopWords, synonymGroups, lastCollectionNotice, lastAnalysisNotice } = params;
  const wb = XLSX.utils.book_new();

  // Sheet 1: Two-column comparative view
  const twoColData = [
    [
      'Слово / фраза из описания',
      'Группа',
      'Обязательно',
      'Будет плюсом',
      'Вакансий (текст)',
      'Доля (%)',
      'Есть в резюме',
      'Тег hh.ru',
      'Вакансий (тег)',
      'Доля тегов (%)',
      'Тег в резюме',
    ],
  ];
  const maxRows = Math.max(analytics.textKeywords.length, analytics.hhTags.length);
  for (let i = 0; i < maxRows; i += 1) {
    const kw = analytics.textKeywords[i];
    const tag = analytics.hhTags[i];
    twoColData.push([
      kw ? sanitizeSpreadsheetCell(kw.term) : '',
      kw ? KEYWORD_GROUP_LABELS[kw.group] : '',
      kw ? String(kw.requiredCount) : '',
      kw ? String(kw.plusCount) : '',
      kw ? String(kw.vacancyCount) : '',
      kw ? String(kw.vacancyShare) : '',
      kw ? (kw.inResume ? 'Да' : 'Нет') : '',
      tag ? sanitizeSpreadsheetCell(tag.tag) : '',
      tag ? String(tag.vacancyCount) : '',
      tag ? String(tag.vacancyShare) : '',
      tag ? (tag.inResume ? 'Да' : 'Нет') : '',
    ]);
  }
  const wsTwoCol = XLSX.utils.aoa_to_sheet(twoColData);
  wsTwoCol['!cols'] = [
    { wch: 34 }, { wch: 20 }, { wch: 13 }, { wch: 14 }, { wch: 16 }, { wch: 11 }, { wch: 14 },
    { wch: 28 }, { wch: 15 }, { wch: 15 }, { wch: 14 },
  ];
  XLSX.utils.book_append_sheet(wb, wsTwoCol, 'Два столбца');

  // Sheet 2: Keywords from descriptions
  const kwRows: Array<Array<string | number>> = [
    ['Слово / фраза', 'Группа', 'Обязательно (вак.)', 'Будет плюсом (вак.)', 'Всего вакансий', 'Доля (%)', 'В резюме', 'Склеенные синонимы'],
    ...analytics.textKeywords.map((kw) => [
      sanitizeSpreadsheetCell(kw.term),
      KEYWORD_GROUP_LABELS[kw.group],
      kw.requiredCount,
      kw.plusCount,
      kw.vacancyCount,
      kw.vacancyShare,
      kw.inResume ? 'Да' : 'Нет',
      sanitizeSpreadsheetCell(kw.aliasesMatched.join(', ')),
    ]),
  ];
  const wsKw = XLSX.utils.aoa_to_sheet(kwRows);
  wsKw['!cols'] = [{ wch: 36 }, { wch: 20 }, { wch: 18 }, { wch: 18 }, { wch: 15 }, { wch: 11 }, { wch: 12 }, { wch: 28 }];
  XLSX.utils.book_append_sheet(wb, wsKw, 'Слова из описаний');

  // Sheet 3: hh.ru Key Skill Tags
  const tagRows: Array<Array<string | number>> = [
    ['Тег hh.ru', 'Вакансий', 'Доля (%)', 'В резюме', 'Склеенные синонимы'],
    ...analytics.hhTags.map((t) => [
      sanitizeSpreadsheetCell(t.tag),
      t.vacancyCount,
      t.vacancyShare,
      t.inResume ? 'Да' : 'Нет',
      sanitizeSpreadsheetCell(t.aliasesMatched.join(', ')),
    ]),
  ];
  const wsTags = XLSX.utils.aoa_to_sheet(tagRows);
  wsTags['!cols'] = [{ wch: 30 }, { wch: 12 }, { wch: 12 }, { wch: 12 }, { wch: 28 }];
  XLSX.utils.book_append_sheet(wb, wsTags, 'Теги hh.ru');

  // Sheet 4: Job Titles
  const titleRows: Array<Array<string | number>> = [
    ['Название должности', 'Вакансий', 'Доля (%)'],
    ...analytics.titleStats.exactTitles.map((t) => [
      sanitizeSpreadsheetCell(t.title),
      t.count,
      t.share,
    ]),
  ];
  const wsTitles = XLSX.utils.aoa_to_sheet(titleRows);
  wsTitles['!cols'] = [{ wch: 44 }, { wch: 12 }, { wch: 12 }];
  XLSX.utils.book_append_sheet(wb, wsTitles, 'Названия должностей');

  // Sheet 5: Collected Vacancies
  const vacRows: Array<Array<string | number>> = [
    ['ID', 'Название', 'Компания', 'Регион', 'Опыт', 'Источник', 'Статус ИИ-разбора', 'Ошибка разбора', 'Теги hh.ru', 'Ссылка'],
    ...vacancies.map((v) => [
      sanitizeSpreadsheetCell(v.hhId ?? v.id),
      sanitizeSpreadsheetCell(v.title),
      sanitizeSpreadsheetCell(v.company),
      sanitizeSpreadsheetCell(v.area),
      sanitizeSpreadsheetCell(v.experience),
      v.source,
      v.analysisStatus === 'done' ? 'Готово' : v.analysisStatus === 'failed' ? 'Ошибка' : 'Ожидает',
      sanitizeSpreadsheetCell(v.analysisError ?? ''),
      sanitizeSpreadsheetCell(v.keySkills.join('; ')),
      sanitizeSpreadsheetCell(v.url ?? ''),
    ]),
  ];
  const wsVac = XLSX.utils.aoa_to_sheet(vacRows);
  wsVac['!cols'] = [
    { wch: 14 }, { wch: 38 }, { wch: 24 }, { wch: 18 }, { wch: 18 },
    { wch: 14 }, { wch: 18 }, { wch: 30 }, { wch: 36 }, { wch: 32 },
  ];
  XLSX.utils.book_append_sheet(wb, wsVac, 'Вакансии');

  // Sheet 6: Completeness report & dictionaries
  const reportRows: Array<Array<string | number>> = [
    ['Показатель', 'Значение'],
    ['Дата выгрузки', new Date().toLocaleString('ru-RU')],
    ['Всего собрано вакансий', analytics.totalVacancies],
    ['Проанализировано ИИ', analytics.analyzedVacancies],
    ['Ожидают разбора', analytics.pendingVacancies],
    ['С ошибкой разбора', analytics.failedVacancies],
    ['Полнота данных', analytics.isIncomplete ? 'НЕПОЛНЫЕ ДАННЫЕ (не все вакансии разобраны)' : 'Все собранные вакансии разобраны'],
    ['Последний сбор', lastCollectionNotice ? `${lastCollectionNotice.message} (${lastCollectionNotice.completedCount}/${lastCollectionNotice.expectedCount})` : 'Нет данных'],
    ['Последний ИИ-разбор', lastAnalysisNotice ? `${lastAnalysisNotice.message} (${lastAnalysisNotice.completedCount}/${lastAnalysisNotice.expectedCount})` : 'Нет данных'],
    ['Активные стоп-слова', sanitizeSpreadsheetCell(stopWords.join('; '))],
    ['Группы синонимов', sanitizeSpreadsheetCell(synonymGroups.map((g) => `${g.canonical} = ${g.aliases.join(', ')}`).join(' | '))],
  ];
  const wsReport = XLSX.utils.aoa_to_sheet(reportRows);
  wsReport['!cols'] = [{ wch: 28 }, { wch: 76 }];
  XLSX.utils.book_append_sheet(wb, wsReport, 'Отчёт и полнота');

  const out = XLSX.write(wb, { type: 'array', bookType: 'xlsx' });
  return new Uint8Array(out);
}
