import { useEffect, useState } from 'react';
import { Activity, AlertTriangle, CheckCircle2, ExternalLink, RotateCcw } from 'lucide-react';
import { AI_MODEL_OPTIONS, getAiModelOption, getProviderForModel } from '../shared/constants';
import type {
  AiProvider,
  AllowedGeminiModel,
  AnalysisEstimate,
  GeminiModelHealth,
  GeminiUsageSnapshot,
} from '../shared/types';

interface GeminiBudgetPanelProps {
  usage: GeminiUsageSnapshot | null;
  estimate: AnalysisEstimate | null;
  selectedProvider: AiProvider;
  selectedModel: AllowedGeminiModel;
  batchSize: number;
  geminiConfigured: boolean;
  groqConfigured: boolean;
  isBusy: boolean;
  isFullReanalyzeEstimate?: boolean;
  probingModel: AllowedGeminiModel | null;
  probeFeedback: { ok: boolean; message: string } | null;
  onSelectModel: (model: AllowedGeminiModel) => void;
  onChangeBatchSize: (size: number) => void;
  onProbeModel: (model: AllowedGeminiModel) => Promise<void>;
  onUpdateLimit: (model: AllowedGeminiModel, dailyLimit: number) => Promise<void>;
  onResetUsage: () => Promise<void>;
  onStartCappedAnalyze: (maxRequests: number) => Promise<void>;
}

function formatTimeShort(iso?: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
}

function renderStatusLabel(status: GeminiModelHealth, lastCheckedAt?: string) {
  const timeSuffix = lastCheckedAt ? ` · ${formatTimeShort(lastCheckedAt)}` : '';
  switch (status) {
    case 'ok':
      return <span className="font-medium text-emerald-700">Доступна{timeSuffix}</span>;
    case 'quota_exhausted':
      return <span className="font-medium text-red-700">Лимит исчерпан (429){timeSuffix}</span>;
    case 'rate_limited':
      return <span className="font-medium text-amber-700">Минутный лимит (429){timeSuffix}</span>;
    case 'error':
      return <span className="font-medium text-red-700">Ошибка{timeSuffix}</span>;
    default:
      return <span className="text-slate-500">Не проверялась сегодня</span>;
  }
}

