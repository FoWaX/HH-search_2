import { Fragment, useEffect, useState, type FormEvent } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Database,
  ExternalLink,
  FileText,
  Link2,
  Play,
  RefreshCw,
  Search,
  Trash2,
} from 'lucide-react';
import { fetchAnalysisEstimate } from '../lib/api';
import {
  HH_AREA_OPTIONS,
  HH_EXPERIENCE_OPTIONS,
  KEYWORD_GROUP_LABELS,
  REQUIREMENT_LEVEL_LABELS,
} from '../shared/constants';
import type {
  ActiveJobState,
  AllowedGeminiModel,
  AnalysisEstimate,
  AnalyticsSummary,
  AnalyzeRequestPayload,
  CollectRequestPayload,
  GeminiUsageSnapshot,
  ManualVacancyPayload,
  Vacancy,
} from '../shared/types';
import { GeminiBudgetPanel } from './GeminiBudgetPanel';

type CollectTab = 'search' | 'urls' | 'manual';

interface CollectorViewProps {
  vacancies: Vacancy[];
  analytics: AnalyticsSummary;
  activeJob: ActiveJobState | null;
  aiCacheCount: number;
  geminiConfigured: boolean;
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
  const [area, setArea] = useState('1');
  const [experience, setExperience] = useState('between3And6');
  const [limit, setLimit] = useState(15);
  const [includeSimilar, setIncludeSimilar] = useState(false);
  const [similarPerVacancy, setSimilarPerVacancy] = useState(2);

  // URLs form
  const [urlsText, setUrlsText] = useState('');
  const [urlsIncludeSimilar, setUrlsIncludeSimilar] = useState(false);

  // Manual form
  const [manualTitle, setManualTitle] = useState('');
  const [manualCompany, setManualCompany] = useState('');
  const [manualArea, setManualArea] = useState('Москва');
  const [manualExperience, setManualExperience] = useState('От 3 до 6 лет');
  const [manualUrl, setManualUrl] = useState('');
  const [manualSkills, setManualSkills] = useState('');
  const [manualDescription, setManualDescription] = useState('');

  // Gemini batch config & pre-flight budget
  const [selectedModel, setSelectedModel] = useState<AllowedGeminiModel>(
    geminiModel === 'gemini-3.5-flash-lite' ? 'gemini-3.5-flash-lite' : 'gemini-4-hydrogen',
  );
  const [batchSize, setBatchSize] = useState(3);
  const [delaySec, setDelaySec] = useState(4.5);
  const [estimate, setEstimate] = useState<AnalysisEstimate | null>(null);
  const [probingModel, setProbingModel] = useState<AllowedGeminiModel | null>(null);
  const [probeFeedback, setProbeFeedback] = useState<{ ok: boolean; message: string } | null>(null);

