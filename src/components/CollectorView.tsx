import { Fragment, useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Columns2,
  Copy,
  Database,
  ExternalLink,
  FileText,
  Link2,
  List,
  Play,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import {
  fetchAnalysisEstimate,
  fetchHhAreasApi,
  fetchHhSuggestionsApi,
  previewHhSearchApi,
  type HhSearchPreviewGroup,
  type HhSearchPreviewItem,
} from '../lib/api';
import { logClientAction } from '../lib/clientLogger';
import {
  AI_MODEL_OPTIONS,
  HH_EXPERIENCE_OPTIONS,
  KEYWORD_GROUP_LABELS,
  KEYWORD_GROUP_ORDER,
  MAX_DESCRIPTION_CHARS,
  MAX_SEARCH_QUERIES,
  REQUIREMENT_LEVEL_LABELS,
  formatSearchQueryLabel,
  getExperienceLabel,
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
  CollectSearchQueryItem,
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
  selectedModel: AllowedGeminiModel;
  batchSize: number;
  delaySec: number;
  geminiUsage: GeminiUsageSnapshot | null;
  onSelectModel: (model: AllowedGeminiModel) => void;
  onSelectProvider: (provider: AiProvider) => void;
  onChangeBatchSize: (size: number) => void;
  onChangeDelaySec: (sec: number) => void;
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
  selectedModel,
  batchSize,
  delaySec,
  geminiUsage,
  onSelectModel,
  onSelectProvider,
  onChangeBatchSize,
  onChangeDelaySec,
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

  // Multi-query search form (up to MAX_SEARCH_QUERIES = 6 rows)
  const nextRowSeqRef = useRef(2);
  const [queryRows, setQueryRows] = useState<Array<{ id: string; query: string; experience: string; limit: number }>>([
    { id: 'q-1', query: '', experience: 'between3And6', limit: 15 },
  ]);
  const [selectedAreas, setSelectedAreas] = useState<string[]>(['1']);
  const [areasTree, setAreasTree] = useState<HhAreaNode[]>([]);
  const [areasLoading, setAreasLoading] = useState(false);
  const [includeSimilar, setIncludeSimilar] = useState(false);
  const [similarLimit, setSimilarLimit] = useState(10);

  // Live hh.ru autocomplete suggestions per active row
  const [activeSuggestRowId, setActiveSuggestRowId] = useState<string | null>(null);
  const [suggestions, setSuggestions] = useState<HhSuggestion[]>([]);
  const [suggestOpen, setSuggestOpen] = useState(false);
  const [suggestLoading, setSuggestLoading] = useState(false);
  const [activeSuggestIndex, setActiveSuggestIndex] = useState(-1);
  const suggestContainerRef = useRef<HTMLDivElement | null>(null);
  const skipNextSuggestRef = useRef(false);

  const activeSuggestQuery = useMemo(() => {
    if (!activeSuggestRowId) return '';
    return queryRows.find((r) => r.id === activeSuggestRowId)?.query ?? '';
  }, [activeSuggestRowId, queryRows]);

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

  // AI batch config & pre-flight budget (Gemini + Groq, controlled by App)
  const [estimate, setEstimate] = useState<AnalysisEstimate | null>(null);
  const [probingModel, setProbingModel] = useState<AllowedGeminiModel | null>(null);
  const [probeFeedback, setProbeFeedback] = useState<{ ok: boolean; message: string } | null>(null);

  const selectedProvider: AiProvider = getProviderForModel(selectedModel);
  const providerModels = useMemo(
    () => AI_MODEL_OPTIONS.filter((m) => m.provider === selectedProvider),
    [selectedProvider],
  );

  function handleSelectModel(nextModel: AllowedGeminiModel) {
    setProbeFeedback(null);
    onSelectModel(nextModel);
  }

  function handleSelectProvider(nextProvider: AiProvider) {
    setProbeFeedback(null);
    onSelectProvider(nextProvider);
  }

  // Collected vacancies table controls
  const [vacanciesView, setVacanciesView] = useState<VacanciesListView>('all');
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const [pendingCollectPayload, setPendingCollectPayload] = useState<CollectRequestPayload | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewState, setPreviewState] = useState<{
    items: HhSearchPreviewItem[];
    groups: HhSearchPreviewGroup[];
    selectedIds: Set<string>;
    payload: CollectRequestPayload;
    warning?: string;
  } | null>(null);

  const isBusy = Boolean(activeJob && (activeJob.status === 'running' || activeJob.status === 'stopping'));
  const pendingOrFailedCount = analytics.pendingVacancies + analytics.failedVacancies;
  const analyzableVacancyIds = useMemo(
    () => vacancies.filter((v) => v.description.trim().length > 0).map((v) => v.id),
    [vacancies],
  );

  const { primaryCount, similarCount } = useMemo(() => {
    let primary = 0;
    let similar = 0;
    for (const v of vacancies) {
      if (v.source === 'hh_similar') similar += 1;
      else primary += 1;
    }
    return { primaryCount: primary, similarCount: similar };
  }, [vacancies]);

  const { hasQueryGroups, vacancyGroups } = useMemo(() => {
    const hasGroups = vacancies.some((v) => Boolean(v.searchQueryLabel || v.searchQuery));
    if (!hasGroups) {
      return {
        hasQueryGroups: false,
        vacancyGroups: [{ key: '__all__', order: 0, label: '', items: vacancies }],
      };
    }
    const map = new Map<string, { key: string; order: number; label: string; items: Vacancy[] }>();
    for (const v of vacancies) {
      const label = (v.searchQueryLabel || v.searchQuery || '').trim();
      const key = label ? `q:${v.searchQueryIndex ?? 999}:${label}` : '__manual__';
      const existing = map.get(key);
      if (existing) {
        existing.items.push(v);
      } else {
        map.set(key, {
          key,
          order: label ? (v.searchQueryIndex ?? 999) : 10000,
          label: label || 'Без поискового запроса / вручную',
          items: [v],
        });
      }
    }
    return {
      hasQueryGroups: true,
      vacancyGroups: Array.from(map.values()).sort((a, b) => a.order - b.order),
    };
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

  // Debounced live hh.ru search suggestions for whichever query row is active
  useEffect(() => {
    const trimmed = activeSuggestQuery.trim();
    if (!activeSuggestRowId) return;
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
  }, [activeSuggestQuery, activeSuggestRowId]);

  // Close suggestions dropdown on outside click
  useEffect(() => {
    if (!suggestOpen) return;
    function handleOutside(e: MouseEvent) {
      if (suggestContainerRef.current && !suggestContainerRef.current.contains(e.target as Node)) {
        setSuggestOpen(false);
      }
    }
    document.addEventListener('mousedown', handleOutside);
    return () => document.removeEventListener('mousedown', handleOutside);
  }, [suggestOpen]);

  function applySuggestion(rowId: string, text: string) {
    skipNextSuggestRef.current = true;
    setQueryRows((prev) => prev.map((r) => (r.id === rowId ? { ...r, query: text } : r)));
    setSuggestOpen(false);
    setActiveSuggestIndex(-1);
    logClientAction('ui.hh.suggest.pick', `Выбрана подсказка поиска hh.ru: «${text}».`, {
      category: 'hh',
      details: { query: text },
    });
  }

  function handleQueryKeyDown(rowId: string, e: KeyboardEvent<HTMLInputElement>) {
    if (!suggestOpen || activeSuggestRowId !== rowId || suggestions.length === 0) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveSuggestIndex((prev) => (prev + 1) % suggestions.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveSuggestIndex((prev) => (prev <= 0 ? suggestions.length - 1 : prev - 1));
    } else if (e.key === 'Enter' && activeSuggestIndex >= 0 && suggestions[activeSuggestIndex]) {
      e.preventDefault();
      applySuggestion(rowId, suggestions[activeSuggestIndex].text);
    } else if (e.key === 'Escape') {
      setSuggestOpen(false);
      setActiveSuggestIndex(-1);
    }
  }

  function handleAddQueryRow() {
    setQueryRows((prev) => {
      if (prev.length >= MAX_SEARCH_QUERIES) return prev;
      const id = `q-${nextRowSeqRef.current}`;
      nextRowSeqRef.current += 1;
      const last = prev[prev.length - 1];
      return [...prev, { id, query: '', experience: last?.experience ?? 'between1And3', limit: last?.limit ?? 15 }];
    });
  }

  function handleDuplicateQueryRow(row: { id: string; query: string; experience: string; limit: number }) {
    setQueryRows((prev) => {
      if (prev.length >= MAX_SEARCH_QUERIES) return prev;
      const id = `q-${nextRowSeqRef.current}`;
      nextRowSeqRef.current += 1;
      const idx = prev.findIndex((r) => r.id === row.id);
      const copy = { id, query: row.query, experience: row.experience, limit: row.limit };
      const next = [...prev];
      next.splice(idx + 1, 0, copy);
      return next;
    });
  }

  function handleRemoveQueryRow(rowId: string) {
    setQueryRows((prev) => {
      if (prev.length <= 1) return prev;
      return prev.filter((r) => r.id !== rowId);
    });
    if (activeSuggestRowId === rowId) {
      setActiveSuggestRowId(null);
      setSuggestOpen(false);
      setSuggestions([]);
    }
  }

  useEffect(() => {
    let cancelled = false;
    if (analyzableVacancyIds.length === 0) {
      setEstimate(null);
      return;
    }
    const payload: AnalyzeRequestPayload =
      pendingOrFailedCount > 0
        ? {
            onlyFailedOrPending: true,
            batchSize,
            model: selectedModel,
          }
        : {
            vacancyIds: analyzableVacancyIds,
            forceReanalyze: true,
            batchSize,
            model: selectedModel,
          };
    fetchAnalysisEstimate(payload)
      .then((res) => {
        if (!cancelled) setEstimate(res.estimate);
      })
      .catch(() => {
        if (!cancelled) setEstimate(null);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedModel, batchSize, pendingOrFailedCount, analyzableVacancyIds, aiCacheCount, geminiUsage]);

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
    setPreviewState(null);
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
    setPendingCollectPayload(null);

    const filledQueries: CollectSearchQueryItem[] = queryRows
      .filter((r) => r.query.trim().length > 0)
      .slice(0, MAX_SEARCH_QUERIES)
      .map((r) => ({
        id: r.id,
        query: r.query.trim(),
        experience: r.experience,
        limit: Math.max(1, Math.min(50, r.limit || 10)),
      }));

    if (filledQueries.length === 0) {
      setFormError('Введите хотя бы один поисковый запрос, например: «backend python» или «разработчик go».');
      return;
    }

    const first = filledQueries[0];
    const payload: CollectRequestPayload = {
      mode: 'search',
      query: first.query,
      queries: filledQueries,
      areas: selectedAreas,
      experience: first.experience,
      limit: first.limit,
      includeSimilar,
      similarLimit: includeSimilar ? Math.max(1, Math.min(50, similarLimit || 10)) : 0,
    };

    setPreviewLoading(true);
    try {
      const res = await previewHhSearchApi({
        queries: filledQueries,
        areas: payload.areas,
      });
      const items = Array.isArray(res.items) ? res.items : [];
      if (items.length === 0) {
        setFormError(
          res.warning || 'По указанным запросам hh.ru не вернул вакансий. Попробуйте уточнить запросы или изменить регион.',
        );
        return;
      }
      const groups: HhSearchPreviewGroup[] =
        Array.isArray(res.groups) && res.groups.length > 0
          ? res.groups
          : [
              {
                index: 1,
                query: first.query,
                experience: first.experience,
                experienceLabel: getExperienceLabel(first.experience),
                label: formatSearchQueryLabel(first.query, first.experience),
                items,
                duplicatesSkipped: 0,
              },
            ];

      setPreviewState({
        items,
        groups,
        selectedIds: new Set(items.map((item) => item.hhId)),
        payload,
        warning: res.warning,
      });
      logClientAction(
        'ui.hh.preview',
        `Предпросмотр поиска hh.ru (${filledQueries.length} зап.): найдено ${items.length} уникальных вакансий.`,
        {
          category: 'hh',
          details: { queriesCount: filledQueries.length, found: items.length },
        },
      );
    } catch (err) {
      setFormError(
        err instanceof Error
          ? err.message
          : 'Не удалось получить список названий с hh.ru для предпросмотра.',
      );
    } finally {
      setPreviewLoading(false);
    }
  }

  async function handleConfirmPreviewSelection() {
    if (!previewState) return;
    const selectedQueries: CollectSearchQueryItem[] = [];
    for (const grp of previewState.groups) {
      const ids = grp.items
        .filter((item) => previewState.selectedIds.has(item.hhId))
        .map((item) => item.hhId);
      if (ids.length === 0) continue;
      selectedQueries.push({
        query: grp.query,
        experience: grp.experience,
        limit: ids.length,
        selectedHhIds: ids,
      });
    }

    const totalSelectedIds = selectedQueries.flatMap((q) => q.selectedHhIds ?? []);
    if (totalSelectedIds.length === 0) {
      setFormError('Отметьте хотя бы одну вакансию для сбора.');
      return;
    }

    const finalPayload: CollectRequestPayload = {
      ...previewState.payload,
      query: selectedQueries[0].query,
      experience: selectedQueries[0].experience,
      queries: selectedQueries,
      selectedHhIds: selectedQueries.length === 1 ? selectedQueries[0].selectedHhIds : undefined,
    };
    if (vacancies.length > 0) {
      setPendingCollectPayload(finalPayload);
      return;
    }
    await executeCollect(finalPayload);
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

          {previewState && !pendingCollectPayload && (
            <div
              role="region"
              aria-label="Предпросмотр найденных вакансий перед сбором"
              className="mb-4 rounded-md border border-slate-300 bg-slate-50/80 p-4 text-xs text-slate-900 space-y-3"
            >
              <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                <div className="min-w-0 flex-1">
                  <p className="font-semibold text-slate-900">
                    Проверьте названия вакансий перед сбором ({previewState.selectedIds.size} из {previewState.items.length} выбрано)
                  </p>
                  <p className="mt-0.5 text-slate-600">
                    Снимите галочки с непрофильных ролей. Дубли между запросами уже отфильтрованы (оставлены в первом подходящем запросе).
                  </p>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() =>
                      setPreviewState((prev) =>
                        prev ? { ...prev, selectedIds: new Set(prev.items.map((i) => i.hhId)) } : prev,
                      )
                    }
                    className="rounded border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100 cursor-pointer"
                  >
                    Выбрать все
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      setPreviewState((prev) => (prev ? { ...prev, selectedIds: new Set() } : prev))
                    }
                    className="rounded border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100 cursor-pointer"
                  >
                    Снять все
                  </button>
                </div>
              </div>

              {previewState.warning && (
                <div className="rounded border border-amber-200 bg-amber-50 px-3 py-1.5 text-[11px] text-amber-900">
                  {previewState.warning}
                </div>
              )}

              <div className="max-h-80 overflow-y-auto rounded border border-slate-200 bg-white divide-y divide-slate-200">
                {previewState.groups.map((grp) => {
                  const groupSelectedCount = grp.items.filter((i) => previewState.selectedIds.has(i.hhId)).length;
                  const allInGroupSelected = grp.items.length > 0 && groupSelectedCount === grp.items.length;
                  return (
                    <div key={`${grp.index}-${grp.label}`}>
                      <div className="sticky top-0 z-10 flex flex-wrap items-center justify-between gap-2 bg-slate-100 px-3 py-1.5 border-b border-slate-200">
                        <div className="flex flex-wrap items-center gap-2 min-w-0">
                          <span className="font-semibold text-slate-900">
                            Запрос {grp.index}: {grp.label}
                          </span>
                          <span className="font-mono text-[11px] text-slate-600 tabular-nums">
                            ({groupSelectedCount} / {grp.items.length} шт.)
                          </span>
                          {grp.duplicatesSkipped > 0 && (
                            <span className="text-[11px] text-slate-500">
                              дублей пропущено: {grp.duplicatesSkipped}
                            </span>
                          )}
                          {grp.error && (
                            <span className="text-[11px] text-red-700">
                              ошибка: {grp.error}
                            </span>
                          )}
                        </div>
                        {grp.items.length > 0 && (
                          <button
                            type="button"
                            onClick={() => {
                              setPreviewState((prev) => {
                                if (!prev) return prev;
                                const next = new Set(prev.selectedIds);
                                for (const item of grp.items) {
                                  if (allInGroupSelected) next.delete(item.hhId);
                                  else next.add(item.hhId);
                                }
                                return { ...prev, selectedIds: next };
                              });
                            }}
                            className="text-[11px] font-medium text-blue-700 hover:underline shrink-0 cursor-pointer"
                          >
                            {allInGroupSelected ? 'Снять группу' : 'Выбрать группу'}
                          </button>
                        )}
                      </div>

                      {grp.items.length === 0 ? (
                        <div className="px-3 py-2 text-[11px] text-slate-500">
                          {grp.error ? 'Не удалось получить выдачу по этому запросу.' : 'Новых уникальных вакансий по этому запросу нет.'}
                        </div>
                      ) : (
                        <ul className="divide-y divide-slate-100">
                          {grp.items.map((item) => {
                            const checked = previewState.selectedIds.has(item.hhId);
                            return (
                              <li key={item.hhId} className="flex items-start gap-2.5 px-3 py-2 hover:bg-slate-50">
                                <input
                                  type="checkbox"
                                  checked={checked}
                                  onChange={(e) => {
                                    const isChecked = e.target.checked;
                                    setPreviewState((prev) => {
                                      if (!prev) return prev;
                                      const next = new Set(prev.selectedIds);
                                      if (isChecked) next.add(item.hhId);
                                      else next.delete(item.hhId);
                                      return { ...prev, selectedIds: next };
                                    });
                                  }}
                                  className="mt-0.5 h-3.5 w-3.5 rounded border-slate-300 text-blue-700 focus:ring-blue-600 cursor-pointer"
                                />
                                <div className="min-w-0 flex-1">
                                  <div className="font-medium text-slate-900">{item.title}</div>
                                  {(item.company || item.area || item.salary) && (
                                    <div className="text-[11px] text-slate-500">
                                      {[item.company, item.area, item.salary].filter(Boolean).join(' · ')}
                                    </div>
                                  )}
                                </div>
                                {item.url && item.url.startsWith('https://') && (
                                  <a
                                    href={item.url}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="text-[11px] text-blue-700 hover:underline shrink-0"
                                  >
                                    hh.ru
                                  </a>
                                )}
                              </li>
                            );
                          })}
                        </ul>
                      )}
                    </div>
                  );
                })}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={isBusy || previewState.selectedIds.size === 0}
                  onClick={() => void handleConfirmPreviewSelection()}
                  className="rounded-md bg-blue-700 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-blue-800 disabled:opacity-50 cursor-pointer"
                >
                  Собрать выбранные ({previewState.selectedIds.size})
                </button>
                <button
                  type="button"
                  onClick={() => setPreviewState(null)}
                  className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100 cursor-pointer"
                >
                  Отмена
                </button>
              </div>
            </div>
          )}

          {tab === 'search' && (
            <form onSubmit={handleSearchSubmit} className="space-y-4">
              <div className="rounded-md border border-amber-200 bg-amber-50/70 px-3.5 py-2 text-xs text-amber-950">
                <strong>Совет:</strong> можно добавить до {MAX_SEARCH_QUERIES} запросов подряд (кнопка «+ Добавить запрос» или копия строки для другого опыта) и собрать их одной кнопкой в одну таблицу с разделителями и в Excel — чтобы сразу прогнать ИИ-разбор по всей выборке. Помните: смешение разных профессий влияет на общую частоту навыков.
              </div>

              <div ref={suggestContainerRef} className="space-y-2.5">
                {queryRows.map((row, rowIdx) => {
                  const isSuggestActiveForRow =
                    suggestOpen && activeSuggestRowId === row.id && suggestions.length > 0;
                  return (
                    <div
                      key={row.id}
                      className="grid grid-cols-1 gap-3 rounded-md border border-slate-200 bg-slate-50/50 p-3 md:grid-cols-[minmax(0,1fr)_200px_110px_auto] md:items-end"
                    >
                      <div className="relative min-w-0">
                        <div className="flex items-center justify-between">
                          <label
                            htmlFor={`hh-query-${row.id}`}
                            className="block text-xs font-medium text-slate-700"
                          >
                            Запрос {rowIdx + 1}
                          </label>
                          {suggestLoading && activeSuggestRowId === row.id && (
                            <span className="text-[11px] text-slate-400">подсказки hh.ru…</span>
                          )}
                        </div>
                        <input
                          id={`hh-query-${row.id}`}
                          type="text"
                          role="combobox"
                          aria-autocomplete="list"
                          aria-expanded={isSuggestActiveForRow}
                          aria-controls={`hh-query-suggestions-${row.id}`}
                          autoComplete="off"
                          value={row.query}
                          onFocus={() => {
                            setActiveSuggestRowId(row.id);
                            if (activeSuggestRowId === row.id && suggestions.length > 0) {
                              setSuggestOpen(true);
                            }
                          }}
                          onChange={(e) => {
                            const val = e.target.value;
                            setActiveSuggestRowId(row.id);
                            setQueryRows((prev) =>
                              prev.map((r) => (r.id === row.id ? { ...r, query: val } : r)),
                            );
                          }}
                          onKeyDown={(e) => handleQueryKeyDown(row.id, e)}
                          placeholder={
                            rowIdx === 0
                              ? 'Например: backend python'
                              : 'Например: разработчик на go'
                          }
                          className="mt-1 w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/20"
                        />

                        {isSuggestActiveForRow && (
                          <ul
                            id={`hh-query-suggestions-${row.id}`}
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
                                      applySuggestion(row.id, item.text);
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

                      <div className="min-w-0">
                        <label
                          htmlFor={`hh-experience-${row.id}`}
                          className="block text-xs font-medium text-slate-700"
                        >
                          Опыт работы
                        </label>
                        <select
                          id={`hh-experience-${row.id}`}
                          value={row.experience}
                          onChange={(e) => {
                            const exp = e.target.value;
                            setQueryRows((prev) =>
                              prev.map((r) => (r.id === row.id ? { ...r, experience: exp } : r)),
                            );
                          }}
                          className="mt-1 w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/20"
                        >
                          {HH_EXPERIENCE_OPTIONS.map((opt) => (
                            <option key={opt.value} value={opt.value}>
                              {opt.label}
                            </option>
                          ))}
                        </select>
                      </div>

                      <div className="min-w-0">
                        <label
                          htmlFor={`hh-limit-${row.id}`}
                          className="block text-xs font-medium text-slate-700"
                        >
                          Вакансий
                        </label>
                        <input
                          id={`hh-limit-${row.id}`}
                          type="number"
                          min={1}
                          max={50}
                          value={row.limit}
                          onChange={(e) => {
                            const val = Math.max(1, Math.min(50, Number(e.target.value) || 1));
                            setQueryRows((prev) =>
                              prev.map((r) => (r.id === row.id ? { ...r, limit: val } : r)),
                            );
                          }}
                          className="mt-1 w-full rounded-md border border-slate-300 bg-white px-3 py-2 font-mono text-sm tabular-nums text-slate-900 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/20"
                        />
                      </div>

                      <div className="flex items-center justify-end gap-1.5 shrink-0">
                        <button
                          type="button"
                          disabled={queryRows.length >= MAX_SEARCH_QUERIES}
                          title="Дублировать строку (например, чтобы сменить только опыт)"
                          aria-label={`Дублировать запрос ${rowIdx + 1}`}
                          onClick={() => handleDuplicateQueryRow(row)}
                          className="rounded-md border border-slate-200 bg-white p-2 text-slate-500 hover:border-slate-300 hover:text-slate-900 disabled:opacity-40 cursor-pointer"
                        >
                          <Copy className="h-4 w-4" />
                        </button>
                        {queryRows.length > 1 && (
                          <button
                            type="button"
                            title="Удалить запрос"
                            aria-label={`Удалить запрос ${rowIdx + 1}`}
                            onClick={() => handleRemoveQueryRow(row.id)}
                            className="rounded-md border border-slate-200 bg-white p-2 text-slate-500 hover:border-red-200 hover:bg-red-50 hover:text-red-700 cursor-pointer"
                          >
                            <X className="h-4 w-4" />
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>

              <div className="grid grid-cols-1 gap-4 md:grid-cols-12 md:items-end">
                <div className="md:col-span-5 flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={queryRows.length >= MAX_SEARCH_QUERIES}
                    onClick={handleAddQueryRow}
                    className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-2 text-xs font-medium text-slate-800 hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap cursor-pointer"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    Добавить запрос
                    <span className="font-mono text-[11px] text-slate-500 tabular-nums">
                      ({queryRows.length} / {MAX_SEARCH_QUERIES})
                    </span>
                  </button>
                  {queryRows.length >= MAX_SEARCH_QUERIES && (
                    <span className="text-[11px] text-slate-500">Достигнут лимит {MAX_SEARCH_QUERIES} запросов</span>
                  )}
                </div>

                <div className="md:col-span-7">
                  <span className="block text-xs font-medium text-slate-700 mb-1.5">
                    Общие регионы, области и города (для всех запросов)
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
                  disabled={isBusy || previewLoading}
                  className="inline-flex items-center gap-2 rounded-md bg-blue-700 px-4 py-2 text-xs font-medium text-white hover:bg-blue-800 disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <Search className="h-3.5 w-3.5" />
                  {previewLoading
                    ? `Поиск списка (${queryRows.filter((r) => r.query.trim()).length} зап.)…`
                    : queryRows.filter((r) => r.query.trim()).length > 1
                      ? `Проверить все запросы (${queryRows.filter((r) => r.query.trim()).length}) и собрать`
                      : 'Проверить и собрать с hh.ru'}
                </button>
              </div>

              <p className="text-xs text-slate-500 leading-relaxed">
                Запросы выполняются по очереди с паузами и без обхода защиты hh.ru. Дубли между запросами пропускаются автоматически, а все найденные вакансии попадают в одну таблицу (с разделителями по запросам) и экспортируются так же в Excel.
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
                onChange={(e) => onChangeBatchSize(Number(e.target.value))}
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
                onChange={(e) => onChangeDelaySec(Number(e.target.value))}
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

            <button
              type="button"
              disabled={isBusy || analyzableVacancyIds.length === 0}
              title={`Запустить полный переразбор всех ${analyzableVacancyIds.length} вакансий с нуля на выбранной модели (${selectedModel}) для сравнения результатов`}
              onClick={() =>
                onStartAnalyze({
                  vacancyIds: analyzableVacancyIds,
                  forceReanalyze: true,
                  batchSize,
                  delayMs: Math.round(delaySec * 1000),
                  model: selectedModel,
                })
              }
              className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3.5 py-2 text-xs font-medium text-slate-800 hover:bg-slate-50 disabled:opacity-40 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              Разобрать все заново ({analyzableVacancyIds.length})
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
          isFullReanalyzeEstimate={pendingOrFailedCount === 0 && analyzableVacancyIds.length > 0}
          probingModel={probingModel}
          probeFeedback={probeFeedback}
          onSelectModel={handleSelectModel}
          onChangeBatchSize={onChangeBatchSize}
          onProbeModel={handleProbeModel}
          onUpdateLimit={onUpdateGeminiLimit}
          onResetUsage={onResetGeminiUsage}
          onStartCappedAnalyze={(maxRequests) =>
            onStartAnalyze(
              pendingOrFailedCount > 0
                ? {
                    onlyFailedOrPending: true,
                    batchSize,
                    delayMs: Math.round(delaySec * 1000),
                    model: selectedModel,
                    maxRequests,
                  }
                : {
                    vacancyIds: analyzableVacancyIds,
                    forceReanalyze: true,
                    batchSize,
                    delayMs: Math.round(delaySec * 1000),
                    model: selectedModel,
                    maxRequests,
                  },
            )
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
                {vacancyGroups.map((group) => (
                  <Fragment key={group.key}>
                    {hasQueryGroups && (
                      <tr className="bg-slate-100/90 border-y border-slate-200">
                        <td colSpan={6} className="px-5 py-2 text-xs">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="font-semibold text-slate-900">
                              {group.order < 10000
                                ? `Запрос ${group.order}: ${group.label}`
                                : group.label}
                            </span>
                            <span className="font-mono text-[11px] text-slate-600 tabular-nums">
                              {group.items.length} вак.
                            </span>
                          </div>
                        </td>
                      </tr>
                    )}
                    {group.items.map((v) => {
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
                                    Внимание: описание содержит {(v.truncatedFromChars ?? v.description.length).toLocaleString('ru-RU')} символов — при отправке на ИИ-разбор передаются первые {MAX_DESCRIPTION_CHARS.toLocaleString('ru-RU')} символов.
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

                                {v.droppedHallucinatedCount !== undefined && v.droppedHallucinatedCount > 0 && (
                                  <p
                                    className="text-amber-800"
                                    title={(v.droppedHallucinatedTerms ?? []).join(', ')}
                                  >
                                    Проверка по тексту отбросила выдуманных ИИ слов: {v.droppedHallucinatedCount}
                                    {v.droppedHallucinatedTerms && v.droppedHallucinatedTerms.length > 0
                                      ? ` (${v.droppedHallucinatedTerms.join(', ')})`
                                      : ''}
                                  </p>
                                )}

                                {v.extractedKeywords.length > 0 && (
                                  <div>
                                    <p className="font-semibold text-slate-700">
                                      Извлечённые слова и фразы ({v.extractedKeywords.length})
                                    </p>
                                    <div className="mt-1.5 grid grid-cols-1 gap-2 md:grid-cols-2">
                                      {KEYWORD_GROUP_ORDER.map((grp) => {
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
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
