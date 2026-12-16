import { Fragment, useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Columns2,
  Database,
  ExternalLink,
  FileText,
  Link2,
  List,
  Play,
  RefreshCw,
  Search,
  Trash2,
} from 'lucide-react';
import {
  fetchAnalysisEstimate,
  fetchHhAreasApi,
  fetchHhSuggestionsApi,
} from '../lib/api';
import { logClientAction } from '../lib/clientLogger';
import {
  AI_MODEL_OPTIONS,
  HH_EXPERIENCE_OPTIONS,
  KEYWORD_GROUP_LABELS,
  MAX_DESCRIPTION_CHARS,
  REQUIREMENT_LEVEL_LABELS,
  getProviderForModel,
} from '../shared/constants';
import type {
  ActiveJobState,
  AiProvider,
  AllowedGeminiModel,
  AnalysisEstimate,
  AnalyticsSummary,
  AnalyzeRequestPayload,
  CollectRequestPayload,
  GeminiUsageSnapshot,
  HhAreaNode,
  HhSuggestion,
  ManualVacancyPayload,
  Vacancy,
} from '../shared/types';
import { GeminiBudgetPanel } from './GeminiBudgetPanel';
import { RegionTreePicker } from './RegionTreePicker';
import { SimilarComparisonTable } from './SimilarComparisonTable';

type CollectTab = 'search' | 'urls' | 'manual';
type VacanciesListView = 'all' | 'compare';

interface CollectorViewProps {
  vacancies: Vacancy[];
  analytics: AnalyticsSummary;
  activeJob: ActiveJobState | null;
  aiCacheCount: number;
  geminiConfigured: boolean;
  groqConfigured: boolean;
  geminiModel: string;
  geminiUsage: GeminiUsageSnapshot | null;
  onStartCollect: (payload: CollectRequestPayload) => Promise<void>;
  onAddManual: (payload: ManualVacancyPayload) => Promise<void>;
  onDeleteVacancy: (id: string) => Promise<void>;
  onClearVacancies: () => Promise<void>;
  onLoadDemo: () => Promise<void>;
  onStartAnalyze: (payload: AnalyzeRequestPayload) => Promise<void>;
  onClearCache: () => Promise<void>;
  onProbeGeminiModel: (model: AllowedGeminiModel) => Promise<{ ok: boolean; message: string }>;
  onUpdateGeminiLimit: (model: AllowedGeminiModel, dailyLimit: number) => Promise<void>;
  onResetGeminiUsage: () => Promise<void>;
}

const SOURCE_LABELS: Record<Vacancy['source'], string> = {
  hh_search: 'Поиск hh.ru',
  hh_url: 'По ссылке',
  hh_similar: 'Похожая hh.ru',
  manual: 'Ручной ввод',
  demo: 'Демо-пример',
};