export function GeminiBudgetPanel({
  usage,
  estimate,
  selectedProvider,
  selectedModel,
  batchSize,
  geminiConfigured,
  groqConfigured,
  isBusy,
  isFullReanalyzeEstimate = false,
  probingModel,
  probeFeedback,
  onSelectModel,
  onChangeBatchSize,
  onProbeModel,
  onUpdateLimit,
  onResetUsage,
  onStartCappedAnalyze,
}: GeminiBudgetPanelProps) {
  const [limitDrafts, setLimitDrafts] = useState<Record<AllowedGeminiModel, string>>(() =>
    Object.fromEntries(
      AI_MODEL_OPTIONS.map((m) => [m.id, String(m.defaultDailyLimit)]),
    ) as Record<AllowedGeminiModel, string>,
  );

  useEffect(() => {
    if (!usage) return;
    const next = {} as Record<AllowedGeminiModel, string>;
    for (const opt of AI_MODEL_OPTIONS) {
      next[opt.id] = String(usage.models[opt.id]?.dailyLimit ?? opt.defaultDailyLimit);
    }
    setLimitDrafts(next);
  }, [usage]);

  if (!usage) return null;

  const providerOptions = AI_MODEL_OPTIONS.filter((m) => m.provider === selectedProvider);
  const activeKeyConfigured = selectedProvider === 'groq' ? groqConfigured : geminiConfigured;
  const providerDisplayName = selectedProvider === 'groq' ? 'Groq' : 'Gemini';

  const alternativeModel = AI_MODEL_OPTIONS.find((opt) => {
    if (opt.id === selectedModel) return false;
    const keyReady = opt.provider === 'groq' ? groqConfigured : geminiConfigured;
    if (!keyReady) return false;
    const stat = usage.models[opt.id];
    if (!stat || stat.lastStatus === 'quota_exhausted') return false;
    return !estimate || stat.remainingEstimate >= estimate.requiredRequests;
  });

  async function commitLimit(model: AllowedGeminiModel) {
    const fallbackLimit = getAiModelOption(model).defaultDailyLimit;
    const raw = Number(limitDrafts[model]);
    if (!Number.isFinite(raw) || raw < 0) {
      setLimitDrafts((prev) => ({
        ...prev,
        [model]: String(usage?.models[model]?.dailyLimit ?? fallbackLimit),
      }));
      return;
    }
    const clamped = Math.min(100000, Math.round(raw));
    if (clamped !== usage?.models[model]?.dailyLimit) {
      await onUpdateLimit(model, clamped);
    }
  }

  return (
    <div className="border-t border-slate-100 px-5 py-4 space-y-3.5 bg-slate-50/40">
      {/* Missing provider key hint */}
      {!activeKeyConfigured && (
        <div
          role="status"
          className="rounded-md border border-amber-300 bg-amber-50/80 px-3.5 py-2.5 text-xs text-amber-950"
        >
          {selectedProvider === 'groq' ? (
            <p className="leading-relaxed">
              Ключ <span className="font-mono font-semibold">GROQ_API_KEY</span> пока не задан на сервере.
              Выпустите бесплатный ключ на{' '}
              <a
                href="https://console.groq.com/keys"
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-0.5 font-medium text-blue-700 underline hover:text-blue-900"
              >
                console.groq.com/keys
                <ExternalLink className="h-3 w-3" />
              </a>
              , добавьте его как секрет <span className="font-mono">GROQ_API_KEY</span> в{' '}
              <strong>Settings → Secrets</strong> (или в <span className="font-mono">.env</span>) и
              перезапустите сервер.
            </p>
          ) : (
            <p className="leading-relaxed">
              Ключ <span className="font-mono font-semibold">GEMINI_API_KEY</span> не задан на сервере.
              Добавьте его в панель <strong>Settings → Secrets</strong> (или в{' '}
              <span className="font-mono">.env</span>) или переключите провайдера на <strong>Groq API</strong>.
            </p>
          )}
        </div>
      )}

      {/* Pre-flight estimate bar (0 API calls) */}
      {estimate && estimate.totalTarget > 0 && (
        <div
          role={estimate.willExceedLimit ? 'alert' : 'status'}
          className={`rounded-md border px-3.5 py-2.5 text-xs ${
            estimate.willExceedLimit
              ? 'border-amber-300 bg-amber-50/80 text-amber-950'
              : 'border-emerald-200 bg-emerald-50/60 text-emerald-950'
          }`}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-start gap-2 min-w-0">
              {estimate.willExceedLimit ? (
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" />
              ) : (
                <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-700" />
              )}
              <div className="space-y-1">
                <p className="font-medium leading-snug">
                  {isFullReanalyzeEstimate ? 'Переразбор всех вакансий' : 'Предстоящий запуск'} ({providerDisplayName} · {selectedModel}): потребуется{' '}
                  <span className="font-mono tabular-nums font-semibold">
                    {estimate.requiredRequests}
                  </span>{' '}
                  {estimate.requiredRequests === 1
                    ? 'запрос'
                    : estimate.requiredRequests >= 2 && estimate.requiredRequests <= 4
                      ? 'запроса'
                      : 'запросов'}
                  {estimate.cachedCount > 0 && (
                    <span className="font-normal">
                      {' '}
                      (ещё {estimate.cachedCount} из кэша — бесплатно)
                    </span>
                  )}
                  {estimate.estimatedInputTokens > 0 && (
                    <span className="font-normal text-slate-600">
                      {' '}
                      · ≈ {(estimate.estimatedInputTokens / 1000).toFixed(1)} тыс. входных токенов
                    </span>
                  )}
                  .
                </p>

                {selectedProvider === 'groq' && batchSize > 3 && estimate.requiredRequests > 0 && (
                  <p className="text-[11px] leading-relaxed text-slate-700">
                    На бесплатном тарифе Groq лимит ~8 000 токенов/мин — пакеты автоматически
                    ограничиваются по объёму текста (до 14 000 симв. на запрос), чтобы не упираться в
                    минутный потолок.
                  </p>
                )}

                {estimate.willExceedLimit ? (
                  <p className="leading-relaxed text-amber-900">
                    {estimate.modelStatus === 'quota_exhausted'
                      ? `Для ${selectedModel} уже зафиксировано исчерпание дневного лимита (429). Чтобы не тратить время впустую, переключитесь на другую модель или продолжите после сброса квоты.`
                      : `По вашему расчётному лимиту у ${selectedModel} осталось ≈ ${estimate.remainingEstimate} запр. (не хватает ${estimate.shortfallRequests}). Чтобы не потратить остаток частично, можно увеличить пакет, сменить модель или ограничить запуск.`}
                  </p>
                ) : estimate.requiredRequests === 0 ? (
                  <p className="text-emerald-800">
                    Все выбранные вакансии уже есть в локальном кэше — разбор пройдёт мгновенно без расхода запросов.
                  </p>
                ) : (
                  <p className="text-emerald-800">
                    Расчётный остаток {selectedModel} (≈ {estimate.remainingEstimate} запр.) покрывает этот запуск.
                  </p>
                )}
              </div>
            </div>

            {estimate.willExceedLimit && (
              <div className="flex flex-wrap items-center gap-2 shrink-0">
                {estimate.modelStatus !== 'quota_exhausted' && estimate.remainingEstimate > 0 && (
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => void onStartCappedAnalyze(estimate.remainingEstimate)}
                    className="rounded-md bg-amber-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-amber-950 disabled:opacity-50 whitespace-nowrap cursor-pointer"
                  >
                    Разобрать в пределах остатка ({estimate.remainingEstimate} запр.)
                  </button>
                )}
                {alternativeModel && (
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => onSelectModel(alternativeModel.id)}
                    className="rounded-md border border-amber-400 bg-white px-2.5 py-1.5 text-xs font-medium text-amber-950 hover:bg-amber-100/60 whitespace-nowrap cursor-pointer"
                  >
                    Переключить на {alternativeModel.shortLabel}
                  </button>
                )}
                {selectedProvider === 'gemini' && batchSize < 12 && (
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => onChangeBatchSize(12)}
                    className="rounded-md border border-amber-400 bg-white px-2.5 py-1.5 text-xs font-medium text-amber-950 hover:bg-amber-100/60 whitespace-nowrap cursor-pointer"
                  >
                    Пакет по 12 вак.
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Per-model status & quota cards for active provider */}
      <div
        className={`grid grid-cols-1 gap-3 ${
          providerOptions.length >= 3 ? 'md:grid-cols-3' : 'md:grid-cols-2'
        }`}
      >
        {providerOptions.map((opt) => {
          const model = opt.id;
          const stat = usage.models[model];
          if (!stat) return null;
          const isSelected = model === selectedModel;
          const isProbing = probingModel === model;
          const modelKeyConfigured =
            getProviderForModel(model) === 'groq' ? groqConfigured : geminiConfigured;
          const remainingClass =
            stat.lastStatus === 'quota_exhausted' || stat.remainingEstimate === 0
              ? 'text-red-700 font-semibold'
              : stat.remainingEstimate <= 3
                ? 'text-amber-700 font-semibold'
                : 'text-emerald-700 font-semibold';

          return (
            <div
              key={model}
              className={`rounded-md border p-3 transition-colors ${
                isSelected
                  ? 'border-blue-300 bg-white shadow-2xs'
                  : 'border-slate-200 bg-white/70 hover:border-slate-300'
              }`}
            >
              <div className="flex flex-wrap items-start justify-between gap-2">
                <button
                  type="button"
                  onClick={() => onSelectModel(model)}
                  className="text-left min-w-0 cursor-pointer"
                >
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-xs font-semibold text-slate-900 break-all">
                      {opt.shortLabel}
                    </span>
                    {isSelected && (
                      <span className="text-[11px] font-medium text-blue-700 shrink-0">· выбрана</span>
                    )}
                  </div>
                  <div className="mt-0.5 text-[11px] text-slate-500">{opt.subtitle}</div>
                </button>

                <button
                  type="button"
                  disabled={!modelKeyConfigured || isBusy || probingModel !== null}
                  onClick={() => void onProbeModel(model)}
                  title="Отправит 1 минимальный тестовый запрос к этой модели, чтобы проверить, отвечает ли она или выдаёт лимит"
                  className="inline-flex items-center gap-1 rounded border border-slate-300 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-40 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <Activity className={`h-3 w-3 ${isProbing ? 'animate-pulse text-blue-600' : ''}`} />
                  {isProbing ? 'Проверка…' : 'Проверить (1 запр.)'}
                </button>
              </div>

              <div className="mt-2.5 flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5 border-t border-slate-100 pt-2 text-[11px]">
                <div>{renderStatusLabel(stat.lastStatus, stat.lastCheckedAt)}</div>

                <div className="flex flex-wrap items-center gap-2.5 text-slate-600">
                  <span className="font-mono tabular-nums">
                    Сегодня: <strong className="text-slate-900">{stat.requestsToday}</strong>
                  </span>
                  <label className="inline-flex items-center gap-1">
                    <span>Лимит/день:</span>
                    <input
                      type="number"
                      min={0}
                      max={100000}
                      aria-label={`Дневной лимит запросов для ${model}`}
                      value={limitDrafts[model] ?? String(opt.defaultDailyLimit)}
                      onChange={(e) =>
                        setLimitDrafts((prev) => ({ ...prev, [model]: e.target.value }))
                      }
                      onBlur={() => void commitLimit(model)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.currentTarget.blur();
                        }
                      }}
                      className="w-14 rounded border border-slate-300 bg-white px-1.5 py-0.5 font-mono text-[11px] tabular-nums text-slate-900 focus:border-blue-600 focus:outline-none"
                    />
                  </label>
                  <span className={`font-mono tabular-nums ${remainingClass}`}>
                    Осталось ≈ {stat.remainingEstimate}
                  </span>
                </div>
              </div>

              {stat.lastError && stat.lastStatus !== 'ok' && (
                <p className="mt-1.5 text-[11px] leading-snug text-red-700 line-clamp-2" title={stat.lastError}>
                  {stat.lastError}
                </p>
              )}
            </div>
          );
        })}
      </div>

      {probeFeedback && (
        <p
          role="status"
          className={`text-xs ${probeFeedback.ok ? 'text-emerald-700' : 'text-red-700'}`}
        >
          {probeFeedback.message}
        </p>
      )}

      {/* Honest disclaimer + provider limits link + counter reset */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500">
        {selectedProvider === 'groq' ? (
          <p className="leading-relaxed">
            Groq на бесплатном тарифе обычно ограничивает поток на уровне ~8 000 токенов/мин и 100–1 000
            запросов/день (используйте пакеты по 1–2 вакансии с паузой 15 сек). Точные лимиты вашего аккаунта:{' '}
            <a
              href="https://console.groq.com/settings/limits"
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-0.5 font-medium text-blue-700 hover:underline"
            >
              Groq Console Limits
              <ExternalLink className="h-3 w-3" />
            </a>
            .
          </p>
        ) : (
          <p className="leading-relaxed">
            Google Gemini API не отдаёт точный остаток квоты по запросу — приложение считает все
            отправленные запросы (включая неудавшиеся, сброс в 00:00 PT / тихоокеанское время, текущая
            дата: {usage.usageDateUtc} PT) и фиксирует ответы 429. Точный остаток по аккаунту:{' '}
            <a
              href="https://aistudio.google.com/usage"
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-0.5 font-medium text-blue-700 hover:underline"
            >
              Google AI Studio
              <ExternalLink className="h-3 w-3" />
            </a>
            .
          </p>
        )}

        <button
          type="button"
          onClick={() => void onResetUsage()}
          className="inline-flex items-center gap-1 text-[11px] font-medium text-slate-600 hover:text-slate-900 whitespace-nowrap shrink-0 cursor-pointer"
        >
          <RotateCcw className="h-3 w-3" />
          Сбросить счётчик за сегодня
        </button>
      </div>
    </div>
  );
}
