import { AlertTriangle, RefreshCw, Square, X } from 'lucide-react';
import { MAX_DESCRIPTION_CHARS } from '../shared/constants';
import type { ActiveJobState, AnalyticsSummary, RunNotice, WorkspaceState } from '../shared/types';

interface IncompleteBannerProps {
  analytics: AnalyticsSummary;
  activeJob: ActiveJobState | null;
  lastCollectionNotice: RunNotice | null;
  lastAnalysisNotice: RunNotice | null;
  corruptionWarning?: WorkspaceState['corruptionWarning'];
  stalePromptCount?: number;
  truncatedDescriptionCount?: number;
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
          </div>

          <button
            type="button"
            onClick={onStopJob}
            disabled={activeJob.status === 'stopping'}
            className="inline-flex items-center justify-center gap-1.5 rounded-md border border-red-300 bg-white px-3.5 py-2 text-xs font-medium text-red-700 hover:bg-red-50 disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer self-start sm:self-center"
          >
            <Square className="h-3.5 w-3.5 fill-current" />
            {activeJob.status === 'stopping' ? 'Остановка…' : 'Стоп (сохранить собранное)'}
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
      `Найдено ${stalePromptCount} вакансий, разобранных предыдущей версией правил (обновлены правила разбора терминов вроде «1С», «.NET», «44-ФЗ», «TCP/IP стек» и добавлен поиск разговорных/ATS-ключевиков для резюме). Рекомендуется разобрать их заново.`,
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
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2 shrink-0 pl-6 sm:pl-0">
              {stalePromptCount > 0 && onReanalyzeStale && (
                <button
                  type="button"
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
