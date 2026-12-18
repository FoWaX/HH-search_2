import { useMemo, useState } from 'react';
import { EyeOff, GitMerge, Search, X } from 'lucide-react';
import {
  KEYWORD_GROUP_LABELS,
  SKILL_KEYWORD_GROUP_ORDER,
} from '../shared/constants';
import { formatKeywordOriginRu } from '../shared/exportUtils';
import { normalizeText } from '../shared/matcher';
import type {
  AnalyticsSummary,
  KeywordGroup,
  SynonymGroup,
  Vacancy,
} from '../shared/types';

interface TwoColumnTableViewProps {
  analytics: AnalyticsSummary;
  vacancies: Vacancy[];
  stopWords: string[];
  synonymGroups: SynonymGroup[];
  onAddStopWord: (term: string) => Promise<void>;
  onMergeSynonym: (aliasTerm: string, canonicalTerm: string) => Promise<void>;
}

export function TwoColumnTableView({
  analytics,
  vacancies,
  stopWords,
  synonymGroups,
  onAddStopWord,
  onMergeSynonym,
}: TwoColumnTableViewProps) {
  const [searchTerm, setSearchTerm] = useState('');
  const [sectionMode, setSectionMode] = useState<'skills' | 'conditions'>('skills');
  const [groupFilter, setGroupFilter] = useState<'all' | KeywordGroup>('all');
  const [levelFilter, setLevelFilter] = useState<'all' | 'required' | 'plus'>('all');
  const [resumeFilter, setResumeFilter] = useState<'all' | 'matched' | 'similar' | 'missing'>('all');
  const [onlyFrequent, setOnlyFrequent] = useState(true);
  const [minFreq, setMinFreq] = useState(3);

  // Quick merge modal state
  const [mergingTerm, setMergingTerm] = useState<string | null>(null);
  const [mergeTarget, setMergeTarget] = useState('');

  // Context inspector
  const [selectedVacancyIds, setSelectedVacancyIds] = useState<{ label: string; ids: string[] } | null>(null);

  const vacancyById = useMemo(() => {
    const map = new Map<string, Vacancy>();
    for (const v of vacancies) map.set(v.id, v);
    return map;
  }, [vacancies]);

  const effectiveMinFreq = onlyFrequent ? Math.max(3, minFreq) : minFreq;

  const { skillKeywordsTotal, conditionKeywordsTotal, hiddenRareCount } = useMemo(() => {
    let skills = 0;
    let conditions = 0;
    let rare = 0;
    for (const kw of analytics.textKeywords) {
      if (kw.group === 'conditions') {
        conditions += 1;
        if (sectionMode === 'conditions' && kw.vacancyCount < 3) rare += 1;
      } else {
        skills += 1;
        if (sectionMode === 'skills' && kw.vacancyCount < 3) rare += 1;
      }
    }
    return { skillKeywordsTotal: skills, conditionKeywordsTotal: conditions, hiddenRareCount: rare };
  }, [analytics.textKeywords, sectionMode]);

  const filteredTextKeywords = useMemo(() => {
    const normSearch = normalizeText(searchTerm);
    return analytics.textKeywords.filter((item) => {
      if (sectionMode === 'conditions') {
        if (item.group !== 'conditions') return false;
      } else {
        if (item.group === 'conditions') return false;
        if (groupFilter !== 'all' && item.group !== groupFilter) return false;
      }
      if (item.vacancyCount < effectiveMinFreq) return false;
      if (levelFilter === 'required' && item.requiredCount === 0) return false;
      if (levelFilter === 'plus' && item.plusCount === 0) return false;
      if (resumeFilter === 'matched' && item.resumeStatus !== 'present') return false;
      if (resumeFilter === 'similar' && item.resumeStatus !== 'similar') return false;
      if (resumeFilter === 'missing' && item.resumeStatus !== 'absent') return false;
      if (normSearch) {
        const hay = `${item.term} ${item.aliasesMatched.join(' ')}`;
        if (!normalizeText(hay).includes(normSearch)) return false;
      }
      return true;
    });
  }, [analytics.textKeywords, sectionMode, searchTerm, groupFilter, levelFilter, resumeFilter, effectiveMinFreq]);

  const filteredHhTags = useMemo(() => {
    const normSearch = normalizeText(searchTerm);
    return analytics.hhTags.filter((item) => {
      if (item.vacancyCount < effectiveMinFreq) return false;
      if (resumeFilter === 'matched' && item.resumeStatus !== 'present') return false;
      if (resumeFilter === 'similar' && item.resumeStatus !== 'similar') return false;
      if (resumeFilter === 'missing' && item.resumeStatus !== 'absent') return false;
      if (normSearch) {
        const hay = `${item.tag} ${item.aliasesMatched.join(' ')}`;
        if (!normalizeText(hay).includes(normSearch)) return false;
      }
      return true;
    });
  }, [analytics.hhTags, searchTerm, resumeFilter, effectiveMinFreq]);

  const allCanonicalSuggestions = useMemo(() => {
    const set = new Set<string>();
    for (const g of synonymGroups) set.add(g.canonical);
    for (const kw of analytics.textKeywords) set.add(kw.term);
    for (const tag of analytics.hhTags) set.add(tag.tag);
    return Array.from(set).sort((a, b) => a.localeCompare(b, 'ru'));
  }, [synonymGroups, analytics.textKeywords, analytics.hhTags]);

  async function confirmMerge() {
    if (!mergingTerm || !mergeTarget.trim()) return;
    await onMergeSynonym(mergingTerm, mergeTarget.trim());
    setMergingTerm(null);
    setMergeTarget('');
  }

  function handleShowAllFrequencies() {
    setOnlyFrequent(false);
    setMinFreq(1);
  }

  function handleToggleOnlyFrequent() {
    if (onlyFrequent) {
      setOnlyFrequent(false);
      setMinFreq(1);
    } else {
      setOnlyFrequent(true);
      if (minFreq < 3) setMinFreq(3);
    }
  }

  return (
    <div className="space-y-6">
      {/* Filter Toolbar */}
      <section className="rounded-lg border border-slate-200 bg-white p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-3 flex-1 min-w-[240px]">
            <div className="relative flex-1 min-w-[200px] max-w-sm">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
              <input
                type="search"
                aria-label="Поиск по словам и тегам"
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                placeholder="Фильтр по слову, фразе или тегу…"
                className="w-full rounded-md border border-slate-300 bg-white py-1.5 pl-9 pr-3 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/20"
              />
            </div>

            <div className="flex items-center gap-1 rounded-md bg-slate-100 p-1" role="group" aria-label="Фильтр по наличию в резюме">
              {([
                ['all', 'Все'],
                ['missing', 'Нет'],
                ['similar', 'Похоже'],
                ['matched', 'Есть'],
              ] as const).map(([val, label]) => (
                <button
                  key={val}
                  type="button"
                  onClick={() => setResumeFilter(val)}
                  className={`rounded px-2.5 py-1 text-xs font-medium whitespace-nowrap cursor-pointer ${
                    resumeFilter === val ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2.5 text-xs text-slate-600">
            <label className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs font-medium text-slate-800 cursor-pointer">
              <input
                type="checkbox"
                checked={onlyFrequent}
                onChange={handleToggleOnlyFrequent}
                className="h-3.5 w-3.5 rounded border-slate-300 text-blue-700 focus:ring-blue-600"
              />
              <span>Только частые (≥ 3 вак.)</span>
            </label>

            {onlyFrequent ? (
              <button
                type="button"
                onClick={handleShowAllFrequencies}
                className="rounded-md border border-blue-200 bg-blue-50/70 px-2.5 py-1.5 text-xs font-medium text-blue-800 hover:bg-blue-100/70 whitespace-nowrap cursor-pointer"
              >
                Показать все{hiddenRareCount > 0 ? ` (+${hiddenRareCount})` : ''}
              </button>
            ) : (
              <label className="inline-flex items-center gap-1.5">
                <span>Частота от:</span>
                <select
                  aria-label="Минимальная частота"
                  value={minFreq}
                  onChange={(e) => {
                    const val = Number(e.target.value);
                    setMinFreq(val);
                    if (val >= 3) setOnlyFrequent(true);
                  }}
                  className="rounded border border-slate-300 bg-white px-2 py-1.5 font-mono text-xs tabular-nums text-slate-900"
                >
                  <option value={1}>1 вак.</option>
                  <option value={2}>2 вак.</option>
                  <option value={3}>3 вак.</option>
                  <option value={5}>5 вак.</option>
                </select>
              </label>
            )}

            <span aria-hidden="true" className="text-slate-300">|</span>
            <span className="tabular-nums">Стоп-слов: {stopWords.length}</span>
            <span aria-hidden="true" className="text-slate-300">·</span>
            <span className="tabular-nums">Синонимов: {synonymGroups.length}</span>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 pt-2.5 border-t border-slate-100">
          <div className="flex flex-wrap items-center gap-2">
            {/* Separate view toggle: Skills/Tasks vs Work Conditions */}
            <div className="inline-flex items-center gap-1 rounded-md bg-slate-200/70 p-1" role="tablist" aria-label="Раздел требований">
              <button
                type="button"
                role="tab"
                aria-selected={sectionMode === 'skills'}
                onClick={() => setSectionMode('skills')}
                className={`rounded px-2.5 py-1 text-xs font-medium whitespace-nowrap cursor-pointer ${
                  sectionMode === 'skills' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Навыки и задачи ({skillKeywordsTotal})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={sectionMode === 'conditions'}
                onClick={() => setSectionMode('conditions')}
                className={`rounded px-2.5 py-1 text-xs font-medium whitespace-nowrap cursor-pointer ${
                  sectionMode === 'conditions' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Условия работы ({conditionKeywordsTotal})
              </button>
            </div>

            {sectionMode === 'skills' && (
              <div className="flex flex-wrap items-center gap-1 rounded-md bg-slate-100 p-1" role="group" aria-label="Фильтр по группе">
                <button
                  type="button"
                  onClick={() => setGroupFilter('all')}
                  className={`rounded px-2.5 py-1 text-xs font-medium whitespace-nowrap cursor-pointer ${
                    groupFilter === 'all' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  Все группы
                </button>
                {SKILL_KEYWORD_GROUP_ORDER.map((g) => (
                  <button
                    key={g}
                    type="button"
                    onClick={() => setGroupFilter(g)}
                    className={`rounded px-2.5 py-1 text-xs font-medium whitespace-nowrap cursor-pointer ${
                      groupFilter === g ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    {KEYWORD_GROUP_LABELS[g]}
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* Requirement level */}
          <div className="flex items-center gap-1 rounded-md bg-slate-100 p-1" role="group" aria-label="Фильтр по важности">
            {([
              ['all', 'Любая важность'],
              ['required', 'Обязательно'],
              ['plus', 'Будет плюсом'],
            ] as const).map(([val, label]) => (
              <button
                key={val}
                type="button"
                onClick={() => setLevelFilter(val)}
                className={`rounded px-2.5 py-1 text-xs font-medium whitespace-nowrap cursor-pointer ${
                  levelFilter === val ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      </section>

      {/* Inline Quick Synonym Merge Box */}
      {mergingTerm && (
        <section className="rounded-lg border border-blue-200 bg-blue-50/70 p-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="text-xs text-slate-800">
              <span className="font-semibold text-slate-900">Склейка синонима:</span> объединить «
              <span className="font-medium">{mergingTerm}</span>» в основной термин:
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <input
                type="text"
                list="canonical-suggestions"
                value={mergeTarget}
                onChange={(e) => setMergeTarget(e.target.value)}
                placeholder="Например: PostgreSQL"
                className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs text-slate-900 focus:border-blue-600 focus:outline-none"
              />
              <datalist id="canonical-suggestions">
                {allCanonicalSuggestions
                  .filter((s) => normalizeText(s) !== normalizeText(mergingTerm))
                  .map((s) => (
                    <option key={s} value={s} />
                  ))}
              </datalist>
              <button
                type="button"
                onClick={confirmMerge}
                disabled={!mergeTarget.trim() || normalizeText(mergeTarget) === normalizeText(mergingTerm)}
                className="rounded-md bg-blue-700 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-800 disabled:opacity-40 cursor-pointer"
              >
                Склеить
              </button>
              <button
                type="button"
                onClick={() => {
                  setMergingTerm(null);
                  setMergeTarget('');
                }}
                className="rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
              >
                Отмена
              </button>
            </div>
          </div>
        </section>
      )}

      {/* Two-Column Table: Words from Text vs hh.ru Tags */}
      <div className="grid grid-cols-1 gap-6 xl:grid-cols-12 items-start">
        {/* Column 1: Words from descriptions */}
        <section className="xl:col-span-7 rounded-lg border border-slate-200 bg-white overflow-hidden">
          <div className="flex items-center justify-between border-b border-slate-200 px-5 py-3.5">
            <div>
              <h2 className="text-sm font-semibold text-slate-900">
                {sectionMode === 'conditions'
                  ? 'Столбец 1 · Условия работы из описаний (отделены от навыков)'
                  : 'Столбец 1 · Слова и фразы из описаний (ИИ и список)'}
              </h2>
              <p className="mt-0.5 text-xs text-slate-500 tabular-nums">
                Показано {filteredTextKeywords.length} из {sectionMode === 'conditions' ? conditionKeywordsTotal : skillKeywordsTotal} · база: {analytics.analyzedVacancies} разобр. вак.
              </p>
            </div>
          </div>

          {filteredTextKeywords.length === 0 ? (
            <div className="px-5 py-10 text-center text-xs text-slate-500 space-y-3">
              <p>
                {analytics.analyzedVacancies === 0
                  ? 'Сначала запустите ИИ-разбор вакансий или загрузите демо-выборку в разделе «Сбор вакансий».'
                  : onlyFrequent && (sectionMode === 'conditions' ? conditionKeywordsTotal : skillKeywordsTotal) > 0
                    ? `В режиме «Только частые» скрыты слова с частотой меньше 3 вакансий.`
                    : 'Нет слов, подходящих под выбранные фильтры.'}
              </p>
              {analytics.analyzedVacancies > 0 && onlyFrequent && (
                <button
                  type="button"
                  onClick={handleShowAllFrequencies}
                  className="inline-flex items-center rounded-md border border-blue-300 bg-blue-50 px-3 py-1.5 text-xs font-medium text-blue-800 hover:bg-blue-100 cursor-pointer"
                >
                  Показать все
                </button>
              )}
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50/80 text-slate-500">
                    <th className="py-2.5 pl-4 pr-2 font-medium">Слово / фраза</th>
                    <th className="px-2 py-2.5 font-medium">Группа</th>
                    <th className="px-2 py-2.5 font-medium whitespace-nowrap">Находка</th>
                    <th className="px-2 py-2.5 text-right font-medium">Обяз. / Плюс</th>
                    <th className="px-2 py-2.5 text-right font-medium">Частота</th>
                    <th className="px-2 py-2.5 font-medium">Резюме</th>
                    <th className="py-2.5 pl-2 pr-4 text-right font-medium">Правка</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {filteredTextKeywords.map((kw) => (
                    <tr key={kw.key} className="hover:bg-slate-50/70 transition-colors">
                      <td className="py-2.5 pl-4 pr-2">
                        <button
                          type="button"
                          onClick={() =>
                            setSelectedVacancyIds({ label: kw.term, ids: kw.vacancyIds })
                          }
                          className="text-left font-medium text-slate-900 hover:text-blue-700 hover:underline cursor-pointer"
                        >
                          {kw.term}
                        </button>
                        {kw.aliasesMatched.length > 0 && (
                          <div className="mt-0.5 text-[11px] text-slate-400">
                            синонимы: {kw.aliasesMatched.join(', ')}
                          </div>
                        )}
                      </td>
                      <td className="px-2 py-2.5 text-slate-600 whitespace-nowrap">
                        {KEYWORD_GROUP_LABELS[kw.group]}
                      </td>
                      <td className="px-2 py-2.5 text-slate-500 whitespace-nowrap">
                        {formatKeywordOriginRu(kw.origin)}
                      </td>
                      <td className="px-2 py-2.5 text-right font-mono tabular-nums whitespace-nowrap">
                        <span className="text-slate-900">{kw.requiredCount}</span>
                        <span className="text-slate-400"> / </span>
                        <span className="text-amber-700">{kw.plusCount}</span>
                      </td>
                      <td className="px-2 py-2.5 text-right font-mono tabular-nums whitespace-nowrap">
                        <span className="font-medium text-slate-900">{kw.vacancyCount}</span>
                        <span className="ml-1.5 text-slate-500">{kw.vacancyShare}%</span>
                      </td>
                      <td className="px-2 py-2.5 whitespace-nowrap">
                        {kw.resumeStatus === 'present' ? (
                          <span className="font-medium text-emerald-700">Есть</span>
                        ) : kw.resumeStatus === 'similar' ? (
                          <span className="font-medium text-amber-700" title={kw.resumeSnippet}>
                            Похоже, проверь
                          </span>
                        ) : (
                          <span className="font-medium text-red-700">Нет</span>
                        )}
                      </td>
                      <td className="py-2.5 pl-2 pr-4 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-1">
                          <button
                            type="button"
                            title="Склеить с синонимом"
                            aria-label={`Склеить термин «${kw.term}» с синонимом`}
                            onClick={() => {
                              setMergingTerm(kw.term);
                              setMergeTarget('');
                            }}
                            className="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-blue-700 cursor-pointer"
                          >
                            <GitMerge className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            title="Добавить в стоп-слова"
                            aria-label={`Скрыть «${kw.term}» в стоп-слова`}
                            onClick={() => onAddStopWord(kw.term)}
                            className="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-red-700 cursor-pointer"
                          >
                            <EyeOff className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        {/* Column 2: hh.ru Key Skill Tags */}
        <section className="xl:col-span-5 rounded-lg border border-slate-200 bg-white overflow-hidden">
          <div className="flex items-center justify-between border-b border-slate-200 px-5 py-3.5">
            <div>
              <h2 className="text-sm font-semibold text-slate-900">
                Столбец 2 · Теги ключевых навыков hh.ru
              </h2>
              <p className="mt-0.5 text-xs text-slate-500 tabular-nums">
                Показано {filteredHhTags.length} из {analytics.hhTags.length} · с тегами на hh:{' '}
                {analytics.vacanciesWithTags} из {analytics.totalVacancies} вак.
              </p>
            </div>
          </div>

          {filteredHhTags.length === 0 ? (
            <div className="px-5 py-10 text-center text-xs text-slate-500 space-y-3">
              <p>
                {analytics.totalVacancies === 0
                  ? 'После сбора или добавления вакансий здесь появятся все теги ключевых навыков hh.ru.'
                  : onlyFrequent && analytics.hhTags.length > 0
                    ? 'В режиме «Только частые» скрыты теги с частотой меньше 3 вакансий.'
                    : 'Нет тегов hh.ru, подходящих под текущие фильтры.'}
              </p>
              {analytics.hhTags.length > 0 && onlyFrequent && (
                <button
                  type="button"
                  onClick={handleShowAllFrequencies}
                  className="inline-flex items-center rounded-md border border-blue-300 bg-blue-50 px-3 py-1.5 text-xs font-medium text-blue-800 hover:bg-blue-100 cursor-pointer"
                >
                  Показать все
                </button>
              )}
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50/80 text-slate-500">
                    <th className="py-2.5 pl-4 pr-2 font-medium">Тег hh.ru</th>
                    <th className="px-2 py-2.5 text-right font-medium">Частота</th>
                    <th className="px-2 py-2.5 font-medium">Резюме</th>
                    <th className="py-2.5 pl-2 pr-4 text-right font-medium">Правка</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {filteredHhTags.map((tag) => (
                    <tr key={tag.key} className="hover:bg-slate-50/70 transition-colors">
                      <td className="py-2.5 pl-4 pr-2">
                        <button
                          type="button"
                          onClick={() =>
                            setSelectedVacancyIds({ label: tag.tag, ids: tag.vacancyIds })
                          }
                          className="text-left font-medium text-slate-900 hover:text-blue-700 hover:underline cursor-pointer"
                        >
                          {tag.tag}
                        </button>
                        {tag.aliasesMatched.length > 0 && (
                          <div className="mt-0.5 text-[11px] text-slate-400">
                            синонимы: {tag.aliasesMatched.join(', ')}
                          </div>
                        )}
                      </td>
                      <td className="px-2 py-2.5 text-right font-mono tabular-nums whitespace-nowrap">
                        <span className="font-medium text-slate-900">{tag.vacancyCount}</span>
                        <span className="ml-1.5 text-slate-500">{tag.vacancyShare}%</span>
                      </td>
                      <td className="px-2 py-2.5 whitespace-nowrap">
                        {tag.resumeStatus === 'present' ? (
                          <span className="font-medium text-emerald-700">Есть</span>
                        ) : tag.resumeStatus === 'similar' ? (
                          <span className="font-medium text-amber-700" title={tag.resumeSnippet}>
                            Похоже, проверь
                          </span>
                        ) : (
                          <span className="font-medium text-red-700">Нет</span>
                        )}
                      </td>
                      <td className="py-2.5 pl-2 pr-4 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-1">
                          <button
                            type="button"
                            title="Склеить с синонимом"
                            aria-label={`Склеить тег «${tag.tag}» с синонимом`}
                            onClick={() => {
                              setMergingTerm(tag.tag);
                              setMergeTarget('');
                            }}
                            className="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-blue-700 cursor-pointer"
                          >
                            <GitMerge className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            title="Добавить в стоп-слова"
                            aria-label={`Скрыть тег «${tag.tag}» в стоп-слова`}
                            onClick={() => onAddStopWord(tag.tag)}
                            className="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-red-700 cursor-pointer"
                          >
                            <EyeOff className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>

      {/* Vacancy Occurrences Inspector */}
      {selectedVacancyIds && (
        <section className="rounded-lg border border-slate-200 bg-white p-5">
          <div className="flex items-center justify-between gap-2 border-b border-slate-100 pb-3">
            <h3 className="text-sm font-semibold text-slate-900">
              Где встречается «{selectedVacancyIds.label}» ({selectedVacancyIds.ids.length} вак.)
            </h3>
            <button
              type="button"
              aria-label="Закрыть список вакансий"
              onClick={() => setSelectedVacancyIds(null)}
              className="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700 cursor-pointer"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
          <ul className="mt-3 divide-y divide-slate-100 text-xs">
            {selectedVacancyIds.ids.map((id) => {
              const v = vacancyById.get(id);
              if (!v) return null;
              return (
                <li key={id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                  <div>
                    <span className="font-medium text-slate-900">{v.title}</span>
                    <span className="mx-1.5 text-slate-300">·</span>
                    <span className="text-slate-600">{v.company}</span>
                    <span className="mx-1.5 text-slate-300">·</span>
                    <span className="text-slate-500">{v.area}</span>
                  </div>
                  {v.url && v.url.startsWith('https://') && (
                    <a
                      href={v.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-blue-700 hover:underline"
                    >
                      Открыть на hh.ru
                    </a>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      )}
    </div>
  );
}
