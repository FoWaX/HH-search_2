import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  BarChart3,
  Briefcase,
  Columns2,
  FileCheck2,
  FileSpreadsheet,
  Menu,
  ScrollText,
  SlidersHorizontal,
  Square,
  X,
} from 'lucide-react';
import { ActivityLogView } from './components/ActivityLogView';
import { CollectorView } from './components/CollectorView';
import { ExportAndDictionariesView } from './components/ExportAndDictionariesView';
import { IncompleteBanner } from './components/IncompleteBanner';
import { ResumeCompareView } from './components/ResumeCompareView';
import { TitleStatsView } from './components/TitleStatsView';
import { TwoColumnTableView } from './components/TwoColumnTableView';
import { installGlobalClientErrorLogging, logClientAction } from './lib/clientLogger';
import {
  addManualVacancy,
  clearAiCacheApi,
  clearAllVacancies,
  deleteVacancy,
  dismissCorruptionWarningApi,
  fetchJobStatus,
  fetchWorkspace,
  loadDemoDataset,
  probeGeminiModelApi,
  resetGeminiUsageApi,
  saveWorkspaceSettings,
  startAiAnalysis,
  startHhCollection,
  stopActiveJob,
  triggerFileDownload,
  updateGeminiLimitsApi,
} from './lib/api';
import { computeAnalytics } from './shared/analytics';
import {
  AI_MODEL_OPTIONS,
  CURRENT_PROMPT_VERSION,
  DEFAULT_STOP_WORDS,
  DEFAULT_SYNONYM_GROUPS,
  MAX_DESCRIPTION_CHARS,
  buildAnalyzeRequestPayload,
  getAiModelOption,
  getProviderForModel,
  isAllowedAiModel,
} from './shared/constants';
import { buildExcelWorkbookBytes } from './shared/exportUtils';
import { cleanResumePhrase, normalizeText } from './shared/matcher';
import type {
  ActiveJobState,
  AiProvider,
  AllowedGeminiModel,
  AnalyzeRequestPayload,
  CollectRequestPayload,
  GeminiUsageSnapshot,
  ManualVacancyPayload,
  ResumeMatchOverride,
  ResumeMatchOverrideEntry,
  SynonymGroup,
  WorkspaceState,
} from './shared/types';

type SectionId = 'collect' | 'table' | 'resume' | 'titles' | 'export' | 'logs';

const SECTION_META: Record<SectionId, { label: string; title: string }> = {
  collect: { label: 'Сбор вакансий', title: 'Сбор вакансий и ИИ-разбор' },
  table: { label: 'Таблица требований', title: 'Слова из описаний и теги hh.ru' },
  resume: { label: 'Сравнение с резюме', title: 'Сравнение требований с резюме' },
  titles: { label: 'Названия должностей', title: 'Статистика названий должностей' },
  export: { label: 'Экспорт и словари', title: 'Выгрузка Excel / CSV и словари' },
  logs: { label: 'Журнал действий', title: 'Журнал действий и диагностики' },
};

const INITIAL_WORKSPACE: WorkspaceState = {
  vacancies: [],
  resumeText: '',
  stopWords: [...DEFAULT_STOP_WORDS],
  synonymGroups: DEFAULT_SYNONYM_GROUPS.map((g) => ({ ...g, aliases: [...g.aliases] })),
  resumeMatchOverrides: {},
  lastCollectionNotice: null,
  lastAnalysisNotice: null,
  updatedAt: '',
};

