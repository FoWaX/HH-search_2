import { useEffect, useMemo, useState } from 'react';
import { Check, Copy, FileText, HelpCircle, RotateCcw, Save, X } from 'lucide-react';
import { KEYWORD_GROUP_LABELS } from '../shared/constants';
import { DEMO_RESUME_SAMPLE } from '../shared/demoData';
import type { AnalyticsSummary, KeywordGroup, ResumeMatchOverride } from '../shared/types';

interface ResumeCompareViewProps {
  resumeText: string;
  analytics: AnalyticsSummary;
  onSaveResume: (text: string) => Promise<void>;
  onSetMatchOverride: (termKey: string, decision: ResumeMatchOverride | null, phrase?: string) => Promise<void>;
}

function HighlightedSnippet({ snippet, matchedText }: { snippet?: string; matchedText?: string }) {
  if (!snippet) return null;
  if (!matchedText) {
    return <span className="text-slate-600">{snippet}</span>;
  }
  const lowerSnippet = snippet.toLowerCase();
  const lowerMatch = matchedText.toLowerCase();
  const idx = lowerSnippet.indexOf(lowerMatch);
  if (idx === -1) {
    return <span className="text-slate-600">{snippet}</span>;
  }
  const before = snippet.slice(0, idx);
  const hit = snippet.slice(idx, idx + matchedText.length);
  const after = snippet.slice(idx + matchedText.length);
  return (
    <span className="text-slate-600">
      {before}
      <mark className="rounded bg-amber-100 px-1 py-0.5 font-medium text-amber-950">{hit}</mark>
      {after}
    </span>
  );
}

