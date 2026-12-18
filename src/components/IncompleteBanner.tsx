import { AlertTriangle, RefreshCw, Square, X } from 'lucide-react';
import { MAX_DESCRIPTION_CHARS, getProviderForModel } from '../shared/constants';
import type {
  ActiveJobState,
  AllowedGeminiModel,
  AnalyticsSummary,
  RunNotice,
  WorkspaceState,
} from '../shared/types';

interface IncompleteBannerProps {
  analytics: AnalyticsSummary;
  activeJob: ActiveJobState | null;
  lastCollectionNotice: RunNotice | null;
  lastAnalysisNotice: RunNotice | null;
  corruptionWarning?: WorkspaceState['corruptionWarning'];
  stalePromptCount?: number;
  truncatedDescriptionCount?: number;
  selectedModel?: AllowedGeminiModel;
  onRetryFailed: () => void;
  onAnalyzePending: () => void;
  onReanalyzeStale?: () => void;
  onDismissCorruptionWarning?: () => void;
  onStopJob: () => void;
}

export function IncompleteBanner({
  analytics,
  activeJob,
  lastCollectionNotice,
  lastAnalysisNotice,
  corruptionWarning,
  stalePromptCount = 0,
  truncatedDescriptionCount = 0,
  selectedModel,
  onRetryFailed,
  onAnalyzePending,
  onReanalyzeStale,
  onDismissCorruptionWarning,
  onStopJob,
}: IncompleteBannerProps) {
  const isRunning = activeJob && (activeJob.status === 'running' || activeJob.status === 'stopping');

  if (isRunning) {
    const pct =
      activeJob.total > 0
        ? Math.min(100, Math.round(((activeJob.completed + activeJob.failed) / activeJob.total) * 100))
        : 0;

    return (
      <section
        aria-live="polite"
        className="mb-6 rounded-lg border border-blue-200 bg-blue-50/70 px-4 py-3.5"
      >
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2 text-sm font-medium text-slate-900">
              <span>{activeJob.kind === 'collection' ? 'Идёт сбор вакансий' : 'Идёт ИИ-разбор описаний'}</span>
              <span aria-hidden="true" className="text-slate-400">·</span>
              <span className="font-mono text-xs tabular-nums text-blue-800">
                {activeJob.completed} из {activeJob.total}
              </span>
              {activeJob.fromCache > 0 && (
                <>
                  <span aria-hidden="true" className="text-slate-400">·</span>
                  <span className="text-xs text-slate-600 tabular-nums">из кэша: {activeJob.fromCache}</span>
                </>
              )}
              {activeJob.failed > 0 && (
                <>
                  <span aria-hidden="true" className="text-slate-400">·</span>
                  <span className="text-xs text-red-700 tabular-nums">ошибок: {activeJob.failed}</span>
                </>
              )}
            </div>
            <p className="mt-1 text-xs text-slate-700">{activeJob.stage}</p>
            <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-blue-100">
              <div
                className="h-full bg-blue-700 transition-transform duration-200"
                style={{ transform: `scaleX(${Math.max(0.03, pct / 100)})`, transformOrigin: 'left' }}
              />
            </div>

            {activeJob.kind === 'collection' && activeJob.queryProgress && activeJob.queryProgress.length > 0 && (
              <ul
                aria-label="Ход сбора по поисковым запросам"
                className="mt-3 divide-y divide-blue-100 rounded-md border border-blue-200/80 bg-white/90 text-xs"
              >
                {activeJob.queryProgress.map((qp) => {
                  const statusMeta =
                    qp.status === 'done'
                      ? { label: 'Готово', cls: 'text-emerald-700 bg-emerald-50 border-emerald-200' }
                      : qp.status === 'searching'
                        ? { label: 'Поиск выдачи…', cls: 'text-blue-700 bg-blue-50 border-blue-200' }
                        : qp.status === 'loading'
                          ? { label: 'Загрузка вакансий…', cls: 'text-blue-700 bg-blue-50 border-blue-200' }
                          : qp.status === 'error'
                            ? { label: 'Ошибка / частично', cls: 'text-red-700 bg-red-50 border-red-200' }
                            : qp.status === 'skipped'
                              ? { label: 'Остановлено', cls: 'text-amber-800 bg-amber-50 border-amber-200' }
                              : { label: 'В очереди', cls: 'text-slate-600 bg-slate-50 border-slate-200' };
                  return (
                    <li
                      key={`${qp.index}-${qp.label}`}
                      className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5"
                    >
                      <div className="flex min-w-0 items-center gap-2">
                        <span className="font-mono text-[11px] font-semibold text-slate-500 tabular-nums shrink-0">
                          {qp.index}.
                        </span>
                        <span className="truncate font-medium text-slate-900">{qp.label}</span>
                        <span className={`rounded border px-1.5 py-0.5 text-[10px] font-medium shrink-0 ${statusMeta.cls}`}>
                          {statusMeta.label}
                        </span>
                      </div>
                      <div className="flex flex-wrap items-center gap-2 font-mono text-[11px] text-slate-600 tabular-nums shrink-0">
                        <span>найдено: {qp.foundCount}</span>
                        <span aria-hidden="true" className="text-slate-300">·</span>
                        <span className="text-slate-900 font-medium">собрано: {qp.collectedCount}</span>
                        {qp.duplicatesSkipped > 0 && (
                          <>
                            <span aria-hidden="true" className="text-slate-300">·</span>
                            <span className="text-slate-500">дублей: {qp.duplicatesSkipped}</span>
                          </>
                        )}
                        {qp.failedCount > 0 && (
                          <>
                            <span aria-hidden="true" className="text-slate-300">·</span>
                            <span className="text-red-700">ошибок: {qp.failedCount}</span>
                          </>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          <button
            type="button"
            onClick={onStopJob}
            title={
              activeJob.status === 'stopping'
                ? 'Нажмите ещё раз, чтобы немедленно сбросить задачу, если внешний API не отвечает'
                : 'Остановить задачу и сохранить уже полученные данные'
            }
            className="inline-flex items-center justify-center gap-1.5 rounded-md border border-red-300 bg-white px-3.5 py-2 text-xs font-medium text-red-700 hover:bg-red-50 whitespace-nowrap shrink-0 cursor-pointer self-start sm:self-center"
          >
            <Square className="h-3.5 w-3.5 fill-current" />
            {activeJob.status === 'stopping' ? 'Остановить принудительно' : 'Стоп (сохранить собранное)'}
          </button>
        </div>
      </section>
    );
  }

  const warnings: string[] = [];

  if (lastCollectionNotice && lastCollectionNotice.status !== 'completed') {
    warnings.push(lastCollectionNotice.message);
  }

  if (lastAnalysisNotice && lastAnalysisNotice.status !== 'completed') {
    warnings.push(lastAnalysisNotice.message);
  }

  if (analytics.totalVacancies > 0 && analytics.isIncomplete) {
    const parts: string[] = [];
    if (analytics.pendingVacancies > 0) parts.push(`ожидают разбора: ${analytics.pendingVacancies}`);
    if (analytics.failedVacancies > 0) parts.push(`ошибки разбора: ${analytics.failedVacancies}`);
    warnings.push(
      `Статистика по словам из текста неполная: проанализировано ${analytics.analyzedVacancies} из ${analytics.totalVacancies} вакансий (${parts.join(', ')}).`,
    );
  }

  if (stalePromptCount > 0) {
    warnings.push(
      `Найдено ${stalePromptCount} вакансий, разобранных старой версией правил (PROMPT_VERSION). В них могут оставаться выдуманные ИИ слова, которых нет в тексте описания, или устаревшие уровни. Рекомендуется разобрать их заново.`,
    );
  }

  if (truncatedDescriptionCount > 0) {
    warnings.push(
      `У ${truncatedDescriptionCount} вакансий описание длиннее ${MAX_DESCRIPTION_CHARS.toLocaleString('ru-RU')} символов — при отправке на ИИ-разбор оно обрезается до этого лимита.`,
    );
  }

  if (!corruptionWarning && warnings.length === 0) {
    return null;
  }

  const hasSevere =
    analytics.failedVacancies > 0 ||
    lastCollectionNotice?.status === 'error' ||
    lastAnalysisNotice?.status === 'error';

  return (
    <div className="mb-6 space-y-3">
      {corruptionWarning && (
        <section
          role="alert"
          className="rounded-lg border border-red-300 bg-red-50 px-4 py-3.5 text-red-950"
        >
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-start gap-2.5 min-w-0">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-red-700" />
              <div className="space-y-1 text-xs leading-relaxed">
                <p className="font-semibold">Повреждённый файл рабочей области сохранён в резервную копию</p>
                <p className="text-red-900 break-words">{corruptionWarning.message}</p>
              </div>
            </div>
            {onDismissCorruptionWarning && (
              <button
                type="button"
                aria-label="Скрыть предупреждение о резервной копии"
                onClick={onDismissCorruptionWarning}
                className="rounded p-1 text-red-700 hover:bg-red-100 shrink-0 cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            )}
          </div>
        </section>
      )}

      {warnings.length > 0 && (
        <section
          role="status"
          className={`rounded-lg border px-4 py-3.5 ${
            hasSevere
              ? 'border-red-200 bg-red-50/70 text-red-950'
              : 'border-amber-200 bg-amber-50/70 text-amber-950'
          }`}
        >
          <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
            <div className="flex items-start gap-2.5 min-w-0 flex-1">
              <AlertTriangle
                className={`mt-0.5 h-4 w-4 shrink-0 ${hasSevere ? 'text-red-700' : 'text-amber-700'}`}
              />
              <div className="space-y-1 text-xs leading-relaxed min-w-0">
                <p className="font-semibold">Внимание: неполные или устаревшие данные</p>
                {warnings.map((text, idx) => (
                  <p key={idx} className="text-slate-800 break-words">
                    {text}
                  </p>
                ))}
                {selectedModel && (stalePromptCount > 0 || analytics.failedVacancies > 0 || analytics.pendingVacancies > 0) && (
                  <p className="text-[11px] text-slate-600">
                    Запуск из баннера пойдёт на выбранной модели:{' '}
                    <span className="font-mono font-medium text-slate-800">
                      {getProviderForModel(selectedModel) === 'groq' ? 'Groq' : 'Gemini'} · {selectedModel}
                    </span>
                  </p>
                )}
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2 shrink-0 pl-6 sm:pl-0">
              {stalePromptCount > 0 && onReanalyzeStale && (
                <button
                  type="button"
                  title={selectedModel ? `Запустить на ${selectedModel}` : undefined}
                  onClick={onReanalyzeStale}
                  className="inline-flex items-center gap-1.5 rounded-md border border-amber-400 bg-white px-3 py-1.5 text-xs font-medium text-amber-950 hover:bg-amber-100/60 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  Разобрать заново ({stalePromptCount})
                </button>
              )}
              {analytics.failedVacancies > 0 && (
                <button
                  type="button"
                  title={selectedModel ? `Повторить на ${selectedModel}` : undefined}
                  onClick={onRetryFailed}
                  className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-900 hover:bg-slate-50 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  Повторить неудачные ({analytics.failedVacancies})
                </button>
              )}
              {analytics.pendingVacancies > 0 && (
                <button
                  type="button"
                  title={selectedModel ? `Разобрать на ${selectedModel}` : undefined}
                  onClick={onAnalyzePending}
                  className="inline-flex items-center gap-1.5 rounded-md bg-blue-700 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-800 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  Разобрать ожидающие ({analytics.pendingVacancies})
                </button>
              )}
            </div>
          </div>
        </section>
      )}
    </div>
  );
}
