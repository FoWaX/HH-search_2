import * as XLSX from 'xlsx';
import { KEYWORD_GROUP_LABELS } from './constants';
import type { AnalyticsSummary, KeywordOrigin, ResumeMatchStatus, RunNotice, SynonymGroup, Vacancy } from './types';

export function formatResumeStatusRu(status: ResumeMatchStatus): string {
  if (status === 'present') return 'Есть';
  if (status === 'similar') return 'Похоже, проверь';
  return 'Нет';
}

export function formatKeywordOriginRu(origin?: KeywordOrigin): string {
  if (origin === 'ats') return 'по списку';
  if (origin === 'both') return 'оба';
  return 'ИИ';
}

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
    'Находка',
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
      kw ? formatResumeStatusRu(kw.resumeStatus) : '',
      tag ? tag.tag : '',
      tag ? tag.vacancyCount : '',
      tag ? tag.vacancyShare.toString().replace('.', ',') : '',
      tag ? formatResumeStatusRu(tag.resumeStatus) : '',
      kw ? formatKeywordOriginRu(kw.origin) : '',
    ]);
  }

  return buildRussianCsv(rows);
}

export function buildMissingResumeCsv(analytics: AnalyticsSummary): string {
  const header = ['Источник', 'Навык / требование', 'Группа', 'Статус в резюме', 'Обязательно (вак.)', 'Будет плюсом (вак.)', 'Всего вакансий', 'Доля (%)'];
  const rows: Array<Array<string | number>> = [header];

  for (const kw of analytics.textKeywords) {
    if (kw.group === 'conditions') continue;
    if (kw.resumeStatus === 'present') continue;
    rows.push([
      formatKeywordOriginRu(kw.origin),
      kw.term,
      KEYWORD_GROUP_LABELS[kw.group],
      formatResumeStatusRu(kw.resumeStatus),
      kw.requiredCount,
      kw.plusCount,
      kw.vacancyCount,
      kw.vacancyShare.toString().replace('.', ','),
    ]);
  }

  for (const tag of analytics.hhTags) {
    if (tag.resumeStatus === 'present') continue;
    rows.push([
      'Тег hh.ru',
      tag.tag,
      'Ключевой навык hh.ru',
      formatResumeStatusRu(tag.resumeStatus),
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

  // Sheet 1: Two-column comparative view (keep A..K positions stable; append Находка at L)
  const twoColData: Array<Array<string | number>> = [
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
      'Находка',
    ],
  ];
  const maxRows = Math.max(analytics.textKeywords.length, analytics.hhTags.length);
  for (let i = 0; i < maxRows; i += 1) {
    const kw = analytics.textKeywords[i];
    const tag = analytics.hhTags[i];
    twoColData.push([
      kw ? sanitizeSpreadsheetCell(kw.term) : '',
      kw ? KEYWORD_GROUP_LABELS[kw.group] : '',
      kw ? kw.requiredCount : '',
      kw ? kw.plusCount : '',
      kw ? kw.vacancyCount : '',
      kw ? kw.vacancyShare : '',
      kw ? formatResumeStatusRu(kw.resumeStatus) : '',
      tag ? sanitizeSpreadsheetCell(tag.tag) : '',
      tag ? tag.vacancyCount : '',
      tag ? tag.vacancyShare : '',
      tag ? formatResumeStatusRu(tag.resumeStatus) : '',
      kw ? formatKeywordOriginRu(kw.origin) : '',
    ]);
  }
  const wsTwoCol = XLSX.utils.aoa_to_sheet(twoColData);
  wsTwoCol['!cols'] = [
    { wch: 34 }, { wch: 20 }, { wch: 13 }, { wch: 14 }, { wch: 16 }, { wch: 11 }, { wch: 18 },
    { wch: 28 }, { wch: 15 }, { wch: 15 }, { wch: 18 }, { wch: 13 },
  ];
  XLSX.utils.book_append_sheet(wb, wsTwoCol, 'Два столбца');

  // Sheet 2: Keywords from descriptions
  const kwRows: Array<Array<string | number>> = [
    ['Слово / фраза', 'Группа', 'Обязательно (вак.)', 'Будет плюсом (вак.)', 'Всего вакансий', 'Доля (%)', 'В резюме', 'Фраза из резюме', 'Склеенные синонимы', 'Находка'],
    ...analytics.textKeywords.map((kw) => [
      sanitizeSpreadsheetCell(kw.term),
      KEYWORD_GROUP_LABELS[kw.group],
      kw.requiredCount,
      kw.plusCount,
      kw.vacancyCount,
      kw.vacancyShare,
      formatResumeStatusRu(kw.resumeStatus),
      sanitizeSpreadsheetCell(kw.resumeSnippet ?? ''),
      sanitizeSpreadsheetCell(kw.aliasesMatched.join(', ')),
      formatKeywordOriginRu(kw.origin),
    ]),
  ];
  const wsKw = XLSX.utils.aoa_to_sheet(kwRows);
  wsKw['!cols'] = [{ wch: 36 }, { wch: 20 }, { wch: 18 }, { wch: 18 }, { wch: 15 }, { wch: 11 }, { wch: 18 }, { wch: 40 }, { wch: 28 }, { wch: 13 }];
  XLSX.utils.book_append_sheet(wb, wsKw, 'Слова из описаний');

  // Sheet 3: hh.ru Key Skill Tags
  const tagRows: Array<Array<string | number>> = [
    ['Тег hh.ru', 'Вакансий', 'Доля (%)', 'В резюме', 'Фраза из резюме', 'Склеенные синонимы'],
    ...analytics.hhTags.map((t) => [
      sanitizeSpreadsheetCell(t.tag),
      t.vacancyCount,
      t.vacancyShare,
      formatResumeStatusRu(t.resumeStatus),
      sanitizeSpreadsheetCell(t.resumeSnippet ?? ''),
      sanitizeSpreadsheetCell(t.aliasesMatched.join(', ')),
    ]),
  ];
  const wsTags = XLSX.utils.aoa_to_sheet(tagRows);
  wsTags['!cols'] = [{ wch: 30 }, { wch: 12 }, { wch: 12 }, { wch: 18 }, { wch: 40 }, { wch: 28 }];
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

  // Sheet 5: Collected Vacancies (keep columns 0..9 stable; append Поисковый запрос at 10 and Опыт запроса at 11)
  const hasQueryGroups = vacancies.some((v) => Boolean(v.searchQueryLabel || v.searchQuery));
  const vacRows: Array<Array<string | number>> = [
    [
      'ID',
      'Название',
      'Компания',
      'Регион',
      'Опыт',
      'Источник',
      'Статус ИИ-разбора',
      'Ошибка разбора',
      'Теги hh.ru',
      'Ссылка',
      'Поисковый запрос',
      'Опыт запроса',
    ],
  ];

  const pushVacancyRow = (v: Vacancy) => {
    vacRows.push([
      sanitizeSpreadsheetCell(v.hhId ?? v.id),
      sanitizeSpreadsheetCell(v.title),
      sanitizeSpreadsheetCell(v.company),
      sanitizeSpreadsheetCell(v.area),
      sanitizeSpreadsheetCell(v.experience),
      v.source,
      v.analysisStatus === 'done' ? 'Готово' : v.analysisStatus === 'failed' ? 'Ошибка' : 'Ожидает',
      sanitizeSpreadsheetCell(v.analysisError ?? ''),
      sanitizeSpreadsheetCell(
        v.keySkills.length > 0
          ? v.keySkills.join('; ')
          : v.keySkillsStatus === 'parse_unconfirmed'
            ? 'не прочитались'
            : v.source === 'manual'
              ? ''
              : 'тегов нет на hh',
      ),
      sanitizeSpreadsheetCell(v.url ?? ''),
      sanitizeSpreadsheetCell(v.searchQueryLabel ?? v.searchQuery ?? ''),
      sanitizeSpreadsheetCell(v.searchExperience ?? ''),
    ]);
  };

  const queryGroupSummaryParts: string[] = [];
  if (hasQueryGroups) {
    const groupMap = new Map<
      string,
      { order: number; label: string; items: Vacancy[] }
    >();
    for (const v of vacancies) {
      const label = (v.searchQueryLabel || v.searchQuery || '').trim();
      const key = label ? `q:${v.searchQueryIndex ?? 999}:${label}` : '__manual__';
      const existing = groupMap.get(key);
      if (existing) {
        existing.items.push(v);
      } else {
        groupMap.set(key, {
          order: label ? (v.searchQueryIndex ?? 999) : 10000,
          label: label || 'Без поискового запроса / вручную',
          items: [v],
        });
      }
    }
    const orderedGroups = Array.from(groupMap.values()).sort((a, b) => a.order - b.order);
    for (const grp of orderedGroups) {
      const headerLabel =
        grp.order < 10000
          ? `── Запрос ${grp.order}: ${grp.label} (${grp.items.length} вак.) ──`
          : `── ${grp.label} (${grp.items.length} вак.) ──`;
      vacRows.push([sanitizeSpreadsheetCell(headerLabel), '', '', '', '', '', '', '', '', '', '', '']);
      queryGroupSummaryParts.push(`${grp.order < 10000 ? `${grp.order}. ` : ''}${grp.label}: ${grp.items.length}`);
      for (const v of grp.items) {
        pushVacancyRow(v);
      }
    }
  } else {
    for (const v of vacancies) {
      pushVacancyRow(v);
    }
  }

  const wsVac = XLSX.utils.aoa_to_sheet(vacRows);
  wsVac['!cols'] = [
    { wch: 14 }, { wch: 38 }, { wch: 24 }, { wch: 18 }, { wch: 18 },
    { wch: 14 }, { wch: 18 }, { wch: 30 }, { wch: 36 }, { wch: 32 },
    { wch: 34 }, { wch: 22 },
  ];
  XLSX.utils.book_append_sheet(wb, wsVac, 'Вакансии');

  // Sheet 6: Completeness report, 3-status resume coverage (excluding work conditions), & dictionaries
  const skillKeywords = analytics.textKeywords.filter((k) => k.group !== 'conditions');
  const kwTotal = skillKeywords.length;
  const kwPresent = skillKeywords.filter((k) => k.resumeStatus === 'present').length;
  const kwSimilar = skillKeywords.filter((k) => k.resumeStatus === 'similar').length;
  const kwAbsent = skillKeywords.filter((k) => k.resumeStatus === 'absent').length;
  const conditionsTotal = analytics.textKeywords.length - skillKeywords.length;
  const tagTotal = analytics.hhTags.length;
  const tagPresent = analytics.hhTags.filter((t) => t.resumeStatus === 'present').length;
  const tagSimilar = analytics.hhTags.filter((t) => t.resumeStatus === 'similar').length;
  const tagAbsent = analytics.hhTags.filter((t) => t.resumeStatus === 'absent').length;
  const pct = (n: number, d: number) => (d > 0 ? Math.round((n / d) * 1000) / 10 : 0);

  const reportRows: Array<Array<string | number>> = [
    ['Показатель', 'Значение'],
    ['Дата выгрузки', new Date().toLocaleString('ru-RU')],
    ['Всего собрано вакансий', analytics.totalVacancies],
    ['Проанализировано ИИ', analytics.analyzedVacancies],
    ['Покрытие ИИ-разбором', `разобрано ${analytics.analyzedVacancies} из ${analytics.totalVacancies}`],
    ['Ожидают разбора', analytics.pendingVacancies],
    ['С ошибкой разбора', analytics.failedVacancies],
    ['Отброшено выдуманных ИИ слов (проверка по тексту)', analytics.totalDroppedHallucinated ?? 0],
    ['Выделено условий работы (не входят в навыки)', conditionsTotal],
    ['Полнота данных', analytics.isIncomplete ? 'НЕПОЛНЫЕ ДАННЫЕ (не все вакансии разобраны)' : 'Все собранные вакансии разобраны'],
    ...(queryGroupSummaryParts.length > 0
      ? [['Распределение по запросам', sanitizeSpreadsheetCell(queryGroupSummaryParts.join(' | '))]]
      : []),
    ['Резюме — слова из описаний: Есть (шт.)', kwPresent],
    ['Резюме — слова из описаний: Есть (%)', pct(kwPresent, kwTotal)],
    ['Резюме — слова из описаний: Похоже, проверь (шт.)', kwSimilar],
    ['Резюме — слова из описаний: Похоже, проверь (%)', pct(kwSimilar, kwTotal)],
    ['Резюме — слова из описаний: Нет (шт.)', kwAbsent],
    ['Резюме — теги hh.ru: Есть (шт.)', tagPresent],
    ['Резюме — теги hh.ru: Есть (%)', pct(tagPresent, tagTotal)],
    ['Резюме — теги hh.ru: Похоже, проверь (шт.)', tagSimilar],
    ['Резюме — теги hh.ru: Похоже, проверь (%)', pct(tagSimilar, tagTotal)],
    ['Резюме — теги hh.ru: Нет (шт.)', tagAbsent],
    ['Последний сбор', lastCollectionNotice ? `${lastCollectionNotice.message} (${lastCollectionNotice.completedCount}/${lastCollectionNotice.expectedCount})` : 'Нет данных'],
    ['Последний ИИ-разбор', lastAnalysisNotice ? `${lastAnalysisNotice.message} (${lastAnalysisNotice.completedCount}/${lastAnalysisNotice.expectedCount})` : 'Нет данных'],
    ['Активные стоп-слова', sanitizeSpreadsheetCell(stopWords.join('; '))],
    ['Группы синонимов', sanitizeSpreadsheetCell(synonymGroups.map((g) => `${g.canonical} = ${g.aliases.join(', ')}`).join(' | '))],
  ];
  const wsReport = XLSX.utils.aoa_to_sheet(reportRows);
  wsReport['!cols'] = [{ wch: 52 }, { wch: 76 }];
  XLSX.utils.book_append_sheet(wb, wsReport, 'Отчёт и полнота');

  const out = XLSX.write(wb, { type: 'array', bookType: 'xlsx' });
  return new Uint8Array(out);
}