export function CollectorView({
  vacancies,
  analytics,
  activeJob,
  aiCacheCount,
  geminiConfigured,
  groqConfigured,
  geminiModel,
  geminiUsage,
  onStartCollect,
  onAddManual,
  onDeleteVacancy,
  onClearVacancies,
  onLoadDemo,
  onStartAnalyze,
  onClearCache,
  onProbeGeminiModel,
  onUpdateGeminiLimit,
  onResetGeminiUsage,
}: CollectorViewProps) {
  const [tab, setTab] = useState<CollectTab>('search');
  const [formError, setFormError] = useState<string | null>(null);
  const [formSuccess, setFormSuccess] = useState<string | null>(null);

  // Search form
  const [query, setQuery] = useState('');
  const [selectedAreas, setSelectedAreas] = useState<string[]>(['1']);
  const [areasTree, setAreasTree] = useState<HhAreaNode[]>([]);
  const [areasLoading, setAreasLoading] = useState(false);
  const [experience, setExperience] = useState('between3And6');
  const [limit, setLimit] = useState(15);
  const [includeSimilar, setIncludeSimilar] = useState(false);
  const [similarLimit, setSimilarLimit] = useState(10);

  // Live hh.ru autocomplete suggestions
  const [suggestions, setSuggestions] = useState<HhSuggestion[]>([]);
  const [suggestOpen, setSuggestOpen] = useState(false);
  const [suggestLoading, setSuggestLoading] = useState(false);
  const [activeSuggestIndex, setActiveSuggestIndex] = useState(-1);
  const suggestBoxRef = useRef<HTMLDivElement | null>(null);
  const skipNextSuggestRef = useRef(false);

  // URLs form
  const [urlsText, setUrlsText] = useState('');
  const [urlsIncludeSimilar, setUrlsIncludeSimilar] = useState(false);
  const [urlsSimilarLimit, setUrlsSimilarLimit] = useState(6);

  // Manual form
  const [manualTitle, setManualTitle] = useState('');
  const [manualCompany, setManualCompany] = useState('');
  const [manualArea, setManualArea] = useState('Москва');
  const [manualExperience, setManualExperience] = useState('От 3 до 6 лет');
  const [manualUrl, setManualUrl] = useState('');
  const [manualSkills, setManualSkills] = useState('');
  const [manualDescription, setManualDescription] = useState('');

  // AI batch config & pre-flight budget (Gemini + Groq)
  const initialModelOption = AI_MODEL_OPTIONS.find((m) => m.id === geminiModel) ?? AI_MODEL_OPTIONS[0];
  const [selectedModel, setSelectedModel] = useState<AllowedGeminiModel>(initialModelOption.id);
  const [batchSize, setBatchSize] = useState(initialModelOption.recommendedBatchSize);
  const [delaySec, setDelaySec] = useState(initialModelOption.recommendedDelaySec);
  const [estimate, setEstimate] = useState<AnalysisEstimate | null>(null);
  const [probingModel, setProbingModel] = useState<AllowedGeminiModel | null>(null);
  const [probeFeedback, setProbeFeedback] = useState<{ ok: boolean; message: string } | null>(null);

  const selectedProvider: AiProvider = getProviderForModel(selectedModel);
  const providerModels = useMemo(
    () => AI_MODEL_OPTIONS.filter((m) => m.provider === selectedProvider),
    [selectedProvider],
  );

  function handleSelectModel(nextModel: AllowedGeminiModel) {
    const prevProvider = getProviderForModel(selectedModel);
    const nextOption = AI_MODEL_OPTIONS.find((m) => m.id === nextModel) ?? AI_MODEL_OPTIONS[0];
    setSelectedModel(nextModel);
    setProbeFeedback(null);
    if (prevProvider !== nextOption.provider) {
      setBatchSize(nextOption.recommendedBatchSize);
      setDelaySec(nextOption.recommendedDelaySec);
    }
    logClientAction('ui.gemini.model.change', `Выбрана модель ИИ (${nextOption.provider}): ${nextModel}.`, {
      category: 'gemini',
      details: { provider: nextOption.provider, model: nextModel },
    });
  }

  function handleSelectProvider(nextProvider: AiProvider) {
    if (nextProvider === selectedProvider) return;
    const defaultOpt = AI_MODEL_OPTIONS.find((m) => m.provider === nextProvider) ?? AI_MODEL_OPTIONS[0];
    handleSelectModel(defaultOpt.id);
  }

  // Collected vacancies table controls
  const [vacanciesView, setVacanciesView] = useState<VacanciesListView>('all');
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const [pendingCollectPayload, setPendingCollectPayload] = useState<CollectRequestPayload | null>(null);

  const isBusy = Boolean(activeJob && (activeJob.status === 'running' || activeJob.status === 'stopping'));
  const pendingOrFailedCount = analytics.pendingVacancies + analytics.failedVacancies;

  const { primaryCount, similarCount } = useMemo(() => {
    let primary = 0;
    let similar = 0;
    for (const v of vacancies) {
      if (v.source === 'hh_similar') similar += 1;
      else primary += 1;
    }
    return { primaryCount: primary, similarCount: similar };
  }, [vacancies]);

  // Load hierarchical hh.ru areas tree once
  useEffect(() => {
    let cancelled = false;
    setAreasLoading(true);
    fetchHhAreasApi()
      .then((res) => {
        if (!cancelled && Array.isArray(res.areas)) {
          setAreasTree(res.areas);
        }
      })
      .catch(() => {
        // Fallback tree inside RegionTreePicker handles offline mode
      })
      .finally(() => {
        if (!cancelled) setAreasLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Debounced live hh.ru search suggestions
  useEffect(() => {
    const trimmed = query.trim();
    if (skipNextSuggestRef.current) {
      skipNextSuggestRef.current = false;
      return;
    }
    if (trimmed.length < 2) {
      setSuggestions([]);
      setSuggestOpen(false);
      setActiveSuggestIndex(-1);
      return;
    }

    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      setSuggestLoading(true);
      fetchHhSuggestionsApi(trimmed, controller.signal)
        .then((res) => {
          const items = Array.isArray(res.items) ? res.items : [];
          setSuggestions(items);
          setSuggestOpen(items.length > 0);
          setActiveSuggestIndex(-1);
        })
        .catch(() => {
          if (!controller.signal.aborted) {
            setSuggestions([]);
            setSuggestOpen(false);
          }
        })
        .finally(() => {
          if (!controller.signal.aborted) {
            setSuggestLoading(false);
          }
        });
    }, 220);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [query]);

  // Close suggestions dropdown on outside click
  useEffect(() => {
    if (!suggestOpen) return;
    function handleOutside(e: MouseEvent) {
      if (suggestBoxRef.current && !suggestBoxRef.current.contains(e.target as Node)) {
        setSuggestOpen(false);
      }
    }
    document.addEventListener('mousedown', handleOutside);
    return () => document.removeEventListener('mousedown', handleOutside);
  }, [suggestOpen]);

  function applySuggestion(text: string) {
    skipNextSuggestRef.current = true;
    setQuery(text);
    setSuggestOpen(false);
    setActiveSuggestIndex(-1);
    logClientAction('ui.hh.suggest.pick', `Выбрана подсказка поиска hh.ru: «${text}».`, {
      category: 'hh',
      details: { query: text },
    });
  }

  function handleQueryKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (!suggestOpen || suggestions.length === 0) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveSuggestIndex((prev) => (prev + 1) % suggestions.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveSuggestIndex((prev) => (prev <= 0 ? suggestions.length - 1 : prev - 1));
    } else if (e.key === 'Enter' && activeSuggestIndex >= 0 && suggestions[activeSuggestIndex]) {
      e.preventDefault();
      applySuggestion(suggestions[activeSuggestIndex].text);
    } else if (e.key === 'Escape') {
      setSuggestOpen(false);
      setActiveSuggestIndex(-1);
    }
  }

  useEffect(() => {
    let cancelled = false;
    if (pendingOrFailedCount === 0) {
      setEstimate(null);
      return;
    }
    fetchAnalysisEstimate({
      onlyFailedOrPending: true,
      batchSize,
      model: selectedModel,
    })
      .then((res) => {
        if (!cancelled) setEstimate(res.estimate);
      })
      .catch(() => {
        if (!cancelled) setEstimate(null);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedModel, batchSize, pendingOrFailedCount, aiCacheCount, geminiUsage, vacancies.length]);

  async function handleProbeModel(model: AllowedGeminiModel) {
    setProbingModel(model);
    setProbeFeedback(null);
    try {
      const res = await onProbeGeminiModel(model);
      setProbeFeedback(res);
    } catch (err) {
      setProbeFeedback({
        ok: false,
        message: err instanceof Error ? err.message : 'Не удалось проверить доступность модели.',
      });
    } finally {
      setProbingModel(null);
    }
  }

  async function executeCollect(payload: CollectRequestPayload) {
    setFormError(null);
    setFormSuccess(null);
    setPendingCollectPayload(null);
    try {
      await onStartCollect(payload);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Не удалось запустить сбор.');
    }
  }

  async function handleSearchSubmit(e: FormEvent) {
    e.preventDefault();
    setFormError(null);
    setFormSuccess(null);
    setSuggestOpen(false);
    if (!query.trim()) {
      setFormError('Введите поисковый запрос, например: «Frontend разработчик» или «Аналитик данных».');
      return;
    }
    const payload: CollectRequestPayload = {
      mode: 'search',
      query: query.trim(),
      areas: selectedAreas,
      experience,
      limit: Math.max(1, Math.min(50, limit || 10)),
      includeSimilar,
      similarLimit: includeSimilar ? Math.max(1, Math.min(50, similarLimit || 10)) : 0,
    };
    if (vacancies.length > 0) {
      setPendingCollectPayload(payload);
      return;
    }
    await executeCollect(payload);
  }

  async function handleUrlsSubmit(e: FormEvent) {
    e.preventDefault();
    setFormError(null);
    setFormSuccess(null);
    const urls = urlsText
      .split(/[\s,;]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (urls.length === 0) {
      setFormError('Вставьте хотя бы одну ссылку формата https://hh.ru/vacancy/123456 или ID вакансии.');
      return;
    }
    const payload: CollectRequestPayload = {
      mode: 'urls',
      urls,
      areas: selectedAreas,
      includeSimilar: urlsIncludeSimilar,
      similarLimit: urlsIncludeSimilar ? Math.max(1, Math.min(50, urlsSimilarLimit || 6)) : 0,
    };
    if (vacancies.length > 0) {
      setPendingCollectPayload(payload);
      return;
    }
    await executeCollect(payload);
  }

  async function handleManualSubmit(e: FormEvent) {
    e.preventDefault();
    setFormError(null);
    setFormSuccess(null);

    if (!manualTitle.trim()) {
      setFormError('Укажите название должности.');
      return;
    }
    if (manualDescription.trim().length < 20) {
      setFormError('Вставьте полное описание вакансии (минимум 20 символов).');
      return;
    }

    const keySkills = manualSkills
      .split(/[\n,;]+/)
      .map((s) => s.trim())
      .filter(Boolean);

    try {
      await onAddManual({
        title: manualTitle.trim(),
        company: manualCompany.trim() || undefined,
        area: manualArea.trim() || undefined,
        experience: manualExperience.trim() || undefined,
        url: manualUrl.trim() || undefined,
        description: manualDescription.trim(),
        keySkills,
      });
      setManualTitle('');
      setManualCompany('');
      setManualUrl('');
      setManualSkills('');
      setManualDescription('');
      setFormSuccess('Вакансия добавлена в список и сохранена локально.');
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Не удалось добавить вакансию.');
    }
  }

  return (
    <div className="space-y-8">
      {/* Collector Panel */}
      <section className="rounded-lg border border-slate-200 bg-white">
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-200 px-5 py-3.5">
          <div>
            <h2 className="text-base font-semibold text-slate-900">Добавление вакансий</h2>
            <p className="mt-0.5 text-xs text-slate-500">
              Собирайте с hh.ru по параметрам, загружайте по ссылкам или вставляйте текст вручную.
            </p>
          </div>

          <div
            role="tablist"
            aria-label="Способ добавления вакансий"
            className="inline-flex items-center gap-1 rounded-md bg-slate-100 p-1"
          >
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'search'}
              onClick={() => {
                setTab('search');
                setFormError(null);
                setFormSuccess(null);
              }}
              className={`inline-flex items-center gap-1.5 rounded px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                tab === 'search'
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <Search className="h-3.5 w-3.5" />
              Поиск hh.ru
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'urls'}
              onClick={() => {
                setTab('urls');
                setFormError(null);
                setFormSuccess(null);
              }}
              className={`inline-flex items-center gap-1.5 rounded px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                tab === 'urls'
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <Link2 className="h-3.5 w-3.5" />
              По ссылкам
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'manual'}
              onClick={() => {
                setTab('manual');
                setFormError(null);
                setFormSuccess(null);
              }}
              className={`inline-flex items-center gap-1.5 rounded px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                tab === 'manual'
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <FileText className="h-3.5 w-3.5" />
              Ручной ввод
            </button>
          </div>
        </div>

        <div className="p-5">
          {formError && (
            <div role="alert" className="mb-4 rounded-md border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-red-800">
              {formError}
            </div>
          )}
          {formSuccess && (
            <div role="status" className="mb-4 rounded-md border border-emerald-200 bg-emerald-50 px-3.5 py-2.5 text-xs text-emerald-800">
              {formSuccess}
            </div>
          )}
          {pendingCollectPayload && (
            <div
              role="region"
              aria-label="Подтверждение режима нового сбора"
              className="mb-4 rounded-md border border-blue-200 bg-blue-50/80 px-4 py-3 text-xs text-slate-900"
            >
              <p className="font-medium">
                В рабочей области уже есть {vacancies.length} вакансий. Что сделать перед новым сбором?
              </p>
              <div className="mt-2.5 flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => void executeCollect({ ...pendingCollectPayload, replaceExisting: true })}
                  className="rounded-md bg-blue-700 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-800 disabled:opacity-50 whitespace-nowrap cursor-pointer"
                >
                  Заменить текущую выборку
                </button>
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => void executeCollect({ ...pendingCollectPayload, replaceExisting: false })}
                  className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-800 hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap cursor-pointer"
                >
                  Добавить к текущей выборке
                </button>
                <button
                  type="button"
                  onClick={() => setPendingCollectPayload(null)}
                  className="rounded-md px-2.5 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-200/60 whitespace-nowrap cursor-pointer"
                >
                  Отмена
                </button>
              </div>
            </div>
          )}

          {tab === 'search' && (
            <form onSubmit={handleSearchSubmit} className="space-y-4">
              <div className="grid grid-cols-1 gap-4 md:grid-cols-12">
                <div ref={suggestBoxRef} className="relative md:col-span-5">
                  <div className="flex items-center justify-between">
                    <label htmlFor="hh-query" className="block text-xs font-medium text-slate-700">
                      Поисковый запрос
                    </label>
                    {suggestLoading && (
                      <span className="text-[11px] text-slate-400">подсказки hh.ru…</span>
                    )}
                  </div>
                  <input
                    id="hh-query"
                    type="text"
                    role="combobox"
                    aria-autocomplete="list"
                    aria-expanded={suggestOpen && suggestions.length > 0}
                    aria-controls="hh-query-suggestions"
                    autoComplete="off"
                    value={query}
                    onFocus={() => {
                      if (suggestions.length > 0) setSuggestOpen(true);
                    }}
                    onChange={(e) => setQuery(e.target.value)}
                    onKeyDown={handleQueryKeyDown}
                    placeholder="Начните вводить, например: Frontend или Python…"
                    className="mt-1.5 w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/20"
                  />

                  {suggestOpen && suggestions.length > 0 && (
                    <ul
                      id="hh-query-suggestions"
                      role="listbox"
                      aria-label="Подсказки реальных вакансий и запросов hh.ru"
                      className="absolute left-0 right-0 z-30 mt-1 max-h-64 overflow-y-auto rounded-md border border-slate-200 bg-white py-1 shadow-lg"
                    >
                      {suggestions.map((item, idx) => {
                        const isActive = idx === activeSuggestIndex;
                        return (
                          <li
                            key={`${item.kind}-${item.text}`}
                            role="option"
                            aria-selected={isActive}
                          >
                            <button
                              type="button"
                              onMouseDown={(e) => {
                                e.preventDefault();
                                applySuggestion(item.text);
                              }}
                              onMouseEnter={() => setActiveSuggestIndex(idx)}
                              className={`flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left text-xs transition-colors cursor-pointer ${
                                isActive
                                  ? 'bg-blue-50 text-blue-900'
                                  : 'text-slate-800 hover:bg-slate-50'
                              }`}
                            >
                              <span className="truncate font-medium">{item.text}</span>
                              <span
                                className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] ${
                                  item.kind === 'position'
                                    ? 'bg-slate-100 text-slate-600'
                                    : 'bg-blue-50 text-blue-700'
                                }`}
                              >
                                {item.kind === 'position' ? 'Должность' : 'Запрос hh'}
                              </span>
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>

                <div className="md:col-span-3">
                  <span className="block text-xs font-medium text-slate-700 mb-1.5">
                    Регионы, области и города
                  </span>
                  <RegionTreePicker
                    areasTree={areasTree}
                    selectedIds={selectedAreas}
                    loading={areasLoading}
                    onChange={(nextIds) => {
                      setSelectedAreas(nextIds);
                      logClientAction('ui.hh.regions.change', `Изменён выбор регионов (${nextIds.length} шт.).`, {
                        category: 'hh',
                        details: { areaIds: nextIds },
                      });
                    }}
                  />
                </div>

                <div className="md:col-span-2">
                  <label htmlFor="hh-experience" className="block text-xs font-medium text-slate-700">
                    Опыт
                  </label>
                  <select
                    id="hh-experience"
                    value={experience}
                    onChange={(e) => setExperience(e.target.value)}
                    className="mt-1.5 w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/20"
                  >
                    {HH_EXPERIENCE_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="md:col-span-2">
                  <label htmlFor="hh-limit" className="block text-xs font-medium text-slate-700">
                    Основных вак.
                  </label>
                  <input
                    id="hh-limit"
                    type="number"
                    min={1}
                    max={50}
                    value={limit}
                    onChange={(e) => setLimit(Number(e.target.value) || 10)}
                    className="mt-1.5 w-full rounded-md border border-slate-300 bg-white px-3 py-2 font-mono text-sm tabular-nums text-slate-900 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/20"
                  />
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-4 pt-1">
                <div className="flex flex-wrap items-center gap-4">
                  <label className="inline-flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={includeSimilar}
                      onChange={(e) => setIncludeSimilar(e.target.checked)}
                      className="h-4 w-4 rounded border-slate-300 text-blue-700 focus:ring-blue-600"
                    />
                    Искать похожие вакансии (отдельный поиск на hh.ru)
                  </label>
                  {includeSimilar && (
                    <label htmlFor="hh-similar-limit" className="inline-flex items-center gap-2 text-xs text-slate-600">
                      <span>Сколько похожих собрать:</span>
                      <input
                        id="hh-similar-limit"
                        type="number"
                        min={1}
                        max={50}
                        value={similarLimit}
                        onChange={(e) => setSimilarLimit(Math.max(1, Math.min(50, Number(e.target.value) || 1)))}
                        className="w-16 rounded border border-slate-300 bg-white px-2 py-1 font-mono text-xs tabular-nums text-slate-900 focus:border-blue-600 focus:outline-none"
                      />
                    </label>
                  )}
                </div>

                <button
                  type="submit"
                  disabled={isBusy}
                  className="inline-flex items-center gap-2 rounded-md bg-blue-700 px-4 py-2 text-xs font-medium text-white hover:bg-blue-800 disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <Search className="h-3.5 w-3.5" />
                  Собрать с hh.ru
                </button>
              </div>

              <p className="text-xs text-slate-500 leading-relaxed">
                Поиск обращается к веб-выдаче hh.ru с паузами и без обхода защиты. Похожие вакансии ищутся отдельно через подборку похожих hh.ru для найденных вакансий, а все внутренние теги ключевых навыков считываются со страницы каждой вакансии.
              </p>
            </form>
          )}

          {tab === 'urls' && (
            <form onSubmit={handleUrlsSubmit} className="space-y-4">
              <div>
                <label htmlFor="hh-urls" className="block text-xs font-medium text-slate-700">
                  Ссылки на вакансии hh.ru или числовые ID (по одной на строку)
                </label>
                <textarea
                  id="hh-urls"
                  rows={4}
                  value={urlsText}
                  onChange={(e) => setUrlsText(e.target.value)}
                  placeholder={'https://hh.ru/vacancy/12345678\nhttps://spb.hh.ru/vacancy/87654321'}
                  className="mt-1.5 w-full rounded-md border border-slate-300 bg-white px-3 py-2 font-mono text-xs text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/20"
                />
              </div>

              <div className="flex flex-wrap items-center justify-between gap-4">
                <div className="flex flex-wrap items-center gap-4">
                  <label className="inline-flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={urlsIncludeSimilar}
                      onChange={(e) => setUrlsIncludeSimilar(e.target.checked)}
                      className="h-4 w-4 rounded border-slate-300 text-blue-700 focus:ring-blue-600"
                    />
                    Также найти похожие вакансии для загруженных ссылок
                  </label>
                  {urlsIncludeSimilar && (
                    <label htmlFor="hh-urls-similar-limit" className="inline-flex items-center gap-2 text-xs text-slate-600">
                      <span>Сколько похожих собрать:</span>
                      <input
                        id="hh-urls-similar-limit"
                        type="number"
                        min={1}
                        max={50}
                        value={urlsSimilarLimit}
                        onChange={(e) => setUrlsSimilarLimit(Math.max(1, Math.min(50, Number(e.target.value) || 1)))}
                        className="w-16 rounded border border-slate-300 bg-white px-2 py-1 font-mono text-xs tabular-nums text-slate-900 focus:border-blue-600 focus:outline-none"
                      />
                    </label>
                  )}
                </div>

                <button
                  type="submit"
                  disabled={isBusy}
                  className="inline-flex items-center gap-2 rounded-md bg-blue-700 px-4 py-2 text-xs font-medium text-white hover:bg-blue-800 disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <Link2 className="h-3.5 w-3.5" />
                  Загрузить по ссылкам
                </button>
              </div>
            </form>
          )}

          {tab === 'manual' && (
            <form onSubmit={handleManualSubmit} className="space-y-4">
              <div className="grid grid-cols-1 gap-4 md:grid-cols-4">
                <div className="md:col-span-2">
                  <label htmlFor="manual-title" className="block text-xs font-medium text-slate-700">
                    Название должности *
                  </label>
                  <input
                    id="manual-title"
                    type="text"
                    value={manualTitle}
                    onChange={(e) => setManualTitle(e.target.value)}
                    placeholder="Например: Senior Frontend-разработчик"
                    className="mt-1.5 w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/20"
                  />
                </div>
                <div>
                  <label htmlFor="manual-company" className="block text-xs font-medium text-slate-700">
                    Компания
                  </label>
                  <input
                    id="manual-company"
                    type="text"
                    value={manualCompany}
                    onChange={(e) => setManualCompany(e.target.value)}
                    placeholder="Необязательно"
                    className="mt-1.5 w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/20"
                  />
                </div>
                <div>
                  <label htmlFor="manual-url" className="block text-xs font-medium text-slate-700">
                    Ссылка hh.ru
                  </label>
                  <input
                    id="manual-url"
                    type="text"
                    value={manualUrl}
                    onChange={(e) => setManualUrl(e.target.value)}
                    placeholder="https://hh.ru/vacancy/..."
                    className="mt-1.5 w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/20"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
                <div>
                  <label htmlFor="manual-area" className="block text-xs font-medium text-slate-700">
                    Регион
                  </label>
                  <input
                    id="manual-area"
                    type="text"
                    value={manualArea}
                    onChange={(e) => setManualArea(e.target.value)}
                    className="mt-1.5 w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/20"
                  />
                </div>
                <div>
                  <label htmlFor="manual-exp" className="block text-xs font-medium text-slate-700">
                    Опыт работы
                  </label>
                  <input
                    id="manual-exp"
                    type="text"
                    value={manualExperience}
                    onChange={(e) => setManualExperience(e.target.value)}
                    className="mt-1.5 w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/20"
                  />
                </div>
                <div>
                  <label htmlFor="manual-skills" className="block text-xs font-medium text-slate-700">
                    Теги ключевых навыков hh.ru (через запятую)
                  </label>
                  <input
                    id="manual-skills"
                    type="text"
                    value={manualSkills}
                    onChange={(e) => setManualSkills(e.target.value)}
                    placeholder="TypeScript, React, Git, SQL"
                    className="mt-1.5 w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/20"
                  />
                </div>
              </div>

              <div>
                <label htmlFor="manual-desc" className="block text-xs font-medium text-slate-700">
                  Полное описание вакансии *
                </label>
                <textarea
                  id="manual-desc"
                  rows={5}
                  value={manualDescription}
                  onChange={(e) => setManualDescription(e.target.value)}
                  placeholder="Вставьте полный текст обязанностей, требований и блока «Будет плюсом»…"
                  className="mt-1.5 w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/20"
                />
              </div>

              <div className="flex justify-end">
                <button
                  type="submit"
                  className="inline-flex items-center gap-2 rounded-md bg-blue-700 px-4 py-2 text-xs font-medium text-white hover:bg-blue-800 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  Добавить вакансию
                </button>
              </div>
            </form>
          )}
        </div>
      </section>

      {/* AI Batch Processing Bar (Gemini & Groq) */}
      <section className="rounded-lg border border-slate-200 bg-white overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-4 px-5 py-4">
          <div className="space-y-1">
            <h2 className="text-sm font-semibold text-slate-900">
              Пакетный ИИ-разбор описаний (Gemini / Groq API)
            </h2>
            <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500">
              <span>
                Gemini:{' '}
                <strong className={geminiConfigured ? 'font-medium text-emerald-700' : 'font-medium text-amber-700'}>
                  {geminiConfigured ? 'подключён' : 'не задан'}
                </strong>
              </span>
              <span aria-hidden="true">·</span>
              <span>
                Groq:{' '}
                <strong className={groqConfigured ? 'font-medium text-emerald-700' : 'font-medium text-amber-700'}>
                  {groqConfigured ? 'подключён' : 'не задан (GROQ_API_KEY)'}
                </strong>
              </span>
              <span aria-hidden="true">·</span>
              <span className="tabular-nums">В локальном кэше: {aiCacheCount}</span>
              {aiCacheCount > 0 && (
                <button
                  type="button"
                  onClick={onClearCache}
                  className="text-xs text-slate-600 underline decoration-slate-300 hover:text-slate-900 cursor-pointer"
                >
                  очистить кэш
                </button>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <div className="inline-flex items-center gap-1.5 text-xs text-slate-600">
              <span>Провайдер:</span>
              <div
                role="group"
                aria-label="Выбор ИИ-провайдера"
                className="inline-flex items-center rounded-md border border-slate-300 bg-slate-100 p-0.5"
              >
                <button
                  type="button"
                  disabled={isBusy}
                  aria-pressed={selectedProvider === 'gemini'}
                  onClick={() => handleSelectProvider('gemini')}
                  className={`rounded px-2.5 py-1 text-xs font-medium transition-colors whitespace-nowrap cursor-pointer ${
                    selectedProvider === 'gemini'
                      ? 'bg-white text-slate-900 shadow-2xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  Google Gemini
                </button>
                <button
                  type="button"
                  disabled={isBusy}
                  aria-pressed={selectedProvider === 'groq'}
                  onClick={() => handleSelectProvider('groq')}
                  className={`rounded px-2.5 py-1 text-xs font-medium transition-colors whitespace-nowrap cursor-pointer ${
                    selectedProvider === 'groq'
                      ? 'bg-white text-slate-900 shadow-2xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  Groq API
                </button>
              </div>
            </div>

            <label className="inline-flex items-center gap-1.5 text-xs text-slate-600">
              <span>Модель:</span>
              <select
                aria-label="Модель ИИ"
                value={selectedModel}
                onChange={(e) => handleSelectModel(e.target.value as AllowedGeminiModel)}
                className="rounded border border-slate-300 bg-white px-2 py-1.5 font-mono text-xs text-slate-900"
              >
                {providerModels.map((opt) => (
                  <option key={opt.id} value={opt.id}>
                    {opt.shortLabel}
                  </option>
                ))}
              </select>
            </label>

            <label className="inline-flex items-center gap-1.5 text-xs text-slate-600">
              <span>В пакете:</span>
              <select
                aria-label="Вакансий в одном пакете"
                value={batchSize}
                onChange={(e) => setBatchSize(Number(e.target.value))}
                className="rounded border border-slate-300 bg-white px-2 py-1.5 font-mono text-xs tabular-nums"
              >
                <option value={1}>1 вак.</option>
                <option value={2}>2 вак.</option>
                <option value={3}>3 вак.</option>
                <option value={5}>5 вак.</option>
                <option value={6}>6 вак.</option>
                <option value={8}>8 вак.</option>
                <option value={10}>10 вак.</option>
                <option value={12}>12 вак.</option>
              </select>
            </label>

            <label className="inline-flex items-center gap-1.5 text-xs text-slate-600">
              <span>Пауза:</span>
              <select
                aria-label="Пауза между запросами"
                value={delaySec}
                onChange={(e) => setDelaySec(Number(e.target.value))}
                className="rounded border border-slate-300 bg-white px-2 py-1.5 font-mono text-xs tabular-nums"
              >
                <option value={2}>2 сек</option>
                <option value={4.5}>4.5 сек</option>
                <option value={7}>7 сек</option>
                <option value={12}>12 сек</option>
                <option value={15}>15 сек</option>
                <option value={20}>20 сек</option>
              </select>
            </label>

            {analytics.failedVacancies > 0 && (
              <button
                type="button"
                disabled={isBusy}
                onClick={() =>
                  onStartAnalyze({
                    vacancyIds: vacancies
                      .filter((v) => v.analysisStatus === 'failed')
                      .map((v) => v.id),
                    batchSize,
                    delayMs: Math.round(delaySec * 1000),
                    model: selectedModel,
                  })
                }
                className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3.5 py-2 text-xs font-medium text-slate-800 hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                Повторить неудачные ({analytics.failedVacancies})
              </button>
            )}

            <button
              type="button"
              disabled={isBusy || (analytics.pendingVacancies === 0 && analytics.failedVacancies === 0)}
              onClick={() =>
                onStartAnalyze({
                  onlyFailedOrPending: true,
                  batchSize,
                  delayMs: Math.round(delaySec * 1000),
                  model: selectedModel,
                })
              }
              className="inline-flex items-center gap-1.5 rounded-md bg-slate-900 px-4 py-2 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-40 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Play className="h-3.5 w-3.5" />
              Разобрать новые ({analytics.pendingVacancies + analytics.failedVacancies})
            </button>
          </div>
        </div>

        <GeminiBudgetPanel
          usage={geminiUsage}
          estimate={estimate}
          selectedProvider={selectedProvider}
          selectedModel={selectedModel}
          batchSize={batchSize}
          geminiConfigured={geminiConfigured}
          groqConfigured={groqConfigured}
          isBusy={isBusy}
          probingModel={probingModel}
          probeFeedback={probeFeedback}
          onSelectModel={handleSelectModel}
          onChangeBatchSize={setBatchSize}
          onProbeModel={handleProbeModel}
          onUpdateLimit={onUpdateGeminiLimit}
          onResetUsage={onResetGeminiUsage}
          onStartCappedAnalyze={(maxRequests) =>
            onStartAnalyze({
              onlyFailedOrPending: true,
              batchSize,
              delayMs: Math.round(delaySec * 1000),
              model: selectedModel,
              maxRequests,
            })
          }
        />
      </section>

      {/* Collected Vacancies List */}
      <section className="rounded-lg border border-slate-200 bg-white">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-5 py-3.5">
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <h2 className="font-semibold text-slate-900">Собранные вакансии</h2>
            <span aria-hidden="true" className="text-slate-300">·</span>
            <span className="font-mono text-xs tabular-nums text-slate-600">
              Всего: {analytics.totalVacancies}
            </span>
            <span aria-hidden="true" className="text-slate-300">·</span>
            <span className="font-mono text-xs tabular-nums text-emerald-700">
              Разобрано: {analytics.analyzedVacancies}
            </span>
            {analytics.pendingVacancies > 0 && (
              <>
                <span aria-hidden="true" className="text-slate-300">·</span>
                <span className="font-mono text-xs tabular-nums text-amber-700">
                  Ожидают: {analytics.pendingVacancies}
                </span>
              </>
            )}
            {analytics.failedVacancies > 0 && (
              <>
                <span aria-hidden="true" className="text-slate-300">·</span>
                <span className="font-mono text-xs tabular-nums text-red-700">
                  Ошибки: {analytics.failedVacancies}
                </span>
              </>
            )}
          </div>

          {vacancies.length > 0 && (
            <div className="flex flex-wrap items-center gap-2">
              <div
                role="tablist"
                aria-label="Режим просмотра собранных вакансий"
                className="inline-flex items-center gap-1 rounded-md bg-slate-100 p-1"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={vacanciesView === 'all'}
                  onClick={() => setVacanciesView('all')}
                  className={`inline-flex items-center gap-1.5 rounded px-2.5 py-1 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    vacanciesView === 'all'
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  <List className="h-3.5 w-3.5" />
                  Все вакансии ({vacancies.length})
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={vacanciesView === 'compare'}
                  onClick={() => {
                    setVacanciesView('compare');
                    logClientAction('ui.vacancies.view', 'Открыта таблица сравнения обычного поиска и похожих вакансий.', {
                      details: { primaryCount, similarCount },
                    });
                  }}
                  className={`inline-flex items-center gap-1.5 rounded px-2.5 py-1 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    vacanciesView === 'compare'
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  <Columns2 className="h-3.5 w-3.5" />
                  Обычный и похожие ({primaryCount} / {similarCount})
                </button>
              </div>

              <button
                type="button"
                onClick={onLoadDemo}
                className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Database className="h-3.5 w-3.5" />
                Добавить демо (5)
              </button>

              {confirmClear ? (
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      setConfirmClear(false);
                      void onClearVacancies();
                    }}
                    className="rounded-md bg-red-700 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-red-800 whitespace-nowrap cursor-pointer"
                  >
                    Да, очистить
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmClear(false)}
                    className="rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap cursor-pointer"
                  >
                    Отмена
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setConfirmClear(true)}
                  className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-600 hover:border-red-200 hover:text-red-700 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  Очистить
                </button>
              )}
            </div>
          )}
        </div>

        {vacancies.length === 0 ? (
          <div className="px-6 py-12 text-center">
            <p className="text-sm font-medium text-slate-900">Список вакансий пока пуст</p>
            <p className="mx-auto mt-1.5 max-w-lg text-xs leading-relaxed text-slate-500">
              Запустите поиск по hh.ru, вставьте ссылки на вакансии, добавьте текст вручную или загрузите готовую демо-выборку из 5 вакансий, чтобы сразу оценить таблицу требований, сравнение с резюме и экспорт.
            </p>
            <div className="mt-5 flex flex-wrap justify-center gap-3">
              <button
                type="button"
                onClick={onLoadDemo}
                className="inline-flex items-center gap-2 rounded-md bg-blue-700 px-4 py-2 text-xs font-medium text-white hover:bg-blue-800 cursor-pointer"
              >
                <Database className="h-3.5 w-3.5" />
                Загрузить демо-выборку (5 вакансий)
              </button>
              <button
                type="button"
                onClick={() => setTab('manual')}
                className="inline-flex items-center gap-2 rounded-md border border-slate-300 bg-white px-4 py-2 text-xs font-medium text-slate-800 hover:bg-slate-50 cursor-pointer"
              >
                <FileText className="h-3.5 w-3.5" />
                Вставить текст вакансии вручную
              </button>
            </div>
          </div>
        ) : vacanciesView === 'compare' ? (
          <SimilarComparisonTable vacancies={vacancies} />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-sm">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-500">
                  <th className="py-2.5 pl-5 pr-3">Должность, компания и теги hh.ru</th>
                  <th className="px-3 py-2.5 whitespace-nowrap">Источник</th>
                  <th className="px-3 py-2.5 text-right whitespace-nowrap">Теги hh</th>
                  <th className="px-3 py-2.5 text-right whitespace-nowrap">Слова ИИ</th>
                  <th className="px-3 py-2.5 whitespace-nowrap">Статус разбора</th>
                  <th className="py-2.5 pl-3 pr-5 text-right whitespace-nowrap">Действия</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {vacancies.map((v) => {
                  const isOpen = expandedId === v.id;
                  return (
                    <Fragment key={v.id}>
                      <tr className="hover:bg-slate-50/70 transition-colors">
                        <td className="py-3 pl-5 pr-3 align-top">
                          <div className="flex items-start gap-2 min-w-0">
                            <button
                              type="button"
                              aria-expanded={isOpen}
                              aria-label={`Показать детали вакансии «${v.title}»`}
                              onClick={() => setExpandedId(isOpen ? null : v.id)}
                              className="mt-0.5 rounded p-0.5 text-slate-400 hover:bg-slate-200/70 hover:text-slate-700 shrink-0 cursor-pointer"
                            >
                              {isOpen ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
                            </button>
                            <div className="min-w-0 space-y-1">
                              <div className="font-medium text-slate-900" title={v.title}>
                                {v.title}
                              </div>
                              <div className="flex flex-wrap items-center gap-1.5 text-xs text-slate-500">
                                <span>{v.company}</span>
                                <span aria-hidden="true">·</span>
                                <span>{v.area}</span>
                                {v.experience && v.experience !== 'Не указан' && (
                                  <>
                                    <span aria-hidden="true">·</span>
                                    <span>{v.experience}</span>
                                  </>
                                )}
                                {v.salary && (
                                  <>
                                    <span aria-hidden="true">·</span>
                                    <span className="font-mono tabular-nums text-slate-700">{v.salary}</span>
                                  </>
                                )}
                              </div>

                              {v.source === 'hh_similar' && (v.similarSourceTitle || v.similarSourceId) && (
                                <div className="text-[11px] text-blue-700">
                                  Похожа на: {v.similarSourceTitle || `вакансию #${v.similarSourceId}`}
                                </div>
                              )}

                              {v.keySkills.length > 0 && (
                                <div className="flex flex-wrap items-center gap-1 pt-0.5">
                                  {v.keySkills.slice(0, 15).map((skill) => (
                                    <span
                                      key={skill}
                                      className="rounded border border-slate-200 bg-slate-50 px-1.5 py-0.5 text-[11px] text-slate-700"
                                    >
                                      {skill}
                                    </span>
                                  ))}
                                  {v.keySkills.length > 15 && (
                                    <button
                                      type="button"
                                      onClick={() => setExpandedId(isOpen ? null : v.id)}
                                      className="rounded border border-slate-200 bg-white px-1.5 py-0.5 font-mono text-[11px] text-slate-500 hover:border-slate-300 hover:text-slate-800 cursor-pointer"
                                    >
                                      +{v.keySkills.length - 15}
                                    </button>
                                  )}
                                </div>
                              )}
                            </div>
                          </div>
                        </td>

                        <td className="px-3 py-3 align-top text-xs whitespace-nowrap">
                          <span
                            className={
                              v.source === 'hh_similar'
                                ? 'font-medium text-blue-700'
                                : 'text-slate-600'
                            }
                          >
                            {SOURCE_LABELS[v.source]}
                          </span>
                        </td>

                        <td className="px-3 py-3 align-top text-right font-mono text-xs tabular-nums text-slate-700 whitespace-nowrap">
                          {v.keySkills.length > 0 ? (
                            v.keySkills.length
                          ) : v.keySkillsStatus === 'parse_unconfirmed' ? (
                            <span
                              className="font-sans text-[11px] font-medium text-amber-700"
                              title="Не удалось подтвердить блок тегов навыков на странице hh.ru"
                            >
                              не прочитались
                            </span>
                          ) : v.source === 'manual' ? (
                            <span className="font-sans text-[11px] text-slate-400">не указаны</span>
                          ) : (
                            <span
                              className="font-sans text-[11px] text-slate-400"
                              title="Работодатель не заполнил блок «Ключевые навыки» на hh.ru"
                            >
                              тегов нет на hh
                            </span>
                          )}
                        </td>

                        <td className="px-3 py-3 align-top text-right font-mono text-xs tabular-nums text-slate-700 whitespace-nowrap">
                          {v.extractedKeywords.length}
                        </td>

                        <td className="px-3 py-3 align-middle text-xs whitespace-nowrap">
                          {v.analysisStatus === 'done' && (
                            <span className="font-medium text-emerald-700">
                              Готово{v.fromCache ? ' (кэш)' : ''}
                            </span>
                          )}
                          {v.analysisStatus === 'pending' && (
                            <span className="font-medium text-amber-700">Ожидает разбора</span>
                          )}
                          {v.analysisStatus === 'failed' && (
                            <span className="font-medium text-red-700" title={v.analysisError}>
                              Ошибка разбора
                            </span>
                          )}
                          {(v.descriptionTruncated || v.description.length > MAX_DESCRIPTION_CHARS) && (
                            <div
                              className="mt-0.5 text-[11px] font-medium text-amber-700"
                              title={`Исходная длина описания: ${(v.truncatedFromChars ?? v.description.length).toLocaleString('ru-RU')} симв. При ИИ-разборе передаются первые ${MAX_DESCRIPTION_CHARS.toLocaleString('ru-RU')} символов.`}
                            >
                              Обрезано до {MAX_DESCRIPTION_CHARS.toLocaleString('ru-RU')} симв.
                            </div>
                          )}
                        </td>

                        <td className="py-3 pl-3 pr-5 align-middle text-right whitespace-nowrap">
                          <div className="inline-flex items-center justify-end gap-1">
                            {v.url && v.url.startsWith('https://') && (
                              <a
                                href={v.url}
                                target="_blank"
                                rel="noopener noreferrer"
                                aria-label={`Открыть вакансию «${v.title}» на hh.ru`}
                                className="rounded p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-800"
                              >
                                <ExternalLink className="h-3.5 w-3.5" />
                              </a>
                            )}
                            <button
                              type="button"
                              disabled={isBusy}
                              aria-label={`Перезапустить ИИ-разбор для «${v.title}»`}
                              onClick={() =>
                                onStartAnalyze({
                                  vacancyIds: [v.id],
                                  batchSize: 1,
                                  delayMs: 1000,
                                  forceReanalyze: v.analysisStatus === 'done',
                                  model: selectedModel,
                                })
                              }
                              className="rounded p-1.5 text-slate-400 hover:bg-slate-100 hover:text-blue-700 disabled:opacity-40 cursor-pointer"
                            >
                              <RefreshCw className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              aria-label={`Удалить вакансию «${v.title}»`}
                              onClick={() => onDeleteVacancy(v.id)}
                              className="rounded p-1.5 text-slate-400 hover:bg-red-50 hover:text-red-700 cursor-pointer"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        </td>
                      </tr>

                      {isOpen && (
                        <tr className="bg-slate-50/70">
                          <td colSpan={6} className="px-10 py-4 text-xs space-y-3">
                            {v.analysisError && (
                              <p className="font-medium text-red-700">
                                Причина ошибки ИИ-разбора: {v.analysisError}
                              </p>
                            )}
                            {(v.descriptionTruncated || v.description.length > MAX_DESCRIPTION_CHARS) && (
                              <p className="font-medium text-amber-800">
                                Внимание: описание содержит {(v.truncatedFromChars ?? v.description.length).toLocaleString('ru-RU')} символов — при отправке в Gemini передаются первые {MAX_DESCRIPTION_CHARS.toLocaleString('ru-RU')} символов.
                              </p>
                            )}

                            <div>
                              <p className="font-semibold text-slate-700">
                                Теги ключевых навыков hh.ru ({v.keySkills.length})
                              </p>
                              <p className="mt-1 text-slate-600">
                                {v.keySkills.length > 0
                                  ? v.keySkills.join(' · ')
                                  : v.keySkillsStatus === 'parse_unconfirmed'
                                    ? 'Теги не удалось прочитать со страницы hh.ru'
                                    : v.source === 'manual'
                                      ? 'Теги не указаны'
                                      : 'тегов нет на hh'}
                              </p>
                            </div>

                            {v.extractedKeywords.length > 0 && (
                              <div>
                                <p className="font-semibold text-slate-700">
                                  Извлечённые слова и фразы ({v.extractedKeywords.length})
                                </p>
                                <div className="mt-1.5 grid grid-cols-1 gap-2 md:grid-cols-2">
                                  {(['technologies', 'tasks', 'domain', 'soft_skills'] as const).map((grp) => {
                                    const list = v.extractedKeywords.filter((k) => k.group === grp);
                                    if (list.length === 0) return null;
                                    return (
                                      <div key={grp} className="text-slate-700">
                                        <span className="font-medium text-slate-900">
                                          {KEYWORD_GROUP_LABELS[grp]}:
                                        </span>{' '}
                                        {list
                                          .map(
                                            (k) =>
                                              `${k.term}${k.level === 'plus' ? ` (${REQUIREMENT_LEVEL_LABELS.plus.toLowerCase()})` : ''}`,
                                          )
                                          .join(' · ')}
                                      </div>
                                    );
                                  })}
                                </div>
                              </div>
                            )}

                            <div>
                              <p className="font-semibold text-slate-700">Полное описание вакансии</p>
                              <p className="mt-1 max-h-48 overflow-y-auto whitespace-pre-wrap leading-relaxed text-slate-600">
                                {v.description}
                              </p>
                            </div>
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