  // Expanded vacancy row
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);

  const isBusy = Boolean(activeJob && (activeJob.status === 'running' || activeJob.status === 'stopping'));
  const pendingOrFailedCount = analytics.pendingVacancies + analytics.failedVacancies;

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

  async function handleSearchSubmit(e: FormEvent) {
    e.preventDefault();
    setFormError(null);
    setFormSuccess(null);
    if (!query.trim()) {
      setFormError('Введите поисковый запрос, например: «Frontend разработчик» или «Аналитик данных».');
      return;
    }
    try {
      await onStartCollect({
        mode: 'search',
        query: query.trim(),
        area,
        experience,
        limit,
        includeSimilar,
        similarPerVacancy,
      });
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Не удалось запустить сбор.');
    }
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
    try {
      await onStartCollect({
        mode: 'urls',
        urls,
        includeSimilar: urlsIncludeSimilar,
        similarPerVacancy: 2,
      });
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Не удалось запустить загрузку по ссылкам.');
    }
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

          {tab === 'search' && (
            <form onSubmit={handleSearchSubmit} className="space-y-4">
              <div className="grid grid-cols-1 gap-4 md:grid-cols-12">
                <div className="md:col-span-5">
                  <label htmlFor="hh-query" className="block text-xs font-medium text-slate-700">
                    Поисковый запрос
                  </label>
                  <input
                    id="hh-query"
                    type="text"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder="Например: Frontend разработчик React"
                    className="mt-1.5 w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/20"
                  />
                </div>

                <div className="md:col-span-3">
                  <label htmlFor="hh-area" className="block text-xs font-medium text-slate-700">
                    Регион
                  </label>
                  <select
                    id="hh-area"
                    value={area}
                    onChange={(e) => setArea(e.target.value)}
                    className="mt-1.5 w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/20"
                  >
                    {HH_AREA_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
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
                    Лимит вакансий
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
                    Добавлять похожие вакансии
                  </label>
                  {includeSimilar && (
                    <label className="inline-flex items-center gap-2 text-xs text-slate-600">
                      <span>Похожих на 1 вакансию:</span>
                      <select
                        value={similarPerVacancy}
                        onChange={(e) => setSimilarPerVacancy(Number(e.target.value))}
                        className="rounded border border-slate-300 bg-white px-2 py-1 font-mono text-xs tabular-nums"
                      >
                        <option value={1}>1</option>
                        <option value={2}>2</option>
                        <option value={3}>3</option>
                      </select>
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
                Публичный поиск через API hh.ru закрыт, поэтому сбор обращается к веб-страницам hh.ru с паузами и без обхода защиты. Если hh.ru запросит капчу или ограничит доступ, сбор сразу остановится, сохранив уже собранные вакансии — остальные можно добавить по ссылкам или вручную.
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
                <label className="inline-flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={urlsIncludeSimilar}
                    onChange={(e) => setUrlsIncludeSimilar(e.target.checked)}
                    className="h-4 w-4 rounded border-slate-300 text-blue-700 focus:ring-blue-600"
                  />
                  Также подтянуть похожие вакансии для загруженных ссылок
                </label>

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

      {/* Gemini Batch Processing Bar */}
      <section className="rounded-lg border border-slate-200 bg-white overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-4 px-5 py-4">
          <div className="space-y-1">
            <h2 className="text-sm font-semibold text-slate-900">
              Пакетный ИИ-разбор описаний (Gemini API)
            </h2>
            <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500">
              <span>
                Ключ на сервере:{' '}
                <strong className={geminiConfigured ? 'font-medium text-emerald-700' : 'font-medium text-amber-700'}>
                  {geminiConfigured ? 'подключён' : 'не задан в .env'}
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
            <label className="inline-flex items-center gap-1.5 text-xs text-slate-600">
              <span>Модель:</span>
              <select
                aria-label="Модель Gemini"
                value={selectedModel}
                onChange={(e) => setSelectedModel(e.target.value as AllowedGeminiModel)}
                className="rounded border border-slate-300 bg-white px-2 py-1.5 font-mono text-xs text-slate-900"
              >
                <option value="gemini-4-hydrogen">gemini-4-hydrogen</option>
                <option value="gemini-3.5-flash-lite">gemini-3.5-flash-lite</option>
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
                <option value={4}>4 вак.</option>
                <option value={5}>5 вак.</option>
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
          selectedModel={selectedModel}
          batchSize={batchSize}
          geminiConfigured={geminiConfigured}
          isBusy={isBusy}
          probingModel={probingModel}
          probeFeedback={probeFeedback}
          onSelectModel={setSelectedModel}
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
            <div className="flex items-center gap-2">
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
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-sm">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-500">
                  <th className="py-2.5 pl-5 pr-3">Должность и компания</th>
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
                            <div className="min-w-0">
                              <div className="font-medium text-slate-900" title={v.title}>
                                {v.title}
                              </div>
                              <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-slate-500">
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
                            </div>
                          </div>
                        </td>

                        <td className="px-3 py-3 align-middle text-xs text-slate-600 whitespace-nowrap">
                          {SOURCE_LABELS[v.source]}
                        </td>

                        <td className="px-3 py-3 align-middle text-right font-mono text-xs tabular-nums text-slate-700 whitespace-nowrap">
                          {v.keySkills.length}
                        </td>

                        <td className="px-3 py-3 align-middle text-right font-mono text-xs tabular-nums text-slate-700 whitespace-nowrap">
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

                            <div>
                              <p className="font-semibold text-slate-700">
                                Теги ключевых навыков hh.ru ({v.keySkills.length})
                              </p>
                              <p className="mt-1 text-slate-600">
                                {v.keySkills.length > 0 ? v.keySkills.join(' · ') : 'Теги не указаны в вакансии'}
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
