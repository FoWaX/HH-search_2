import { Fragment, useCallback, useEffect, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  RefreshCw,
  Search,
  Trash2,
} from 'lucide-react';
import { clearActivityLogsApi, fetchActivityLogsApi } from '../lib/api';
import type {
  ActivityLogCategory,
  ActivityLogEntry,
  ActivityLogLevel,
  ActivityLogSource,
} from '../shared/types';

const CATEGORY_LABELS: Record<ActivityLogCategory, string> = {
  gemini: 'Gemini ИИ',
  hh: 'hh.ru',
  job: 'Задачи',
  workspace: 'База',
  ui: 'Интерфейс',
  export: 'Экспорт',
  system: 'Система',
};

const LEVEL_STYLES: Record<ActivityLogLevel, { label: string; badge: string }> = {
  info: { label: 'ИНФО', badge: 'border-slate-200 bg-slate-50 text-slate-600' },
  warn: { label: 'ВНИМ', badge: 'border-amber-200 bg-amber-50 text-amber-800' },
  error: { label: 'ОШИБКА', badge: 'border-red-200 bg-red-50 text-red-800' },
};

function formatLocalTime(iso: string): string {
  try {
    const d = new Date(iso);
    return d.toLocaleString('ru-RU', {
      day: '2-digit',
      month: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    return iso;
  }
}

export function ActivityLogView() {
  const [entries, setEntries] = useState<ActivityLogEntry[]>([]);
  const [total, setTotal] = useState(0);
  const [errorCount, setErrorCount] = useState(0);
  const [warnCount, setWarnCount] = useState(0);
  const [logFilePath, setLogFilePath] = useState('data/activity.log.jsonl');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [level, setLevel] = useState<ActivityLogLevel | 'all'>('all');
  const [category, setCategory] = useState<ActivityLogCategory | 'all'>('all');
  const [source, setSource] = useState<ActivityLogSource | 'all'>('all');
  const [q, setQ] = useState('');
  const [autoRefresh, setAutoRefresh] = useState(true);

  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);

  const loadLogs = useCallback(async () => {
    try {
      const res = await fetchActivityLogsApi({
        limit: 300,
        level,
        category,
        source,
        q,
      });
      setEntries(res.entries);
      setTotal(res.total);
      setErrorCount(res.errorCount);
      setWarnCount(res.warnCount);
      setLogFilePath(res.logFilePath);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Не удалось загрузить журнал действий.');
    } finally {
      setLoading(false);
    }
  }, [level, category, source, q]);

  useEffect(() => {
    void loadLogs();
  }, [loadLogs]);

  useEffect(() => {
    if (!autoRefresh) return;
    const timer = window.setInterval(() => {
      void loadLogs();
    }, 3000);
    return () => window.clearInterval(timer);
  }, [autoRefresh, loadLogs]);

  async function handleCopyVisible() {
    const text = entries
      .map((e) => {
        const det = e.details ? ` | ${JSON.stringify(e.details)}` : '';
        return `[${e.ts}] [${e.level.toUpperCase()}] [${e.source}/${e.category}] ${e.action}: ${e.message}${det}`;
      })
      .join('\n');
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard blocked in iframe fallback ignored cleanly
    }
  }

  async function handleClear() {
    setConfirmClear(false);
    try {
      await clearActivityLogsApi();
      await loadLogs();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Не удалось очистить журнал.');
    }
  }

  return (
    <div className="space-y-5">
      <section className="rounded-lg border border-slate-200 bg-white">
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-200 px-5 py-4">
          <div className="space-y-1">
            <h2 className="text-base font-semibold text-slate-900">Журнал действий и ошибок</h2>
            <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500">
              <span>
                Файл на диске: <code className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[11px] text-slate-700">{logFilePath}</code>
              </span>
              <span aria-hidden="true">·</span>
              <span className="font-mono tabular-nums">Показано: {entries.length} из {total}</span>
              {errorCount > 0 && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono font-medium tabular-nums text-red-700">Ошибок: {errorCount}</span>
                </>
              )}
              {warnCount > 0 && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono font-medium tabular-nums text-amber-700">Предупреждений: {warnCount}</span>
                </>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <label className="inline-flex items-center gap-1.5 text-xs text-slate-600 cursor-pointer mr-1">
              <input
                type="checkbox"
                checked={autoRefresh}
                onChange={(e) => setAutoRefresh(e.target.checked)}
                className="h-3.5 w-3.5 rounded border-slate-300 text-blue-700 focus:ring-blue-600"
              />
              Автообновление
            </label>

            <button
              type="button"
              onClick={() => void loadLogs()}
              className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              Обновить
            </button>

            <button
              type="button"
              disabled={entries.length === 0}
              onClick={() => void handleCopyVisible()}
              className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-40 cursor-pointer"
            >
              <Copy className="h-3.5 w-3.5" />
              {copied ? 'Скопировано' : 'Копировать'}
            </button>

            <a
              href="/api/logs/export?format=txt"
              download
              className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
            >
              <Download className="h-3.5 w-3.5" />
              Скачать .txt
            </a>

            <a
              href="/api/logs/export?format=jsonl"
              download
              className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
            >
              <Download className="h-3.5 w-3.5" />
              .jsonl
            </a>

            {confirmClear ? (
              <div className="inline-flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => void handleClear()}
                  className="rounded-md bg-red-700 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-red-800 cursor-pointer"
                >
                  Да, очистить
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmClear(false)}
                  className="rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
                >
                  Отмена
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setConfirmClear(true)}
                className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-600 hover:border-red-200 hover:text-red-700 cursor-pointer"
              >
                <Trash2 className="h-3.5 w-3.5" />
                Очистить
              </button>
            )}
          </div>
        </div>

        {/* Filter Bar */}
        <div className="flex flex-wrap items-center gap-3 border-b border-slate-200 bg-slate-50/70 px-5 py-3">
          <div className="relative flex-1 min-w-[220px]">
            <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-slate-400" />
            <input
              type="text"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="Поиск по действию, тексту или ответу Google/hh.ru…"
              aria-label="Поиск по журналу действий"
              className="w-full rounded-md border border-slate-300 bg-white py-1.5 pl-8 pr-3 text-xs text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none"
            />
          </div>

          <select
            aria-label="Фильтр по уровню события"
            value={level}
            onChange={(e) => setLevel(e.target.value as ActivityLogLevel | 'all')}
            className="rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-800"
          >
            <option value="all">Все уровни</option>
            <option value="error">Только ошибки</option>
            <option value="warn">Предупреждения</option>
            <option value="info">Инфо</option>
          </select>

          <select
            aria-label="Фильтр по категории"
            value={category}
            onChange={(e) => setCategory(e.target.value as ActivityLogCategory | 'all')}
            className="rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-800"
          >
            <option value="all">Все разделы</option>
            <option value="gemini">Gemini ИИ</option>
            <option value="hh">hh.ru</option>
            <option value="job">Задачи</option>
            <option value="workspace">База</option>
            <option value="ui">Интерфейс</option>
            <option value="export">Экспорт</option>
            <option value="system">Система</option>
          </select>

          <select
            aria-label="Фильтр по источнику"
            value={source}
            onChange={(e) => setSource(e.target.value as ActivityLogSource | 'all')}
            className="rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-800"
          >
            <option value="all">Сервер + Браузер</option>
            <option value="server">Только сервер</option>
            <option value="client">Только браузер</option>
          </select>
        </div>

        {error && (
          <div role="alert" className="mx-5 mt-4 rounded-md border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-red-800">
            {error}
          </div>
        )}

        {loading ? (
          <div className="p-8 text-center text-xs text-slate-500">Загрузка журнала…</div>
        ) : entries.length === 0 ? (
          <div className="p-10 text-center text-xs text-slate-500">
            Записей по выбранным фильтрам пока нет.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50/70 text-[11px] font-medium text-slate-500">
                  <th className="py-2 pl-5 pr-2 whitespace-nowrap">Время</th>
                  <th className="px-2 py-2 whitespace-nowrap">Уровень</th>
                  <th className="px-2 py-2 whitespace-nowrap">Раздел</th>
                  <th className="px-2 py-2 whitespace-nowrap">Событие</th>
                  <th className="py-2 pl-2 pr-5">Описание</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {entries.map((entry) => {
                  const hasDetails = Boolean(entry.details && Object.keys(entry.details).length > 0);
                  const isOpen = expandedId === entry.id;
                  const levelMeta = LEVEL_STYLES[entry.level] ?? LEVEL_STYLES.info;
                  return (
                    <Fragment key={entry.id}>
                      <tr className="hover:bg-slate-50/80 transition-colors">
                        <td className="py-2.5 pl-5 pr-2 align-top font-mono text-[11px] tabular-nums text-slate-500 whitespace-nowrap">
                          {formatLocalTime(entry.ts)}
                        </td>
                        <td className="px-2 py-2.5 align-top whitespace-nowrap">
                          <span className={`inline-block rounded border px-1.5 py-0.5 font-mono text-[10px] font-medium ${levelMeta.badge}`}>
                            {levelMeta.label}
                          </span>
                        </td>
                        <td className="px-2 py-2.5 align-top whitespace-nowrap text-slate-600">
                          <span>{CATEGORY_LABELS[entry.category] ?? entry.category}</span>
                          <span className="ml-1 text-[10px] text-slate-400">
                            ({entry.source === 'server' ? 'серв' : 'брауз'})
                          </span>
                        </td>
                        <td className="px-2 py-2.5 align-top font-mono text-[11px] text-slate-700 whitespace-nowrap">
                          {entry.action}
                        </td>
                        <td className="py-2.5 pl-2 pr-5 align-top text-slate-800">
                          <div className="flex items-start gap-1.5">
                            {hasDetails ? (
                              <button
                                type="button"
                                aria-expanded={isOpen}
                                aria-label={`Подробности события ${entry.action}`}
                                onClick={() => setExpandedId(isOpen ? null : entry.id)}
                                className="mt-0.5 rounded p-0.5 text-slate-400 hover:bg-slate-200/70 hover:text-slate-700 shrink-0 cursor-pointer"
                              >
                                {isOpen ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                              </button>
                            ) : (
                              <span className="w-4 shrink-0" aria-hidden="true" />
                            )}
                            <span className="leading-relaxed break-words">{entry.message}</span>
                          </div>
                        </td>
                      </tr>
                      {isOpen && hasDetails && (
                        <tr className="bg-slate-50/80">
                          <td colSpan={5} className="px-6 py-3">
                            <pre className="overflow-x-auto rounded border border-slate-200 bg-white p-3 font-mono text-[11px] leading-relaxed text-slate-700">
                              {JSON.stringify(entry.details, null, 2)}
                            </pre>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