export default function App() {
  const [section, setSection] = useState<SectionId>('collect');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  const [workspace, setWorkspace] = useState<WorkspaceState>(INITIAL_WORKSPACE);
  const [activeJob, setActiveJob] = useState<ActiveJobState | null>(null);
  const [aiCacheCount, setAiCacheCount] = useState(0);
  const [geminiConfigured, setGeminiConfigured] = useState(false);
  const [groqConfigured, setGroqConfigured] = useState(false);
  const [geminiModel, setGeminiModel] = useState('gemini-4-hydrogen');
  const [selectedModel, setSelectedModel] = useState<AllowedGeminiModel>(() => {
    try {
      const saved = window.localStorage.getItem('vacradar:selected-model');
      if (isAllowedAiModel(saved)) return saved;
    } catch {
      // Ignore storage errors
    }
    return AI_MODEL_OPTIONS[0].id;
  });
  const [batchSize, setBatchSize] = useState<number>(() => {
    try {
      const savedModel = window.localStorage.getItem('vacradar:selected-model');
      const opt = isAllowedAiModel(savedModel) ? getAiModelOption(savedModel) : AI_MODEL_OPTIONS[0];
      const savedBatch = Number(window.localStorage.getItem('vacradar:batch-size'));
      if (Number.isFinite(savedBatch) && savedBatch >= 1 && savedBatch <= 12) return Math.round(savedBatch);
      return opt.recommendedBatchSize;
    } catch {
      return AI_MODEL_OPTIONS[0].recommendedBatchSize;
    }
  });
  const [delaySec, setDelaySec] = useState<number>(() => {
    try {
      const savedModel = window.localStorage.getItem('vacradar:selected-model');
      const opt = isAllowedAiModel(savedModel) ? getAiModelOption(savedModel) : AI_MODEL_OPTIONS[0];
      const savedDelay = Number(window.localStorage.getItem('vacradar:delay-sec'));
      if (Number.isFinite(savedDelay) && savedDelay >= 1 && savedDelay <= 60) return savedDelay;
      return opt.recommendedDelaySec;
    } catch {
      return AI_MODEL_OPTIONS[0].recommendedDelaySec;
    }
  });
  const [geminiUsage, setGeminiUsage] = useState<GeminiUsageSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [globalError, setGlobalError] = useState<string | null>(null);

  const persistAiConfig = useCallback((model: AllowedGeminiModel, nextBatch: number, nextDelay: number) => {
    try {
      window.localStorage.setItem('vacradar:selected-model', model);
      window.localStorage.setItem('vacradar:batch-size', String(nextBatch));
      window.localStorage.setItem('vacradar:delay-sec', String(nextDelay));
    } catch {
      // Ignore storage errors
    }
  }, []);

  const handleSelectModel = useCallback(
    (nextModel: AllowedGeminiModel) => {
      const prevProvider = getProviderForModel(selectedModel);
      const nextOption = getAiModelOption(nextModel);
      const nextBatch = prevProvider !== nextOption.provider ? nextOption.recommendedBatchSize : batchSize;
      const nextDelay = prevProvider !== nextOption.provider ? nextOption.recommendedDelaySec : delaySec;
      setSelectedModel(nextModel);
      if (prevProvider !== nextOption.provider) {
        setBatchSize(nextBatch);
        setDelaySec(nextDelay);
      }
      persistAiConfig(nextModel, nextBatch, nextDelay);
      logClientAction('ui.gemini.model.change', `Выбрана модель ИИ (${nextOption.provider}): ${nextModel}.`, {
        category: 'gemini',
        details: { provider: nextOption.provider, model: nextModel, batchSize: nextBatch, delaySec: nextDelay },
      });
    },
    [selectedModel, batchSize, delaySec, persistAiConfig],
  );

  const handleSelectProvider = useCallback(
    (nextProvider: AiProvider) => {
      if (nextProvider === getProviderForModel(selectedModel)) return;
      const defaultOpt = AI_MODEL_OPTIONS.find((m) => m.provider === nextProvider) ?? AI_MODEL_OPTIONS[0];
      handleSelectModel(defaultOpt.id);
    },
    [selectedModel, handleSelectModel],
  );

  const handleChangeBatchSize = useCallback(
    (nextBatch: number) => {
      setBatchSize(nextBatch);
      persistAiConfig(selectedModel, nextBatch, delaySec);
    },
    [selectedModel, delaySec, persistAiConfig],
  );

  const handleChangeDelaySec = useCallback(
    (nextDelay: number) => {
      setDelaySec(nextDelay);
      persistAiConfig(selectedModel, batchSize, nextDelay);
    },
    [selectedModel, batchSize, persistAiConfig],
  );

  const refreshBootstrap = useCallback(async () => {
    try {
      const data = await fetchWorkspace();
      setWorkspace(data.workspace);
      setActiveJob(data.activeJob);
      setAiCacheCount(data.aiCacheCount);
      setGeminiConfigured(data.geminiConfigured);
      setGroqConfigured(Boolean(data.groqConfigured));
      setGeminiModel(data.geminiModel);
      try {
        const hasSavedModel = isAllowedAiModel(window.localStorage.getItem('vacradar:selected-model'));
        if (!hasSavedModel && isAllowedAiModel(data.geminiModel)) {
          const opt = getAiModelOption(data.geminiModel);
          setSelectedModel(opt.id);
          setBatchSize(opt.recommendedBatchSize);
          setDelaySec(opt.recommendedDelaySec);
        }
      } catch {
        // Ignore storage errors
      }
      setGeminiUsage(data.geminiUsage);
      setGlobalError(null);
    } catch (err) {
      setGlobalError(err instanceof Error ? err.message : 'Не удалось загрузить рабочую область.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    installGlobalClientErrorLogging();
    logClientAction('ui.app.open', 'Пользователь открыл приложение ВакансияРадар.', {
      details: { viewport: `${window.innerWidth}x${window.innerHeight}` },
    });
    void refreshBootstrap();
  }, [refreshBootstrap]);

  // Poll live job progress while a collection or AI analysis job is running
  const isJobRunning = Boolean(
    activeJob && (activeJob.status === 'running' || activeJob.status === 'stopping'),
  );

  useEffect(() => {
    if (!isJobRunning) return;
    const timer = setInterval(async () => {
      try {
        const res = await fetchJobStatus();
        setActiveJob(res.activeJob);
        setWorkspace(res.workspace);
        setAiCacheCount(res.aiCacheCount);
        setGeminiUsage(res.geminiUsage);
      } catch {
        // Keep polling on transient dev hiccup
      }
    }, 900);
    return () => clearInterval(timer);
  }, [isJobRunning]);

  const analytics = useMemo(
    () =>
      computeAnalytics(
        workspace.vacancies,
        workspace.resumeText,
        workspace.stopWords,
        workspace.synonymGroups,
        workspace.resumeMatchOverrides ?? {},
      ),
    [
      workspace.vacancies,
      workspace.resumeText,
      workspace.stopWords,
      workspace.synonymGroups,
      workspace.resumeMatchOverrides,
    ],
  );

  const stalePromptVacancyIds = useMemo(
    () =>
      workspace.vacancies
        .filter(
          (v) =>
            v.analysisStatus === 'done' &&
            v.source !== 'demo' &&
            v.promptVersion !== CURRENT_PROMPT_VERSION,
        )
        .map((v) => v.id),
    [workspace.vacancies],
  );

  const truncatedDescriptionCount = useMemo(
    () =>
      workspace.vacancies.filter(
        (v) => v.descriptionTruncated || v.description.length > MAX_DESCRIPTION_CHARS,
      ).length,
    [workspace.vacancies],
  );

  async function handleDismissCorruptionWarning() {
    try {
      const res = await dismissCorruptionWarningApi();
      setWorkspace(res.workspace);
    } catch {
      setWorkspace((prev) => ({ ...prev, corruptionWarning: null }));
    }
  }

  async function handleStartCollect(payload: CollectRequestPayload) {
    setGlobalError(null);
    logClientAction('ui.collect.submit', `Нажата кнопка сбора с hh.ru (${payload.mode}).`, {
      category: 'hh',
      details: {
        mode: payload.mode,
        query: payload.query,
        areasCount: payload.areas?.length ?? 0,
        limit: payload.limit,
        includeSimilar: payload.includeSimilar,
        similarLimit: payload.similarLimit,
      },
    });
    const res = await startHhCollection(payload);
    setActiveJob(res.activeJob);
  }

  async function handleAddManual(payload: ManualVacancyPayload) {
    setGlobalError(null);
    const res = await addManualVacancy(payload);
    setWorkspace(res.workspace);
  }

  async function handleDeleteVacancy(id: string) {
    const res = await deleteVacancy(id);
    setWorkspace(res.workspace);
  }

  async function handleClearVacancies() {
    const res = await clearAllVacancies();
    setWorkspace(res.workspace);
  }

  async function handleLoadDemo() {
    setGlobalError(null);
    const res = await loadDemoDataset();
    setWorkspace(res.workspace);
  }

  async function handleStartAnalyze(payload: AnalyzeRequestPayload) {
    setGlobalError(null);
    const finalPayload = buildAnalyzeRequestPayload(
      { model: selectedModel, batchSize, delaySec },
      payload,
    );
    logClientAction('ui.analyze.submit', `Нажата кнопка запуска ИИ-разбора (${finalPayload.model}).`, {
      category: 'gemini',
      details: {
        model: finalPayload.model,
        batchSize: finalPayload.batchSize,
        delayMs: finalPayload.delayMs,
        maxRequests: finalPayload.maxRequests,
        forceReanalyze: Boolean(finalPayload.forceReanalyze),
        vacancyIdsCount: finalPayload.vacancyIds?.length,
      },
    });
    try {
      const res = await startAiAnalysis(finalPayload);
      setActiveJob(res.activeJob);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Не удалось запустить ИИ-разбор.';
      setGlobalError(msg);
      logClientAction('ui.analyze.error', msg, { level: 'error', category: 'gemini', immediate: true });
    }
  }

  async function handleStopJob() {
    logClientAction('ui.job.stop', 'Нажата кнопка «Стоп» для активной задачи.', {
      level: 'warn',
      category: 'job',
      immediate: true,
    });
    try {
      const res = await stopActiveJob();
      setActiveJob(res.activeJob);
    } catch (err) {
      setGlobalError(err instanceof Error ? err.message : 'Не удалось остановить задачу.');
    }
  }

  async function handleClearCache() {
    const res = await clearAiCacheApi();
    setAiCacheCount(res.aiCacheCount);
  }

  async function handleProbeGeminiModel(model: AllowedGeminiModel) {
    logClientAction('ui.gemini.probe', `Нажата кнопка проверки доступности модели ${model}.`, {
      category: 'gemini',
      details: { model },
    });
    const res = await probeGeminiModelApi(model);
    setGeminiUsage(res.geminiUsage);
    return { ok: res.ok, message: res.message };
  }

  async function handleUpdateGeminiLimit(model: AllowedGeminiModel, dailyLimit: number) {
    const res = await updateGeminiLimitsApi({ [model]: dailyLimit });
    setGeminiUsage(res.geminiUsage);
  }

  async function handleResetGeminiUsage() {
    const res = await resetGeminiUsageApi();
    setGeminiUsage(res.geminiUsage);
  }

  async function handleSaveResume(resumeText: string) {
    const res = await saveWorkspaceSettings({ resumeText });
    setWorkspace(res.workspace);
  }

  async function handleSaveStopWords(stopWords: string[]) {
    const res = await saveWorkspaceSettings({ stopWords });
    setWorkspace(res.workspace);
  }

  async function handleSaveSynonyms(synonymGroups: SynonymGroup[]) {
    const res = await saveWorkspaceSettings({ synonymGroups });
    setWorkspace(res.workspace);
  }

  async function handleSetResumeMatchOverride(
    termKey: string,
    decision: ResumeMatchOverride | null,
    phrase?: string,
  ) {
    const next: Record<string, ResumeMatchOverrideEntry> = {
      ...(workspace.resumeMatchOverrides ?? {}),
    };
    const cleanedPhrase = cleanResumePhrase(phrase ?? '');
    if (decision === null || !cleanedPhrase) {
      delete next[termKey];
    } else {
      next[termKey] = {
        decision,
        phrase: cleanedPhrase,
      };
    }
    logClientAction(
      'ui.resume.override',
      decision === null
        ? `Сброшена ручная отметка совпадения для «${termKey}».`
        : `Выбрано «${decision === 'present' ? 'Засчитать' : 'Нет'}» для «${termKey}».`,
      { category: 'workspace', details: { termKey, decision, phrase: cleanedPhrase || undefined } },
    );
    const res = await saveWorkspaceSettings({ resumeMatchOverrides: next });
    setWorkspace(res.workspace);
  }

  async function handleAddStopWord(term: string) {
    if (workspace.stopWords.some((w) => normalizeText(w) === normalizeText(term))) return;
    logClientAction('ui.stopwords.add', `Добавлено стоп-слово: «${term}».`, { category: 'workspace' });
    await handleSaveStopWords([...workspace.stopWords, term]);
  }

  async function handleMergeSynonym(aliasTerm: string, canonicalTerm: string) {
    logClientAction('ui.synonyms.merge', `Склейка синонима «${aliasTerm}» → «${canonicalTerm}».`, {
      category: 'workspace',
    });
    const normCanonical = normalizeText(canonicalTerm);
    const existing = workspace.synonymGroups.find(
      (g) => normalizeText(g.canonical) === normCanonical,
    );
    let next: SynonymGroup[];
    if (existing) {
      next = workspace.synonymGroups.map((g) =>
        g.id === existing.id
          ? { ...g, aliases: Array.from(new Set([...g.aliases, aliasTerm])) }
          : g,
      );
    } else {
      next = [
        { id: `syn-${Date.now()}`, canonical: canonicalTerm, aliases: [aliasTerm] },
        ...workspace.synonymGroups,
      ];
    }
    await handleSaveSynonyms(next);
  }

  function handleQuickExportExcel() {
    if (workspace.vacancies.length === 0) return;
    logClientAction('export.excel.download', `Выгрузка Excel (${workspace.vacancies.length} вак., ${analytics.textKeywords.length} слов, ${analytics.hhTags.length} тегов hh).`, {
      category: 'export',
      details: {
        vacanciesCount: workspace.vacancies.length,
        textKeywordsCount: analytics.textKeywords.length,
        hhTagsCount: analytics.hhTags.length,
      },
    });
    const bytes = buildExcelWorkbookBytes({
      analytics,
      vacancies: workspace.vacancies,
      stopWords: workspace.stopWords,
      synonymGroups: workspace.synonymGroups,
      lastCollectionNotice: workspace.lastCollectionNotice,
      lastAnalysisNotice: workspace.lastAnalysisNotice,
    });
    const blob = new Blob([bytes.buffer as ArrayBuffer], {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    triggerFileDownload(blob, `hh-analiz-${new Date().toISOString().slice(0, 10)}.xlsx`);
  }

  const navItems: Array<{
    id: SectionId;
    label: string;
    icon: typeof Briefcase;
    count?: string;
  }> = [
    {
      id: 'collect',
      label: 'Сбор вакансий',
      icon: Briefcase,
      count: String(analytics.totalVacancies),
    },
    {
      id: 'table',
      label: 'Таблица требований',
      icon: Columns2,
      count: `${analytics.textKeywords.length}/${analytics.hhTags.length}`,
    },
    {
      id: 'resume',
      label: 'Сравнение с резюме',
      icon: FileCheck2,
      count: workspace.resumeText.trim()
        ? `${analytics.textKeywords.filter((k) => k.group !== 'conditions' && k.inResume).length}/${analytics.textKeywords.filter((k) => k.group !== 'conditions').length}`
        : undefined,
    },
    {
      id: 'titles',
      label: 'Названия должностей',
      icon: BarChart3,
      count: String(analytics.titleStats.exactTitles.length),
    },
    {
      id: 'export',
      label: 'Экспорт и словари',
      icon: SlidersHorizontal,
    },
    {
      id: 'logs',
      label: 'Журнал действий',
      icon: ScrollText,
    },
  ];

  const sidebarContent = (
    <div className="flex h-full flex-col justify-between bg-white">
      <div>
        <div className="flex h-14 items-center justify-between border-b border-slate-200 px-5">
          <span className="font-[var(--font-display)] text-base font-bold tracking-tight text-slate-900 whitespace-nowrap">
            ВакансияРадар
          </span>
          <button
            type="button"
            aria-label="Закрыть меню"
            onClick={() => setMobileMenuOpen(false)}
            className="rounded p-1 text-slate-500 hover:bg-slate-100 lg:hidden cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <nav aria-label="Разделы приложения" className="p-3 space-y-1">
          {navItems.map((item) => {
            const Icon = item.icon;
            const active = section === item.id;
            return (
              <button
                key={item.id}
                type="button"
                aria-current={active ? 'page' : undefined}
                onClick={() => {
                  if (section !== item.id) {
                    logClientAction('ui.section.change', `Переход в раздел «${item.label}».`, {
                      details: { from: section, to: item.id },
                    });
                  }
                  setSection(item.id);
                  setMobileMenuOpen(false);
                }}
                className={`flex w-full items-center justify-between gap-2 rounded-md px-3 py-2 text-left text-xs font-medium transition-colors cursor-pointer ${
                  active
                    ? 'bg-blue-50 text-blue-800'
                    : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
                }`}
              >
                <span className="flex items-center gap-2.5 truncate">
                  <Icon className={`h-4 w-4 shrink-0 ${active ? 'text-blue-700' : 'text-slate-400'}`} />
                  <span className="truncate">{item.label}</span>
                </span>
                {item.count !== undefined && (
                  <span className="font-mono text-[11px] tabular-nums text-slate-400 shrink-0">
                    {item.count}
                  </span>
                )}
              </button>
            );
          })}
        </nav>
      </div>

      <div className="border-t border-slate-200 px-5 py-4 text-[11px] text-slate-500 space-y-1">
        <div className="flex items-center justify-between">
          <span>Вакансий в базе</span>
          <span className="font-mono tabular-nums text-slate-800">{analytics.totalVacancies}</span>
        </div>
        <div className="flex items-center justify-between">
          <span>Разобрано ИИ</span>
          <span className="font-mono tabular-nums text-slate-800">{analytics.analyzedVacancies}</span>
        </div>
        <div className="flex items-center justify-between">
          <span>Кэш описаний</span>
          <span className="font-mono tabular-nums text-slate-800">{aiCacheCount}</span>
        </div>
      </div>
    </div>
  );

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 flex">
      {/* Desktop Sidebar */}
      <aside className="hidden lg:block lg:w-64 lg:shrink-0 border-r border-slate-200 bg-white sticky top-0 h-screen">
        {sidebarContent}
      </aside>

      {/* Mobile Drawer */}
      {mobileMenuOpen && (
        <div className="fixed inset-0 z-40 flex lg:hidden">
          <div
            className="fixed inset-0 bg-slate-900/30"
            onClick={() => setMobileMenuOpen(false)}
            aria-hidden="true"
          />
          <aside className="relative z-50 w-64 max-w-[82vw] border-r border-slate-200 bg-white h-full shadow-lg">
            {sidebarContent}
          </aside>
        </div>
      )}

      {/* Main Content Area */}
      <div className="flex min-w-0 flex-1 flex-col">
        {/* Top Header Bar */}
        <header className="sticky top-0 z-20 flex h-14 items-center justify-between gap-4 border-b border-slate-200 bg-white px-4 sm:px-6">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              aria-label="Открыть навигацию"
              onClick={() => setMobileMenuOpen(true)}
              className="rounded-md p-1.5 text-slate-600 hover:bg-slate-100 lg:hidden cursor-pointer"
            >
              <Menu className="h-5 w-5" />
            </button>
            <div className="flex items-center gap-2 text-sm min-w-0">
              <span className="hidden sm:inline text-slate-400 whitespace-nowrap">hh.ru</span>
              <span className="hidden sm:inline text-slate-300" aria-hidden="true">/</span>
              <h1 className="font-semibold text-slate-900 truncate">
                {SECTION_META[section].title}
              </h1>
            </div>
          </div>

          <div className="flex items-center gap-2.5 shrink-0">
            {isJobRunning ? (
              <button
                type="button"
                onClick={handleStopJob}
                className="inline-flex items-center gap-1.5 rounded-md border border-red-300 bg-white px-3.5 py-1.5 text-xs font-medium text-red-700 hover:bg-red-50 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Square className="h-3.5 w-3.5 fill-current" />
                Стоп
              </button>
            ) : (
              <button
                type="button"
                disabled={workspace.vacancies.length === 0}
                onClick={handleQuickExportExcel}
                className="inline-flex items-center gap-1.5 rounded-md bg-blue-700 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-blue-800 disabled:opacity-40 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <FileSpreadsheet className="h-3.5 w-3.5" />
                Экспорт Excel
              </button>
            )}
          </div>
        </header>

        {/* Viewport Body */}
        <main className="mx-auto w-full max-w-[1360px] flex-1 px-4 py-6 sm:px-6">
          {globalError && (
            <div role="alert" className="mb-5 flex items-center justify-between gap-3 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-xs text-red-800">
              <span>{globalError}</span>
              <button
                type="button"
                aria-label="Скрыть сообщение об ошибке"
                onClick={() => setGlobalError(null)}
                className="rounded p-1 hover:bg-red-100 cursor-pointer"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          <IncompleteBanner
            analytics={analytics}
            activeJob={activeJob}
            lastCollectionNotice={workspace.lastCollectionNotice}
            lastAnalysisNotice={workspace.lastAnalysisNotice}
            corruptionWarning={workspace.corruptionWarning}
            stalePromptCount={stalePromptVacancyIds.length}
            truncatedDescriptionCount={truncatedDescriptionCount}
            selectedModel={selectedModel}
            onDismissCorruptionWarning={() => void handleDismissCorruptionWarning()}
            onReanalyzeStale={() =>
              void handleStartAnalyze({
                vacancyIds: stalePromptVacancyIds,
                forceReanalyze: true,
                model: selectedModel,
                batchSize,
                delayMs: Math.round(delaySec * 1000),
              })
            }
            onStopJob={handleStopJob}
            onRetryFailed={() =>
              void handleStartAnalyze({
                vacancyIds: workspace.vacancies
                  .filter((v) => v.analysisStatus === 'failed')
                  .map((v) => v.id),
                model: selectedModel,
                batchSize,
                delayMs: Math.round(delaySec * 1000),
              })
            }
            onAnalyzePending={() =>
              void handleStartAnalyze({
                onlyFailedOrPending: true,
                model: selectedModel,
                batchSize,
                delayMs: Math.round(delaySec * 1000),
              })
            }
          />

          {loading ? (
            <div className="space-y-4">
              <div className="h-36 animate-pulse rounded-lg border border-slate-200 bg-white" />
              <div className="h-64 animate-pulse rounded-lg border border-slate-200 bg-white" />
            </div>
          ) : (
            <>
              {section === 'collect' && (
                <CollectorView
                  vacancies={workspace.vacancies}
                  analytics={analytics}
                  activeJob={activeJob}
                  aiCacheCount={aiCacheCount}
                  geminiConfigured={geminiConfigured}
                  groqConfigured={groqConfigured}
                  selectedModel={selectedModel}
                  batchSize={batchSize}
                  delaySec={delaySec}
                  geminiUsage={geminiUsage}
                  onSelectModel={handleSelectModel}
                  onSelectProvider={handleSelectProvider}
                  onChangeBatchSize={handleChangeBatchSize}
                  onChangeDelaySec={handleChangeDelaySec}
                  onStartCollect={handleStartCollect}
                  onAddManual={handleAddManual}
                  onDeleteVacancy={handleDeleteVacancy}
                  onClearVacancies={handleClearVacancies}
                  onLoadDemo={handleLoadDemo}
                  onStartAnalyze={handleStartAnalyze}
                  onClearCache={handleClearCache}
                  onProbeGeminiModel={handleProbeGeminiModel}
                  onUpdateGeminiLimit={handleUpdateGeminiLimit}
                  onResetGeminiUsage={handleResetGeminiUsage}
                />
              )}

              {section === 'table' && (
                <TwoColumnTableView
                  analytics={analytics}
                  vacancies={workspace.vacancies}
                  stopWords={workspace.stopWords}
                  synonymGroups={workspace.synonymGroups}
                  onAddStopWord={handleAddStopWord}
                  onMergeSynonym={handleMergeSynonym}
                />
              )}

              {section === 'resume' && (
                <ResumeCompareView
                  resumeText={workspace.resumeText}
                  analytics={analytics}
                  onSaveResume={handleSaveResume}
                  onSetMatchOverride={handleSetResumeMatchOverride}
                />
              )}

              {section === 'titles' && (
                <TitleStatsView titleStats={analytics.titleStats} />
              )}

              {section === 'export' && (
                <ExportAndDictionariesView
                  analytics={analytics}
                  vacancies={workspace.vacancies}
                  stopWords={workspace.stopWords}
                  synonymGroups={workspace.synonymGroups}
                  lastCollectionNotice={workspace.lastCollectionNotice}
                  lastAnalysisNotice={workspace.lastAnalysisNotice}
                  onSaveStopWords={handleSaveStopWords}
                  onSaveSynonyms={handleSaveSynonyms}
                />
              )}

              {section === 'logs' && <ActivityLogView />}
            </>
          )}
        </main>
      </div>
    </div>
  );
}
