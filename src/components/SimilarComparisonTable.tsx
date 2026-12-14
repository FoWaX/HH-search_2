import { ExternalLink } from 'lucide-react';
import { computeSimilarComparison } from '../shared/similarComparison';
import type { Vacancy } from '../shared/types';

interface SimilarComparisonTableProps {
  vacancies: Vacancy[];
}

export function SimilarComparisonTable({ vacancies }: SimilarComparisonTableProps) {
  const comparison = computeSimilarComparison(vacancies);

  if (comparison.primaryVacancies.length === 0 && comparison.similarVacancies.length === 0) {
    return (
      <div className="px-6 py-10 text-center text-xs text-slate-500">
        Сначала соберите вакансии с включённой опцией «Искать похожие вакансии», чтобы сравнить
        обычный поиск и найденные похожие вакансии бок о бок.
      </div>
    );
  }

  return (
    <div className="space-y-4 p-5">
      {/* Relevance Summary Strip */}
      <div className="rounded-md border border-slate-200 bg-slate-50/70 p-3.5 text-xs space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-slate-700">
            <span>
              Обычный поиск:{' '}
              <strong className="font-mono tabular-nums text-slate-900">
                {comparison.primaryVacancies.length}
              </strong>{' '}
              вак. (тегов hh:{' '}
              <span className="font-mono tabular-nums">{comparison.primaryUniqueTagCount}</span>)
            </span>
            <span aria-hidden="true" className="text-slate-300">·</span>
            <span>
              Похожие вакансии:{' '}
              <strong className="font-mono tabular-nums text-slate-900">
                {comparison.similarVacancies.length}
              </strong>{' '}
              вак. (тегов hh:{' '}
              <span className="font-mono tabular-nums">{comparison.similarUniqueTagCount}</span>)
            </span>
          </div>

          {comparison.similarVacancies.length > 0 && comparison.similarUniqueTagCount > 0 && (
            <div className="font-mono text-xs tabular-nums">
              Пересечение тегов навыков:{' '}
              <strong
                className={
                  comparison.overallTagOverlapPercent >= 40
                    ? 'text-emerald-700'
                    : comparison.overallTagOverlapPercent >= 20
                      ? 'text-amber-700'
                      : 'text-red-700'
                }
              >
                {comparison.overallTagOverlapPercent}%
              </strong>{' '}
              <span className="text-slate-500">
                ({comparison.sharedTags.length} общих из {comparison.similarUniqueTagCount})
              </span>
            </div>
          )}
        </div>

        {comparison.sharedTags.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 pt-1 border-t border-slate-200/70">
            <span className="text-[11px] font-medium text-slate-500 mr-1">Общие теги hh.ru:</span>
            {comparison.sharedTags.slice(0, 14).map((item) => (
              <span
                key={item.tag}
                className="rounded border border-emerald-200 bg-emerald-50 px-1.5 py-0.5 text-[11px] text-emerald-900"
              >
                {item.tag}{' '}
                <span className="font-mono text-[10px] text-emerald-700">
                  ({item.primaryCount}/{item.similarCount})
                </span>
              </span>
            ))}
          </div>
        )}
      </div>

      {/* Side-by-Side Comparison Grid */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        {/* Left column: Regular Search */}
        <div className="rounded-md border border-slate-200 overflow-hidden">
          <div className="flex items-center justify-between border-b border-slate-200 bg-slate-50 px-4 py-2.5">
            <h3 className="text-xs font-semibold text-slate-900">
              Обычный поиск
            </h3>
            <span className="font-mono text-xs tabular-nums text-slate-500">
              {comparison.primaryVacancies.length} вак.
            </span>
          </div>

          {comparison.primaryVacancies.length === 0 ? (
            <p className="px-4 py-8 text-center text-xs text-slate-500">
              Нет вакансий из обычного поиска.
            </p>
          ) : (
            <div className="divide-y divide-slate-100 max-h-[600px] overflow-y-auto">
              {comparison.primaryVacancies.map((v) => (
                <div key={v.id} className="px-4 py-3 text-xs space-y-1.5 hover:bg-slate-50/70">
                  <div className="flex items-start justify-between gap-2">
                    <div className="font-medium text-slate-900 leading-snug">{v.title}</div>
                    {v.url && v.url.startsWith('https://') && (
                      <a
                        href={v.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        aria-label={`Открыть «${v.title}» на hh.ru`}
                        className="rounded p-0.5 text-slate-400 hover:text-slate-800 shrink-0"
                      >
                        <ExternalLink className="h-3.5 w-3.5" />
                      </a>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-slate-500">
                    <span>{v.company}</span>
                    <span aria-hidden="true">·</span>
                    <span className="text-slate-700">{v.area}</span>
                    {v.experience && v.experience !== 'Не указан' && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span>{v.experience}</span>
                      </>
                    )}
                  </div>
                  <div className="flex flex-wrap gap-1 pt-0.5">
                    {v.keySkills.length > 0 ? (
                      v.keySkills.map((skill) => (
                        <span
                          key={skill}
                          className="rounded border border-slate-200 bg-slate-50 px-1.5 py-0.5 text-[11px] text-slate-700"
                        >
                          {skill}
                        </span>
                      ))
                    ) : v.keySkillsStatus === 'parse_unconfirmed' ? (
                      <span className="text-[11px] text-amber-700">теги не прочитались</span>
                    ) : (
                      <span className="text-[11px] text-slate-400">тегов нет на hh</span>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Right column: Similar Vacancies */}
        <div className="rounded-md border border-slate-200 overflow-hidden">
          <div className="flex items-center justify-between border-b border-slate-200 bg-blue-50/50 px-4 py-2.5">
            <h3 className="text-xs font-semibold text-slate-900">
              Похожие вакансии (hh.ru)
            </h3>
            <span className="font-mono text-xs tabular-nums text-blue-800">
              {comparison.similarVacancies.length} вак.
            </span>
          </div>

          {comparison.similarAuditRows.length === 0 ? (
            <p className="px-4 py-8 text-center text-xs text-slate-500">
              Похожие вакансии ещё не собирались. Включите галочку «Искать похожие вакансии» и
              укажите нужное количество.
            </p>
          ) : (
            <div className="divide-y divide-slate-100 max-h-[600px] overflow-y-auto">
              {comparison.similarAuditRows.map(({ vacancy: v, matchedPrimaryTags, extraTags, overlapPercent }) => (
                <div key={v.id} className="px-4 py-3 text-xs space-y-1.5 hover:bg-slate-50/70">
                  <div className="flex items-start justify-between gap-2">
                    <div className="font-medium text-slate-900 leading-snug">{v.title}</div>
                    <div className="flex items-center gap-2 shrink-0">
                      {v.keySkills.length > 0 && (
                        <span
                          className={`font-mono text-[11px] tabular-nums ${
                            overlapPercent >= 50
                              ? 'text-emerald-700 font-medium'
                              : overlapPercent > 0
                                ? 'text-amber-700 font-medium'
                                : 'text-slate-400'
                          }`}
                          title="Доля тегов навыков этой похожей вакансии, совпавших с тегами из обычного поиска"
                        >
                          совп. {matchedPrimaryTags.length}/{v.keySkills.length}
                        </span>
                      )}
                      {v.url && v.url.startsWith('https://') && (
                        <a
                          href={v.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          aria-label={`Открыть «${v.title}» на hh.ru`}
                          className="rounded p-0.5 text-slate-400 hover:text-slate-800"
                        >
                          <ExternalLink className="h-3.5 w-3.5" />
                        </a>
                      )}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-slate-500">
                    <span>{v.company}</span>
                    <span aria-hidden="true">·</span>
                    <span className="text-slate-700">{v.area}</span>
                    {v.experience && v.experience !== 'Не указан' && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span>{v.experience}</span>
                      </>
                    )}
                  </div>

                  {(v.similarSourceTitle || v.similarSourceId) && (
                    <div className="text-[11px] text-blue-700">
                      Похожа на: {v.similarSourceTitle || `вакансию #${v.similarSourceId}`}
                    </div>
                  )}

                  <div className="flex flex-wrap gap-1 pt-0.5">
                    {matchedPrimaryTags.map((skill) => (
                      <span
                        key={`m-${skill}`}
                        title="Этот тег есть и в обычном поиске"
                        className="rounded border border-emerald-200 bg-emerald-50 px-1.5 py-0.5 text-[11px] text-emerald-900"
                      >
                        {skill}
                      </span>
                    ))}
                    {extraTags.map((skill) => (
                      <span
                        key={`e-${skill}`}
                        title="Новый тег, которого не было в обычном поиске"
                        className="rounded border border-slate-200 bg-white px-1.5 py-0.5 text-[11px] text-slate-600"
                      >
                        {skill}
                      </span>
                    ))}
                    {v.keySkills.length === 0 && (
                      <span
                        className={
                          v.keySkillsStatus === 'parse_unconfirmed'
                            ? 'text-[11px] text-amber-700'
                            : 'text-[11px] text-slate-400'
                        }
                      >
                        {v.keySkillsStatus === 'parse_unconfirmed'
                          ? 'теги не прочитались'
                          : 'тегов нет на hh'}
                      </span>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
