import { useState } from 'react';
import { Check, Copy } from 'lucide-react';
import type { TitleStatistics } from '../shared/types';

interface TitleStatsViewProps {
  titleStats: TitleStatistics;
}

export function TitleStatsView({ titleStats }: TitleStatsViewProps) {
  const [copiedTitle, setCopiedTitle] = useState<string | null>(null);

  async function handleCopy(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedTitle(text);
      setTimeout(() => setCopiedTitle(null), 1600);
    } catch {
      // Ignore clipboard failures
    }
  }

  if (titleStats.totalVacancies === 0) {
    return (
      <section className="rounded-lg border border-slate-200 bg-white px-6 py-12 text-center">
        <p className="text-sm font-medium text-slate-900">Нет данных для статистики заголовков</p>
        <p className="mt-1 text-xs text-slate-500">
          Соберите вакансии с hh.ru, вставьте текст или загрузите демо-выборку в разделе «Сбор вакансий».
        </p>
      </section>
    );
  }

  return (
    <div className="space-y-6">
      {/* Top Headline Recommendations */}
      <section className="rounded-lg border border-slate-200 bg-white p-5">
        <h2 className="text-sm font-semibold text-slate-900">
          Самые частые заголовки для резюме
        </h2>
        <p className="mt-0.5 text-xs text-slate-500">
          На основе {titleStats.totalVacancies} собранных вакансий (скобки вида «удалённо / офис» автоматически очищены).
        </p>

        <div className="mt-4 divide-y divide-slate-100 border-t border-slate-100">
          {titleStats.exactTitles.slice(0, 5).map((row, idx) => (
            <div key={row.normalized} className="flex flex-wrap items-center justify-between gap-3 py-2.5">
              <div className="flex items-baseline gap-3 min-w-0">
                <span className="font-mono text-xs tabular-nums text-slate-400">
                  0{idx + 1}.
                </span>
                <span className="text-sm font-medium text-slate-900 truncate">
                  {row.title}
                </span>
                <span className="font-mono text-xs tabular-nums text-slate-500 whitespace-nowrap">
                  {row.count} вак. · {row.share}%
                </span>
              </div>

              <button
                type="button"
                onClick={() => handleCopy(row.title)}
                className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0 cursor-pointer"
              >
                {copiedTitle === row.title ? (
                  <Check className="h-3.5 w-3.5 text-emerald-700" />
                ) : (
                  <Copy className="h-3.5 w-3.5" />
                )}
                {copiedTitle === row.title ? 'Скопировано' : 'Копировать заголовок'}
              </button>
            </div>
          ))}
        </div>
      </section>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12 items-start">
        {/* Exact Titles Table */}
        <section className="lg:col-span-7 rounded-lg border border-slate-200 bg-white overflow-hidden">
          <div className="border-b border-slate-200 px-5 py-3.5">
            <h3 className="text-sm font-semibold text-slate-900">
              Все названия должностей ({titleStats.exactTitles.length})
            </h3>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50/80 text-slate-500">
                  <th className="py-2.5 pl-5 pr-3 font-medium">Название должности</th>
                  <th className="px-3 py-2.5 text-right font-medium">Вакансий</th>
                  <th className="py-2.5 pl-3 pr-5 text-right font-medium">Доля</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {titleStats.exactTitles.map((row) => (
                  <tr key={row.normalized} className="hover:bg-slate-50/70">
                    <td className="py-2.5 pl-5 pr-3">
                      <div className="font-medium text-slate-900">{row.title}</div>
                      <div className="mt-1.5 h-1 w-full max-w-xs overflow-hidden rounded-full bg-slate-100">
                        <div
                          className="h-full bg-blue-700"
                          style={{ width: `${Math.min(100, row.share)}%` }}
                        />
                      </div>
                    </td>
                    <td className="px-3 py-2.5 text-right font-mono tabular-nums text-slate-900">
                      {row.count}
                    </td>
                    <td className="py-2.5 pl-3 pr-5 text-right font-mono tabular-nums text-slate-600">
                      {row.share}%
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        {/* Grades and Frequent Words */}
        <div className="lg:col-span-5 space-y-6">
          <section className="rounded-lg border border-slate-200 bg-white overflow-hidden">
            <div className="border-b border-slate-200 px-5 py-3.5">
              <h3 className="text-sm font-semibold text-slate-900">
                Распределение по грейдам в заголовках
              </h3>
            </div>
            <div className="divide-y divide-slate-100 px-5">
              {titleStats.grades.map((g) => (
                <div key={g.grade} className="flex items-center justify-between py-2.5 text-xs">
                  <span className="font-medium text-slate-800">{g.grade}</span>
                  <span className="font-mono tabular-nums text-slate-600">
                    {g.count} вак. · {g.share}%
                  </span>
                </div>
              ))}
            </div>
          </section>

          <section className="rounded-lg border border-slate-200 bg-white overflow-hidden">
            <div className="border-b border-slate-200 px-5 py-3.5">
              <h3 className="text-sm font-semibold text-slate-900">
                Частые формулировки в названиях
              </h3>
              <p className="mt-0.5 text-xs text-slate-500">
                Помогают понять, какие слова рекрутеры ищут в заголовке резюме.
              </p>
            </div>
            <div className="divide-y divide-slate-100 px-5">
              {titleStats.commonPatterns.length === 0 ? (
                <p className="py-4 text-xs text-slate-500">Недостаточно вакансий для выделения частых паттернов.</p>
              ) : (
                titleStats.commonPatterns.map((p) => (
                  <div key={p.phrase} className="flex items-center justify-between py-2 text-xs">
                    <span className="text-slate-900">{p.phrase}</span>
                    <span className="font-mono tabular-nums text-slate-500">
                      {p.count} вак. · {p.share}%
                    </span>
                  </div>
                ))
              )}
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