export function ResumeCompareView({
  resumeText,
  analytics,
  onSaveResume,
  onSetMatchOverride,
}: ResumeCompareViewProps) {
  const [draft, setDraft] = useState(resumeText);
  const [saving, setSaving] = useState(false);
  const [savedFlag, setSavedFlag] = useState(false);
  const [savingOverrideKey, setSavingOverrideKey] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [sourceFilter, setSourceFilter] = useState<'all' | 'text' | 'tags'>('all');
  const [groupFilter, setGroupFilter] = useState<'all' | KeywordGroup>('all');

  useEffect(() => {
    setDraft(resumeText);
  }, [resumeText]);

  const isDirty = draft !== resumeText;

  async function handleSave(nextText = draft) {
    setSaving(true);
    setSavedFlag(false);
    try {
      await onSaveResume(nextText);
      setSavedFlag(true);
      setTimeout(() => setSavedFlag(false), 2000);
    } finally {
      setSaving(false);
    }
  }

  async function handleOverrideClick(
    termKey: string,
    decision: ResumeMatchOverride | null,
    phrase?: string,
  ) {
    setSavingOverrideKey(termKey);
    try {
      await onSetMatchOverride(termKey, decision, phrase);
    } finally {
      setSavingOverrideKey(null);
    }
  }

  function handleInsertDemoResume() {
    setDraft(DEMO_RESUME_SAMPLE);
    void handleSave(DEMO_RESUME_SAMPLE);
  }

  async function copyList(id: string, items: string[]) {
    if (items.length === 0) return;
    try {
      await navigator.clipboard.writeText(items.join(', '));
      setCopiedId(id);
      setTimeout(() => setCopiedId(null), 1800);
    } catch {
      // Clipboard may be blocked in non-HTTPS contexts
    }
  }

  const skillKeywords = useMemo(
    () => analytics.textKeywords.filter((k) => k.group !== 'conditions'),
    [analytics.textKeywords],
  );

  const requiredKeywords = useMemo(
    () => skillKeywords.filter((k) => k.requiredCount > 0),
    [skillKeywords],
  );
  const plusOnlyKeywords = useMemo(
    () => skillKeywords.filter((k) => k.requiredCount === 0 && k.plusCount > 0),
    [skillKeywords],
  );

  // Separate counts: "Похоже, проверь" is NEVER counted inside "Есть"
  const requiredPresent = requiredKeywords.filter((k) => k.resumeStatus === 'present').length;
  const requiredSimilar = requiredKeywords.filter((k) => k.resumeStatus === 'similar').length;
  const plusPresent = plusOnlyKeywords.filter((k) => k.resumeStatus === 'present').length;
  const plusSimilar = plusOnlyKeywords.filter((k) => k.resumeStatus === 'similar').length;
  const tagsPresent = analytics.hhTags.filter((t) => t.resumeStatus === 'present').length;
  const tagsSimilar = analytics.hhTags.filter((t) => t.resumeStatus === 'similar').length;

  const similarItems = useMemo(() => {
    const rows: Array<{
      id: string;
      termKey: string;
      term: string;
      sourceLabel: string;
      groupLabel: string;
      requiredCount: number;
      plusCount: number;
      vacancyCount: number;
      vacancyShare: number;
      resumeSnippet?: string;
      resumeMatchedText?: string;
    }> = [];

    if (sourceFilter === 'all' || sourceFilter === 'text') {
      for (const kw of skillKeywords) {
        if (kw.resumeStatus !== 'similar') continue;
        if (groupFilter !== 'all' && kw.group !== groupFilter) continue;
        rows.push({
          id: `kw-${kw.key}`,
          termKey: kw.key,
          term: kw.term,
          sourceLabel: 'Из текста',
          groupLabel: KEYWORD_GROUP_LABELS[kw.group],
          requiredCount: kw.requiredCount,
          plusCount: kw.plusCount,
          vacancyCount: kw.vacancyCount,
          vacancyShare: kw.vacancyShare,
          resumeSnippet: kw.resumeSnippet,
          resumeMatchedText: kw.resumeMatchedText,
        });
      }
    }

    if (sourceFilter === 'all' || sourceFilter === 'tags') {
      if (groupFilter === 'all') {
        for (const tag of analytics.hhTags) {
          if (tag.resumeStatus !== 'similar') continue;
          rows.push({
            id: `tag-${tag.key}`,
            termKey: tag.key,
            term: tag.tag,
            sourceLabel: 'Тег hh.ru',
            groupLabel: 'Ключевой навык',
            requiredCount: 0,
            plusCount: 0,
            vacancyCount: tag.vacancyCount,
            vacancyShare: tag.vacancyShare,
            resumeSnippet: tag.resumeSnippet,
            resumeMatchedText: tag.resumeMatchedText,
          });
        }
      }
    }

    return rows.sort(
      (a, b) =>
        b.requiredCount - a.requiredCount ||
        b.vacancyCount - a.vacancyCount ||
        a.term.localeCompare(b.term, 'ru'),
    );
  }, [skillKeywords, analytics.hhTags, sourceFilter, groupFilter]);

  const missingItems = useMemo(() => {
    const rows: Array<{
      id: string;
      termKey: string;
      term: string;
      sourceLabel: string;
      groupLabel: string;
      requiredCount: number;
      plusCount: number;
      vacancyCount: number;
      vacancyShare: number;
      resumeOverride?: ResumeMatchOverride;
    }> = [];

    if (sourceFilter === 'all' || sourceFilter === 'text') {
      for (const kw of skillKeywords) {
        if (kw.resumeStatus !== 'absent') continue;
        if (groupFilter !== 'all' && kw.group !== groupFilter) continue;
        rows.push({
          id: `kw-${kw.key}`,
          termKey: kw.key,
          term: kw.term,
          sourceLabel: 'Из текста',
          groupLabel: KEYWORD_GROUP_LABELS[kw.group],
          requiredCount: kw.requiredCount,
          plusCount: kw.plusCount,
          vacancyCount: kw.vacancyCount,
          vacancyShare: kw.vacancyShare,
          resumeOverride: kw.resumeOverride,
        });
      }
    }

    if (sourceFilter === 'all' || sourceFilter === 'tags') {
      if (groupFilter === 'all') {
        for (const tag of analytics.hhTags) {
          if (tag.resumeStatus !== 'absent') continue;
          rows.push({
            id: `tag-${tag.key}`,
            termKey: tag.key,
            term: tag.tag,
            sourceLabel: 'Тег hh.ru',
            groupLabel: 'Ключевой навык',
            requiredCount: 0,
            plusCount: 0,
            vacancyCount: tag.vacancyCount,
            vacancyShare: tag.vacancyShare,
            resumeOverride: tag.resumeOverride,
          });
        }
      }
    }

    return rows.sort(
      (a, b) =>
        b.requiredCount - a.requiredCount ||
        b.vacancyCount - a.vacancyCount ||
        a.term.localeCompare(b.term, 'ru'),
    );
  }, [skillKeywords, analytics.hhTags, sourceFilter, groupFilter]);

  const matchedItems = useMemo(() => {
    const rows: Array<{
      id: string;
      termKey: string;
      term: string;
      sourceLabel: string;
      groupLabel: string;
      matchedByAlias?: string;
      resumeMatchedText?: string;
      vacancyCount: number;
      vacancyShare: number;
      resumeOverride?: ResumeMatchOverride;
    }> = [];

    if (sourceFilter === 'all' || sourceFilter === 'text') {
      for (const kw of skillKeywords) {
        if (kw.resumeStatus !== 'present') continue;
        if (groupFilter !== 'all' && kw.group !== groupFilter) continue;
        rows.push({
          id: `kw-${kw.key}`,
          termKey: kw.key,
          term: kw.term,
          sourceLabel: 'Из текста',
          groupLabel: KEYWORD_GROUP_LABELS[kw.group],
          matchedByAlias: kw.matchedByAlias,
          resumeMatchedText: kw.resumeMatchedText,
          vacancyCount: kw.vacancyCount,
          vacancyShare: kw.vacancyShare,
          resumeOverride: kw.resumeOverride,
        });
      }
    }

    if (sourceFilter === 'all' || sourceFilter === 'tags') {
      if (groupFilter === 'all') {
        for (const tag of analytics.hhTags) {
          if (tag.resumeStatus !== 'present') continue;
          rows.push({
            id: `tag-${tag.key}`,
            termKey: tag.key,
            term: tag.tag,
            sourceLabel: 'Тег hh.ru',
            groupLabel: 'Ключевой навык',
            matchedByAlias: tag.matchedByAlias,
            resumeMatchedText: tag.resumeMatchedText,
            vacancyCount: tag.vacancyCount,
            vacancyShare: tag.vacancyShare,
            resumeOverride: tag.resumeOverride,
          });
        }
      }
    }

    return rows.sort((a, b) => b.vacancyCount - a.vacancyCount || a.term.localeCompare(b.term, 'ru'));
  }, [skillKeywords, analytics.hhTags, sourceFilter, groupFilter]);

  const calcPct = (count: number, total: number) => (total ? Math.round((count / total) * 100) : 0);

  const reqPresentPct = calcPct(requiredPresent, requiredKeywords.length);
  const reqSimilarPct = calcPct(requiredSimilar, requiredKeywords.length);
  const plusPresentPct = calcPct(plusPresent, plusOnlyKeywords.length);
  const plusSimilarPct = calcPct(plusSimilar, plusOnlyKeywords.length);
  const tagsPresentPct = calcPct(tagsPresent, analytics.hhTags.length);
  const tagsSimilarPct = calcPct(tagsSimilar, analytics.hhTags.length);

  return (
    <div className="space-y-6">
      {/* Resume Editor */}
      <section className="rounded-lg border border-slate-200 bg-white">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-5 py-3.5">
          <div>
            <h2 className="text-sm font-semibold text-slate-900">Текст вашего резюме</h2>
            <p className="mt-0.5 text-xs text-slate-500">
              Три статуса: «Есть» (точное слово, падеж/число, версия или синоним), «Похоже, проверь» (общий русский корень — с ручной проверкой) и «Нет». Латиница и технологии сверяются строго, почта и ссылки не учитываются.
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={handleInsertDemoResume}
              className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap cursor-pointer"
            >
              <FileText className="h-3.5 w-3.5" />
              Вставить пример резюме
            </button>
            <button
              type="button"
              disabled={saving || !isDirty}
              onClick={() => handleSave(draft)}
              className="inline-flex items-center gap-1.5 rounded-md bg-blue-700 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-blue-800 disabled:opacity-45 whitespace-nowrap cursor-pointer"
            >
              <Save className="h-3.5 w-3.5" />
              {saving ? 'Сохранение…' : savedFlag ? 'Сохранено' : 'Применить и сохранить'}
            </button>
          </div>
        </div>

        <div className="p-5">
          <label htmlFor="resume-textarea" className="sr-only">
            Текст резюме для сравнения
          </label>
          <textarea
            id="resume-textarea"
            rows={7}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={() => {
              if (isDirty) void handleSave(draft);
            }}
            placeholder="Вставьте сюда текст вашего резюме (заголовок, стек, опыт работы, достижения, навыки)…"
            className="w-full rounded-md border border-slate-300 bg-white px-3.5 py-2.5 text-sm leading-relaxed text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/20"
          />
          <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500">
            <span className="tabular-nums">Символов: {draft.length}</span>
            <span>
              {isDirty ? 'Нажмите «Применить и сохранить», чтобы обновить сравнение.' : 'Резюме сохранено локально.'}
            </span>
          </div>
        </div>
      </section>

      {/* Coverage Summary Strip (similar counted separately from present) */}
      <section className="grid grid-cols-1 divide-y divide-slate-200 rounded-lg border border-slate-200 bg-white sm:grid-cols-3 sm:divide-x sm:divide-y-0">
        <div className="px-5 py-4">
          <div className="text-xs text-slate-500">Обязательные требования (из описаний)</div>
          <div className="mt-1.5 flex items-baseline gap-2">
            <span className="font-mono text-2xl font-semibold tabular-nums text-emerald-700">
              {reqPresentPct}%
            </span>
            <span className="font-mono text-xs tabular-nums text-slate-600">
              Есть: {requiredPresent} из {requiredKeywords.length}
            </span>
          </div>
          <div className="mt-1 font-mono text-[11px] tabular-nums text-amber-700">
            Похоже, проверь: {requiredSimilar} ({reqSimilarPct}%)
          </div>
        </div>

        <div className="px-5 py-4">
          <div className="text-xs text-slate-500">Требования «Будет плюсом»</div>
          <div className="mt-1.5 flex items-baseline gap-2">
            <span className="font-mono text-2xl font-semibold tabular-nums text-emerald-700">
              {plusPresentPct}%
            </span>
            <span className="font-mono text-xs tabular-nums text-slate-600">
              Есть: {plusPresent} из {plusOnlyKeywords.length}
            </span>
          </div>
          <div className="mt-1 font-mono text-[11px] tabular-nums text-amber-700">
            Похоже, проверь: {plusSimilar} ({plusSimilarPct}%)
          </div>
        </div>

        <div className="px-5 py-4">
          <div className="text-xs text-slate-500">Теги ключевых навыков hh.ru</div>
          <div className="mt-1.5 flex items-baseline gap-2">
            <span className="font-mono text-2xl font-semibold tabular-nums text-emerald-700">
              {tagsPresentPct}%
            </span>
            <span className="font-mono text-xs tabular-nums text-slate-600">
              Есть: {tagsPresent} из {analytics.hhTags.length}
            </span>
          </div>
          <div className="mt-1 font-mono text-[11px] tabular-nums text-amber-700">
            Похоже, проверь: {tagsSimilar} ({tagsSimilarPct}%)
          </div>
        </div>
      </section>

      {/* Filters for Comparison Lists */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <div className="inline-flex items-center gap-1 rounded-md bg-slate-200/70 p-1" role="group" aria-label="Источник требований">
            {([
              ['all', 'Текст + теги hh'],
              ['text', 'Только из текста'],
              ['tags', 'Только теги hh'],
            ] as const).map(([val, label]) => (
              <button
                key={val}
                type="button"
                onClick={() => setSourceFilter(val)}
                className={`rounded px-2.5 py-1 text-xs font-medium whitespace-nowrap cursor-pointer ${
                  sourceFilter === val ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <select
            aria-label="Фильтр по группе"
            value={groupFilter}
            onChange={(e) => setGroupFilter(e.target.value as 'all' | KeywordGroup)}
            className="rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-800"
          >
            <option value="all">Все группы</option>
            <option value="technologies">Технологии</option>
            <option value="tasks">Задачи</option>
            <option value="domain">Предметная область</option>
            <option value="soft_skills">Личные качества</option>
          </select>
        </div>

        <button
          type="button"
          disabled={missingItems.length === 0}
          onClick={() =>
            copyList(
              'missing-all',
              Array.from(new Set(missingItems.map((m) => m.term))),
            )
          }
          className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-800 hover:bg-slate-50 disabled:opacity-40 whitespace-nowrap cursor-pointer"
        >
          {copiedId === 'missing-all' ? <Check className="h-3.5 w-3.5 text-emerald-700" /> : <Copy className="h-3.5 w-3.5" />}
          {copiedId === 'missing-all' ? 'Скопировано' : 'Скопировать недостающие'}
        </button>
      </div>

      {/* Similar ("Похоже, проверь") Review Section */}
      {similarItems.length > 0 && (
        <section className="rounded-lg border border-amber-200 bg-white overflow-hidden">
          <div className="border-b border-amber-200 bg-amber-50/70 px-5 py-3.5">
            <div className="flex items-center gap-2">
              <HelpCircle className="h-4 w-4 text-amber-700 shrink-0" />
              <h3 className="text-sm font-semibold text-amber-900">
                Похоже, проверь ({similarItems.length})
              </h3>
            </div>
            <p className="mt-0.5 text-xs text-amber-800/90">
              Найден общий русский корень, но другое слово. В проценты «Есть» эти пункты не входят, пока вы не нажмёте «Засчитать». Выбор запоминается вместе с фразой из резюме и автоматически сбрасывается, если эта фраза исчезнет из текста резюме.
            </p>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50/80 text-slate-500">
                  <th className="py-2.5 pl-4 pr-2 font-medium">Требование</th>
                  <th className="px-2 py-2.5 font-medium">Фраза из резюме</th>
                  <th className="px-2 py-2.5 text-right font-medium">Частота</th>
                  <th className="py-2.5 pl-2 pr-4 text-right font-medium">Решение</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {similarItems.map((item) => {
                  const busy = savingOverrideKey === item.termKey;
                  return (
                    <tr key={item.id} className="hover:bg-amber-50/30">
                      <td className="py-2.5 pl-4 pr-2 align-top">
                        <div className="font-medium text-slate-900">{item.term}</div>
                        <div className="mt-0.5 text-[11px] text-slate-500">
                          {item.sourceLabel} · {item.groupLabel}
                        </div>
                      </td>
                      <td className="px-2 py-2.5 align-top max-w-md leading-relaxed">
                        <HighlightedSnippet
                          snippet={item.resumeSnippet}
                          matchedText={item.resumeMatchedText}
                        />
                      </td>
                      <td className="px-2 py-2.5 align-top text-right font-mono tabular-nums whitespace-nowrap">
                        <span className="font-medium text-slate-900">{item.vacancyCount}</span>
                        <span className="ml-1.5 text-slate-500">{item.vacancyShare}%</span>
                      </td>
                      <td className="py-2.5 pl-2 pr-4 align-top text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-1.5">
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() =>
                              void handleOverrideClick(
                                item.termKey,
                                'present',
                                item.resumeSnippet || item.resumeMatchedText,
                              )
                            }
                            className="inline-flex items-center gap-1 rounded-md bg-emerald-700 px-2.5 py-1 text-xs font-medium text-white hover:bg-emerald-800 disabled:opacity-50 cursor-pointer"
                          >
                            <Check className="h-3 w-3" />
                            Засчитать
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() =>
                              void handleOverrideClick(
                                item.termKey,
                                'absent',
                                item.resumeSnippet || item.resumeMatchedText,
                              )
                            }
                            className="inline-flex items-center gap-1 rounded-md border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 cursor-pointer"
                          >
                            <X className="h-3 w-3" />
                            Нет
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* Side-by-side Missing vs Matched */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2 items-start">
        {/* Missing ("Нет") */}
        <section className="rounded-lg border border-slate-200 bg-white overflow-hidden">
          <div className="border-b border-slate-200 px-5 py-3.5">
            <h3 className="text-sm font-semibold text-red-800">
              Нет в резюме ({missingItems.length})
            </h3>
            <p className="mt-0.5 text-xs text-slate-500">
              Отсортировано по обязательности и частоте встречаемости в вакансиях.
            </p>
          </div>

          {missingItems.length === 0 ? (
            <div className="px-5 py-10 text-center text-xs text-slate-500">
              {analytics.totalVacancies === 0
                ? 'Добавьте и разберите вакансии, чтобы увидеть недостающие требования.'
                : 'По выбранному фильтру отсутствующих требований нет.'}
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50/80 text-slate-500">
                    <th className="py-2.5 pl-4 pr-2 font-medium">Требование</th>
                    <th className="px-2 py-2.5 font-medium">Источник · Группа</th>
                    <th className="px-2 py-2.5 text-right font-medium">Обяз. / Плюс</th>
                    <th className="py-2.5 pl-2 pr-4 text-right font-medium">Частота</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {missingItems.map((item) => (
                    <tr key={item.id} className="hover:bg-slate-50/70">
                      <td className="py-2.5 pl-4 pr-2 font-medium text-slate-900">
                        <div>{item.term}</div>
                        {item.resumeOverride === 'absent' && (
                          <div className="mt-0.5 flex items-center gap-1.5 text-[11px] font-normal text-slate-400">
                            <span>отклонено вручную</span>
                            <button
                              type="button"
                              onClick={() => void handleOverrideClick(item.termKey, null)}
                              className="inline-flex items-center gap-0.5 text-blue-700 hover:underline cursor-pointer"
                            >
                              <RotateCcw className="h-2.5 w-2.5" />
                              вернуть
                            </button>
                          </div>
                        )}
                      </td>
                      <td className="px-2 py-2.5 text-slate-500">
                        {item.sourceLabel} · {item.groupLabel}
                      </td>
                      <td className="px-2 py-2.5 text-right font-mono tabular-nums whitespace-nowrap">
                        {item.sourceLabel === 'Тег hh.ru' ? (
                          <span className="text-slate-400">—</span>
                        ) : (
                          <>
                            <span className="text-red-700">{item.requiredCount}</span>
                            <span className="text-slate-400"> / </span>
                            <span className="text-amber-700">{item.plusCount}</span>
                          </>
                        )}
                      </td>
                      <td className="py-2.5 pl-2 pr-4 text-right font-mono tabular-nums whitespace-nowrap">
                        <span className="font-medium text-slate-900">{item.vacancyCount}</span>
                        <span className="ml-1.5 text-slate-500">{item.vacancyShare}%</span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        {/* Matched ("Есть") */}
        <section className="rounded-lg border border-slate-200 bg-white overflow-hidden">
          <div className="border-b border-slate-200 px-5 py-3.5">
            <h3 className="text-sm font-semibold text-emerald-800">
              Есть в резюме ({matchedItems.length})
            </h3>
            <p className="mt-0.5 text-xs text-slate-500">
              Точные слова, падеж/число, синонимы, версии технологий и подтверждённые вручную совпадения.
            </p>
          </div>

          {matchedItems.length === 0 ? (
            <div className="px-5 py-10 text-center text-xs text-slate-500">
              {!resumeText.trim()
                ? 'Вставьте текст резюме выше и нажмите «Применить и сохранить».'
                : 'Точных совпадений по выбранному фильтру пока не найдено.'}
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50/80 text-slate-500">
                    <th className="py-2.5 pl-4 pr-2 font-medium">Требование</th>
                    <th className="px-2 py-2.5 font-medium">Источник · Найдено как</th>
                    <th className="py-2.5 pl-2 pr-4 text-right font-medium">Частота</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {matchedItems.map((item) => (
                    <tr key={item.id} className="hover:bg-slate-50/70">
                      <td className="py-2.5 pl-4 pr-2 font-medium text-slate-900">
                        <div>{item.term}</div>
                        {item.resumeOverride === 'present' && (
                          <div className="mt-0.5 flex items-center gap-1.5 text-[11px] font-normal text-slate-400">
                            <span>засчитано вручную</span>
                            <button
                              type="button"
                              onClick={() => void handleOverrideClick(item.termKey, null)}
                              className="inline-flex items-center gap-0.5 text-blue-700 hover:underline cursor-pointer"
                            >
                              <RotateCcw className="h-2.5 w-2.5" />
                              сбросить
                            </button>
                          </div>
                        )}
                      </td>
                      <td className="px-2 py-2.5 text-slate-500">
                        <span>{item.sourceLabel}</span>
                        {(item.resumeMatchedText || item.matchedByAlias) && (
                          <>
                            <span aria-hidden="true"> · </span>
                            <span className="font-mono text-emerald-700">
                              {item.resumeMatchedText || item.matchedByAlias}
                            </span>
                          </>
                        )}
                      </td>
                      <td className="py-2.5 pl-2 pr-4 text-right font-mono tabular-nums whitespace-nowrap">
                        <span className="font-medium text-slate-900">{item.vacancyCount}</span>
                        <span className="ml-1.5 text-slate-500">{item.vacancyShare}%</span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
