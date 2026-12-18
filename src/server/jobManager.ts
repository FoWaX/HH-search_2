import {
  CURRENT_PROMPT_VERSION,
  MAX_BATCH_CHARS,
  MAX_BATCH_ITEMS,
  MAX_DESCRIPTION_CHARS,
  MAX_GROQ_BATCH_CHARS,
  MAX_SEARCH_QUERIES,
  formatSearchQueryLabel,
  getExperienceLabel,
  getProviderForModel,
} from '../shared/constants';
import type {
  ActiveJobState,
  AllowedGeminiModel,
  AnalyzeRequestPayload,
  CollectRequestPayload,
  IncompleteReason,
  RunNotice,
  SearchQueryProgress,
  Vacancy,
} from '../shared/types';
import {
  analyzeVacancyBatch,
  buildAnalysisBatches,
  classifyGeminiError,
  computeDescriptionHash,
  executeBatchWithSplitRecovery,
  isGemini503Error,
  isModelConfigured,
  resolveGeminiModel,
} from './geminiAnalyzer';
import {
  buildHhSearchUrl,
  extractVacancyIdFromInput,
  fetchHhSafe,
  fetchHhVacancyDetails,
  fetchSimilarVacancyIds,
  normalizeAreaIds,
  parseHhSearchHtml,
} from './hhParser';
import {
  getCachedExtraction,
  loadWorkspace,
  recordGeminiCallOutcome,
  saveWorkspace,
  setCachedExtraction,
} from './storage';
import { appendActivityLog } from './activityLogger';
import {
  DEFAULT_AI_REQUEST_TIMEOUT_MS,
  isAbortError,
  runWithAbortAndTimeout,
} from './requestControl';

export interface CollectionRunnerDeps {
  fetchSearchPage: typeof fetchHhSafe;
  fetchVacancyDetail: typeof fetchHhVacancyDetails;
  fetchSimilarIds: typeof fetchSimilarVacancyIds;
  upsertVacancies: (items: Vacancy[]) => void;
  replaceVacancies: (items: Vacancy[]) => void;
  recordNotice: (notice: RunNotice) => void;
  sleep: (ms: number, signal: AbortSignal) => Promise<boolean>;
}

export interface AnalysisRunnerDeps {
  loadWs: typeof loadWorkspace;
  saveWs: typeof saveWorkspace;
  getCached: typeof getCachedExtraction;
  setCached: typeof setCachedExtraction;
  isConfigured: (model?: AllowedGeminiModel) => boolean;
  runBatch: (
    vacancies: Vacancy[],
    model?: AllowedGeminiModel,
    signal?: AbortSignal,
    timeoutMs?: number,
  ) => ReturnType<typeof analyzeVacancyBatch>;
  recordOutcome: typeof recordGeminiCallOutcome;
  recordNotice: (notice: RunNotice) => void;
  sleep: (ms: number, signal: AbortSignal) => Promise<boolean>;
  requestTimeoutMs: number;
}

export const GEMINI_BATCH_MAX_ATTEMPTS = 3;
export const GEMINI_503_RETRY_DELAY_MS = 30_000;

let activeJob: ActiveJobState | null = null;
let activeAbortController: AbortController | null = null;

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export function getActiveJob(): ActiveJobState | null {
  return activeJob;
}

/** Test/internal helper to seed or clear in-memory activeJob cleanly. */
export function _setActiveJobForTest(job: ActiveJobState | null, controller: AbortController | null = null): void {
  activeJob = job;
  activeAbortController = controller;
}

export function requestStopActiveJob(options?: {
  persistNotice?: (kind: ActiveJobState['kind'], notice: RunNotice) => void;
}): ActiveJobState | null {
  if (!activeJob) return null;

  if (activeJob.status === 'running') {
    appendActivityLog({
      category: 'job',
      level: 'warn',
      action: 'job.stop.requested',
      message: `Пользователь нажал «Стоп» для задачи ${activeJob.kind} (${activeJob.completed}/${activeJob.total}).`,
      details: { jobId: activeJob.id, kind: activeJob.kind, completed: activeJob.completed, total: activeJob.total },
    });
    activeJob = {
      ...activeJob,
      status: 'stopping',
      stage: 'Останавливаем текущий запрос и сохраняем уже полученные данные… Если API не отвечает, нажмите «Остановить принудительно».',
    };
    activeAbortController?.abort();
    return activeJob;
  }

  if (activeJob.status === 'stopping') {
    const stoppedJob = activeJob;
    const message = `Задача принудительно остановлена пользователем. Сохранено ${stoppedJob.completed} из ${stoppedJob.total}.`;
    appendActivityLog({
      category: 'job',
      level: 'warn',
      action: 'job.stop.forced',
      message,
      details: { jobId: stoppedJob.id, kind: stoppedJob.kind, completed: stoppedJob.completed, total: stoppedJob.total },
    });
    activeAbortController?.abort();
    activeAbortController = null;

    const notice: RunNotice = {
      id: `notice-${Date.now()}`,
      kind: stoppedJob.kind,
      status: 'stopped',
      reason: 'stopped_by_user',
      message,
      completedCount: stoppedJob.completed,
      expectedCount: stoppedJob.total,
      timestamp: new Date().toISOString(),
    };
    if (options?.persistNotice) {
      options.persistNotice(stoppedJob.kind, notice);
    } else {
      try {
        const ws = loadWorkspace();
        if (stoppedJob.kind === 'collection') {
          ws.lastCollectionNotice = notice;
        } else {
          ws.lastAnalysisNotice = notice;
        }
        saveWorkspace(ws);
      } catch {
        // Never block force-stop if disk write fails
      }
    }

    activeJob = {
      ...stoppedJob,
      status: 'stopped',
      stage: message,
      reason: 'stopped_by_user',
      warningMessage: message,
      finishedAt: new Date().toISOString(),
    };
    return activeJob;
  }

  return activeJob;
}

function upsertVacanciesIntoWorkspace(newItems: Vacancy[]): void {
  const ws = loadWorkspace();
  const byId = new Map<string, Vacancy>();
  for (const v of ws.vacancies) {
    byId.set(v.id, v);
  }
  for (const incoming of newItems) {
    const existing = byId.get(incoming.id);
    if (existing && existing.analysisStatus === 'done' && existing.description === incoming.description) {
      // Preserve existing AI analysis if description hasn't changed
      byId.set(incoming.id, {
        ...incoming,
        analysisStatus: existing.analysisStatus,
        analyzedAt: existing.analyzedAt,
        promptVersion: existing.promptVersion,
        descriptionTruncated: existing.descriptionTruncated,
        truncatedFromChars: existing.truncatedFromChars,
        extractedKeywords: existing.extractedKeywords,
        droppedHallucinatedCount: existing.droppedHallucinatedCount,
        droppedHallucinatedTerms: existing.droppedHallucinatedTerms,
        fromCache: existing.fromCache,
      });
    } else {
      byId.set(incoming.id, incoming);
    }
  }
  ws.vacancies = Array.from(byId.values());
  saveWorkspace(ws);
}

function replaceVacanciesInWorkspace(newItems: Vacancy[]): void {
  const ws = loadWorkspace();
  const prevCount = ws.vacancies.length;
  const prevById = new Map<string, Vacancy>();
  for (const v of ws.vacancies) {
    prevById.set(v.id, v);
  }
  const nextVacancies: Vacancy[] = newItems.map((incoming) => {
    const existing = prevById.get(incoming.id);
    if (existing && existing.analysisStatus === 'done' && existing.description === incoming.description) {
      return {
        ...incoming,
        analysisStatus: existing.analysisStatus,
        analyzedAt: existing.analyzedAt,
        promptVersion: existing.promptVersion,
        descriptionTruncated: existing.descriptionTruncated,
        truncatedFromChars: existing.truncatedFromChars,
        extractedKeywords: existing.extractedKeywords,
        droppedHallucinatedCount: existing.droppedHallucinatedCount,
        droppedHallucinatedTerms: existing.droppedHallucinatedTerms,
        fromCache: existing.fromCache,
      };
    }
    return incoming;
  });
  ws.vacancies = nextVacancies;
  ws.lastAnalysisNotice = null;
  saveWorkspace(ws);
  appendActivityLog({
    category: 'workspace',
    level: 'info',
    action: 'vacancies.replace_committed',
    message: `Предыдущая выборка (${prevCount} вак.) заменена новой выборкой (${nextVacancies.length} вак.).`,
    details: { removedCount: prevCount, newCount: nextVacancies.length },
  });
}

function recordCollectionNotice(notice: RunNotice): void {
  const ws = loadWorkspace();
  ws.lastCollectionNotice = notice;
  saveWorkspace(ws);
}

function recordAnalysisNotice(notice: RunNotice): void {
  const ws = loadWorkspace();
  ws.lastAnalysisNotice = notice;
  saveWorkspace(ws);
}

interface NormalizedSearchEntry {
  index: number; // 1-based
  query: string;
  experience: string;
  experienceLabel: string;
  label: string;
  limit: number;
  selectedHhIds?: string[];
}

function normalizeSearchEntries(payload: CollectRequestPayload, fallbackLimit: number): NormalizedSearchEntry[] {
  if (payload.mode !== 'search') return [];
  const rawList =
    Array.isArray(payload.queries) && payload.queries.length > 0
      ? payload.queries.slice(0, MAX_SEARCH_QUERIES)
      : [
          {
            query: payload.query ?? '',
            experience: payload.experience ?? '',
            limit: fallbackLimit,
            selectedHhIds: payload.selectedHhIds,
          },
        ];

  const entries: NormalizedSearchEntry[] = [];
  for (const raw of rawList) {
    const query = (raw.query ?? '').trim();
    const selectedHhIds = Array.isArray(raw.selectedHhIds)
      ? raw.selectedHhIds.map((id) => String(id).trim()).filter((id) => /^\d{5,12}$/.test(id))
      : undefined;
    if (!query && (!selectedHhIds || selectedHhIds.length === 0)) continue;
    const experience = (raw.experience ?? '').trim();
    const experienceLabel = getExperienceLabel(experience);
    const label = formatSearchQueryLabel(query, experience);
    const limit = Math.max(1, Math.min(60, Number(raw.limit) || fallbackLimit));
    entries.push({
      index: entries.length + 1,
      query,
      experience,
      experienceLabel,
      label,
      limit,
      selectedHhIds: selectedHhIds && selectedHhIds.length > 0 ? selectedHhIds : undefined,
    });
  }
  return entries;
}

export function startCollectionJob(payload: CollectRequestPayload): {
  started: boolean;
  error?: string;
  job?: ActiveJobState;
} {
  if (activeJob && (activeJob.status === 'running' || activeJob.status === 'stopping')) {
    return { started: false, error: 'Уже выполняется другая задача. Дождитесь завершения или нажмите «Стоп».' };
  }

  // Note: replaceExisting is intentionally deferred inside runCollection until at least one new vacancy is fetched,
  // so old vacancies are never lost if search fails or hits a captcha before fetching anything.

  const controller = new AbortController();
  activeAbortController = controller;

  const jobId = `collect-${Date.now()}`;
  const limit = Math.max(1, Math.min(60, Number(payload.limit) || 15));
  const similarLimit = payload.includeSimilar
    ? Math.max(1, Math.min(50, Number(payload.similarLimit) || 10))
    : 0;
  const searchEntries = normalizeSearchEntries(payload, limit);
  const queryProgress: SearchQueryProgress[] | undefined =
    searchEntries.length > 0
      ? searchEntries.map((e) => ({
          index: e.index,
          query: e.query,
          experience: e.experience,
          experienceLabel: e.experienceLabel,
          label: e.label,
          status: 'pending',
          foundCount: e.selectedHhIds ? e.selectedHhIds.length : 0,
          collectedCount: 0,
          duplicatesSkipped: 0,
          failedCount: 0,
        }))
      : undefined;

  const initialPrimaryTotal =
    payload.mode === 'urls'
      ? (payload.urls?.length ?? 0)
      : searchEntries.reduce((acc, e) => acc + (e.selectedHhIds ? e.selectedHhIds.length : e.limit), 0);
  const initialTotal = initialPrimaryTotal + similarLimit;

  activeJob = {
    id: jobId,
    kind: 'collection',
    status: 'running',
    stage:
      payload.mode === 'search'
        ? searchEntries.length > 1
          ? `Подготовка поиска по ${searchEntries.length} запросам hh.ru…`
          : 'Запрос выдачи hh.ru…'
        : 'Проверка ссылок hh.ru…',
    completed: 0,
    total: initialTotal,
    failed: 0,
    fromCache: 0,
    queryProgress,
    startedAt: new Date().toISOString(),
  };

  void runCollection(payload, limit, similarLimit, controller.signal);

  return { started: true, job: activeJob };
}

export async function runCollection(
  payload: CollectRequestPayload,
  limit: number,
  similarLimit: number,
  signal: AbortSignal,
  depsOverrides?: Partial<CollectionRunnerDeps>,
): Promise<{
  collectedPrimary: number;
  collectedSimilar: number;
  failedCount: number;
  stopReason?: IncompleteReason;
  warningMessage?: string;
  queryProgress?: SearchQueryProgress[];
}> {
  const deps: CollectionRunnerDeps = {
    fetchSearchPage: depsOverrides?.fetchSearchPage ?? fetchHhSafe,
    fetchVacancyDetail: depsOverrides?.fetchVacancyDetail ?? fetchHhVacancyDetails,
    fetchSimilarIds: depsOverrides?.fetchSimilarIds ?? fetchSimilarVacancyIds,
    upsertVacancies: depsOverrides?.upsertVacancies ?? upsertVacanciesIntoWorkspace,
    replaceVacancies: depsOverrides?.replaceVacancies ?? replaceVacanciesInWorkspace,
    recordNotice: depsOverrides?.recordNotice ?? recordCollectionNotice,
    sleep: depsOverrides?.sleep ?? sleepWithAbort,
  };
  const startedAt = new Date().toISOString();
  let collectedPrimary = 0;
  let collectedSimilar = 0;
  let failedCount = 0;
  let expectedPrimary = limit;
  let stopReason: IncompleteReason | undefined;
  let warningMessage: string | undefined;
  let searchNetworkError: string | undefined;
  const stagedReplacement: Vacancy[] = [];

  const persistCollectedVacancy = (vacancy: Vacancy) => {
    if (payload.replaceExisting) {
      // Stage in memory and only replace existing workspace once collection finishes without captcha/block abort
      stagedReplacement.push(vacancy);
    } else {
      deps.upsertVacancies([vacancy]);
    }
  };

  const selectedAreas = normalizeAreaIds(payload.areas, payload.area);
  const experience = (payload.experience ?? '').trim();
  const searchEntries = normalizeSearchEntries(payload, limit);
  const isMultiQuery = payload.mode === 'search' && searchEntries.length > 1;
  const queryProgress: SearchQueryProgress[] = searchEntries.map((e) => ({
    index: e.index,
    query: e.query,
    experience: e.experience,
    experienceLabel: e.experienceLabel,
    label: e.label,
    status: 'pending',
    foundCount: e.selectedHhIds ? e.selectedHhIds.length : 0,
    collectedCount: 0,
    duplicatesSkipped: 0,
    failedCount: 0,
  }));

  const syncQueryProgressToJob = () => {
    if (activeJob && queryProgress.length > 0) {
      activeJob.queryProgress = queryProgress.map((qp) => ({ ...qp }));
    }
  };
  syncQueryProgressToJob();

  appendActivityLog({
    category: 'hh',
    level: 'info',
    action: 'hh.collect.start',
    message:
      payload.mode === 'urls'
        ? `Запуск загрузки по ссылкам hh.ru (${payload.urls?.length ?? 0} шт., похожих: ${similarLimit}).`
        : isMultiQuery
          ? `Запуск мульти-поиска hh.ru (${searchEntries.length} зап.: ${searchEntries.map((e) => `«${e.label}»`).join(', ')}; похожих: ${similarLimit}).`
          : `Запуск поиска hh.ru по запросу «${payload.query ?? ''}» (лимит: ${limit}, похожих: ${similarLimit}).`,
    details: {
      mode: payload.mode,
      query: payload.query,
      queriesCount: searchEntries.length,
      queries: searchEntries.map((e) => ({
        index: e.index,
        label: e.label,
        limit: e.limit,
        selectedCount: e.selectedHhIds?.length ?? 0,
      })),
      areas: selectedAreas,
      experience: experience || 'any',
      limit,
      includeSimilar: Boolean(payload.includeSimilar),
      similarLimit,
      urlsCount: payload.urls?.length ?? 0,
    },
  });

  try {
    interface QueuedSeed {
      hhId: string;
      source: Vacancy['source'];
      searchQuery?: string;
      searchExperience?: string;
      searchQueryLabel?: string;
      searchQueryIndex?: number;
    }

    const seenIds = new Set<string>();
    const collectedSeeds: Array<{
      hhId: string;
      title: string;
      searchQuery?: string;
      searchExperience?: string;
      searchQueryLabel?: string;
      searchQueryIndex?: number;
    }> = [];
    let totalPlannedPrimary = 0;

    const loadPrimaryItem = async (
      item: QueuedSeed,
      stageLabel: string,
      progressEntry?: SearchQueryProgress,
    ): Promise<'ok' | 'failed' | 'blocked'> => {
      if (activeJob) {
        activeJob.stage = stageLabel;
      }

      const detail = await deps.fetchVacancyDetail(item.hhId, item.source, signal);
      if (detail.block?.blocked) {
        stopReason = detail.block.reason;
        warningMessage = `${detail.block.message} Собрано ${collectedPrimary} основных вакансий.`;
        appendActivityLog({
          category: 'hh',
          level: 'error',
          action: 'hh.vacancy.blocked',
          message: `Блокировка/капча при загрузке вакансии #${item.hhId}: ${detail.block.message}`,
          details: { hhId: item.hhId, reason: detail.block.reason, collectedPrimary },
        });
        return 'blocked';
      }

      if (detail.vacancy) {
        const stamped: Vacancy = {
          ...detail.vacancy,
          searchQuery: item.searchQuery ?? detail.vacancy.searchQuery,
          searchExperience: item.searchExperience ?? detail.vacancy.searchExperience,
          searchQueryLabel: item.searchQueryLabel ?? detail.vacancy.searchQueryLabel,
          searchQueryIndex: item.searchQueryIndex ?? detail.vacancy.searchQueryIndex,
        };
        persistCollectedVacancy(stamped);
        collectedPrimary += 1;
        if (progressEntry) progressEntry.collectedCount += 1;
        collectedSeeds.push({
          hhId: item.hhId,
          title: stamped.title,
          searchQuery: stamped.searchQuery,
          searchExperience: stamped.searchExperience,
          searchQueryLabel: stamped.searchQueryLabel,
          searchQueryIndex: stamped.searchQueryIndex,
        });
        if (activeJob) {
          activeJob.completed = collectedPrimary + collectedSimilar;
          activeJob.failed = failedCount;
        }
        syncQueryProgressToJob();
        return 'ok';
      }

      failedCount += 1;
      if (progressEntry) progressEntry.failedCount += 1;
      appendActivityLog({
        category: 'hh',
        level: 'warn',
        action: 'hh.vacancy.failed',
        message: `Не удалось загрузить или распарсить вакансию #${item.hhId}.`,
        details: { hhId: item.hhId, error: detail.error, queryLabel: item.searchQueryLabel },
      });
      if (activeJob) {
        activeJob.completed = collectedPrimary + collectedSimilar;
        activeJob.failed = failedCount;
      }
      syncQueryProgressToJob();
      return 'failed';
    };

    if (payload.mode === 'urls') {
      const primaryQueue: QueuedSeed[] = [];
      const rawUrls = payload.urls ?? [];
      expectedPrimary = rawUrls.length;
      for (const raw of rawUrls) {
        const hhId = extractVacancyIdFromInput(raw);
        if (!hhId) {
          failedCount += 1;
          continue;
        }
        if (!seenIds.has(hhId)) {
          seenIds.add(hhId);
          primaryQueue.push({ hhId, source: 'hh_url' });
        }
      }
      totalPlannedPrimary = primaryQueue.length;
      if (activeJob) {
        activeJob.total = Math.max(totalPlannedPrimary + similarLimit, expectedPrimary);
        activeJob.failed = failedCount;
      }

      if (primaryQueue.length === 0) {
        stopReason = 'partial_urls';
        warningMessage = 'Не найдено ни одной корректной ссылки формата https://hh.ru/vacancy/123456.';
      } else if (!signal.aborted) {
        for (let i = 0; i < primaryQueue.length; i += 1) {
          if (signal.aborted) {
            stopReason = 'stopped_by_user';
            warningMessage = `Сбор остановлен пользователем после ${collectedPrimary} основных вакансий. Все собранные данные сохранены.`;
            break;
          }
          const item = primaryQueue[i];
          const outcome = await loadPrimaryItem(
            item,
            `Загрузка по ссылкам: вакансия ${i + 1} из ${primaryQueue.length} (#${item.hhId})…`,
          );
          if (outcome === 'blocked') break;
          if (i + 1 < primaryQueue.length) {
            const continued = await deps.sleep(750, signal);
            if (!continued) {
              stopReason = 'stopped_by_user';
              warningMessage = `Сбор остановлен пользователем после ${collectedPrimary} основных вакансий. Все собранные данные сохранены.`;
              break;
            }
          }
        }
      }
    } else {
      // Search mode (single query or sequential multi-query batch up to 6 queries)
      expectedPrimary = 0;
      const estimatedTotal = searchEntries.reduce(
        (acc, e) => acc + (e.selectedHhIds ? e.selectedHhIds.length : e.limit),
        0,
      );
      if (activeJob) {
        activeJob.total = Math.max(estimatedTotal + similarLimit, 1);
      }

      const markRemainingSkipped = (fromIndex: number) => {
        for (let j = fromIndex; j < queryProgress.length; j += 1) {
          if (queryProgress[j].status === 'pending') {
            queryProgress[j].status = 'skipped';
          }
        }
        syncQueryProgressToJob();
      };

      for (let qIdx = 0; qIdx < searchEntries.length; qIdx += 1) {
        const entry = searchEntries[qIdx];
        const qp = queryProgress[qIdx];
        const queryPrefix = isMultiQuery
          ? `Запрос ${entry.index}/${searchEntries.length} «${entry.label}»`
          : `Обычный поиск hh.ru`;

        if (signal.aborted) {
          stopReason = 'stopped_by_user';
          warningMessage = `Сбор остановлен пользователем после ${collectedPrimary} основных вакансий. Все собранные данные сохранены.`;
          qp.status = 'skipped';
          markRemainingSkipped(qIdx + 1);
          break;
        }

        const entryQueue: QueuedSeed[] = [];
        let querySearchError: string | undefined;
        let querySearchNetworkError = false;
        let queryBlocked = false;

        if (entry.selectedHhIds && entry.selectedHhIds.length > 0) {
          let dupCount = 0;
          for (const rawId of entry.selectedHhIds) {
            const hhId = String(rawId).trim();
            if (!/^\d{5,12}$/.test(hhId)) continue;
            if (seenIds.has(hhId)) {
              dupCount += 1;
              continue;
            }
            seenIds.add(hhId);
            entryQueue.push({
              hhId,
              source: 'hh_search',
              searchQuery: entry.query,
              searchExperience: entry.experienceLabel,
              searchQueryLabel: entry.label,
              searchQueryIndex: entry.index,
            });
          }
          qp.foundCount = entryQueue.length;
          qp.duplicatesSkipped = dupCount;
          expectedPrimary += entryQueue.length;
          syncQueryProgressToJob();
        } else {
          qp.status = 'searching';
          syncQueryProgressToJob();
          const maxPages = Math.min(5, Math.ceil(entry.limit / 20) + 1);
          let dupCount = 0;

          for (let page = 0; page < maxPages; page += 1) {
            if (signal.aborted) {
              stopReason = 'stopped_by_user';
              warningMessage = 'Сбор остановлен пользователем. Уже найденные вакансии сохранены.';
              break;
            }

            if (activeJob) {
              activeJob.stage = `${queryPrefix} — страница ${page + 1}…`;
            }

            const searchUrl = buildHhSearchUrl({
              query: entry.query,
              areas: selectedAreas,
              experience: entry.experience,
              page,
              itemsOnPage: 20,
            });
            const res = await deps.fetchSearchPage(searchUrl, signal);

            if (res.block?.blocked) {
              stopReason = res.block.reason;
              warningMessage = `${res.block.message}${collectedPrimary > 0 ? ` Собрано ${collectedPrimary} основных вакансий.` : ''}`;
              querySearchError = res.block.message;
              queryBlocked = true;
              appendActivityLog({
                category: 'hh',
                level: 'error',
                action: 'hh.search.blocked',
                message: `hh.ru ограничил доступ (${queryPrefix}, стр. ${page + 1}): ${res.block.message}`,
                details: { query: entry.query, experience: entry.experience, page: page + 1, status: res.status, reason: res.block.reason, url: searchUrl },
              });
              break;
            }

            if (!res.ok) {
              stopReason = 'network_error';
              querySearchNetworkError = true;
              searchNetworkError = String(res.error || res.status);
              querySearchError = `Сетевая ошибка на стр. ${page + 1} (${searchNetworkError})`;
              warningMessage = `hh.ru вернул сетевую ошибку (${queryPrefix}, стр. ${page + 1}: ${searchNetworkError}). Вы можете вставить ссылки или текст вакансий вручную.`;
              appendActivityLog({
                category: 'hh',
                level: 'error',
                action: 'hh.search.error',
                message: `Ошибка HTTP при поиске hh.ru (${queryPrefix}, стр. ${page + 1}): ${searchNetworkError}`,
                details: { query: entry.query, page: page + 1, status: res.status, error: res.error, url: searchUrl, queuedSoFar: entryQueue.length },
              });
              break;
            }

            const foundIds = parseHhSearchHtml(res.body);
            appendActivityLog({
              category: 'hh',
              level: foundIds.length > 0 ? 'info' : 'warn',
              action: 'hh.search.page',
              message: `${queryPrefix}, стр. #${page + 1}: найдено ${foundIds.length} вакансий.`,
              details: { query: entry.query, experience: entry.experience, page: page + 1, foundCount: foundIds.length, url: searchUrl },
            });
            if (foundIds.length === 0) {
              if (page === 0 && !isMultiQuery) {
                warningMessage =
                  'На странице поиска hh.ru не найдено ссылок на вакансии (возможно, по выбранному запросу и регионам нет выдачи). Попробуйте расширить регионы или вставить ссылки вручную.';
              }
              break;
            }

            for (const id of foundIds) {
              if (entryQueue.length >= entry.limit) break;
              if (seenIds.has(id)) {
                dupCount += 1;
                continue;
              }
              seenIds.add(id);
              entryQueue.push({
                hhId: id,
                source: 'hh_search',
                searchQuery: entry.query,
                searchExperience: entry.experienceLabel,
                searchQueryLabel: entry.label,
                searchQueryIndex: entry.index,
              });
            }

            qp.foundCount = entryQueue.length;
            qp.duplicatesSkipped = dupCount;
            syncQueryProgressToJob();

            if (entryQueue.length >= entry.limit) break;

            const continued = await deps.sleep(1000, signal);
            if (!continued) {
              stopReason = 'stopped_by_user';
              warningMessage = 'Сбор остановлен пользователем.';
              break;
            }
          }

          expectedPrimary += querySearchNetworkError
            ? Math.max(entry.limit, entryQueue.length)
            : entryQueue.length;
        }

        // CRITICAL: If search pagination hit a captcha/block/rate_limit/user-stop, stop immediately (0 detail fetches for this query).
        if (queryBlocked || signal.aborted || stopReason === 'stopped_by_user') {
          qp.status = queryBlocked ? 'error' : 'skipped';
          qp.error = querySearchError;
          markRemainingSkipped(qIdx + 1);
          break;
        }

        totalPlannedPrimary += entryQueue.length;
        const remainingPlanned = searchEntries
          .slice(qIdx + 1)
          .reduce((acc, e) => acc + (e.selectedHhIds ? e.selectedHhIds.length : e.limit), 0);
        if (activeJob) {
          activeJob.total = Math.max(totalPlannedPrimary + remainingPlanned + similarLimit, expectedPrimary + similarLimit);
        }

        if (entryQueue.length === 0) {
          qp.status = querySearchNetworkError ? 'error' : 'done';
          qp.error = querySearchError;
          syncQueryProgressToJob();
          continue;
        }

        qp.status = 'loading';
        syncQueryProgressToJob();

        let stoppedByBlockInQuery = false;
        for (let i = 0; i < entryQueue.length; i += 1) {
          if (signal.aborted) {
            stopReason = 'stopped_by_user';
            warningMessage = `Сбор остановлен пользователем после ${collectedPrimary} основных вакансий. Все собранные данные сохранены.`;
            break;
          }

          const item = entryQueue[i];
          const stageLabel = `${queryPrefix}: загрузка ${i + 1} из ${entryQueue.length} (#${item.hhId})…`;
          const outcome = await loadPrimaryItem(item, stageLabel, qp);
          if (outcome === 'blocked') {
            stoppedByBlockInQuery = true;
            qp.status = 'error';
            qp.error = warningMessage;
            break;
          }

          const hasMoreInBatch = i + 1 < entryQueue.length || qIdx + 1 < searchEntries.length;
          if (hasMoreInBatch) {
            const continued = await deps.sleep(750, signal);
            if (!continued) {
              stopReason = 'stopped_by_user';
              warningMessage = `Сбор остановлен пользователем после ${collectedPrimary} основных вакансий. Все собранные данные сохранены.`;
              break;
            }
          }
        }

        if (stoppedByBlockInQuery || stopReason === 'stopped_by_user') {
          if (!stoppedByBlockInQuery && qp.status === 'loading') {
            qp.status = 'skipped';
          }
          markRemainingSkipped(qIdx + 1);
          break;
        }

        qp.status = querySearchNetworkError || qp.failedCount > 0 ? 'error' : 'done';
        if (querySearchNetworkError) {
          qp.error = querySearchError;
        }
        syncQueryProgressToJob();
      }

      if (stopReason === 'network_error' && searchNetworkError && totalPlannedPrimary > 0 && !isMultiQuery) {
        warningMessage = `Сбор неполный: на странице поиска hh.ru произошла сетевая ошибка (${searchNetworkError}). Загружено ${collectedPrimary} из ${totalPlannedPrimary} уже найденных вакансий.`;
      }
    }

    // Phase 2: Dedicated real similar-vacancies search (from=similar_vacancies&vacancy_id=...)
    // Collects up to exact user-requested `similarLimit` unique similar vacancies across seeds
    if (
      payload.includeSimilar &&
      similarLimit > 0 &&
      !stopReason &&
      !signal.aborted &&
      collectedSeeds.length > 0
    ) {
      const similarCandidates: Array<{
        hhId: string;
        sourceId: string;
        sourceTitle: string;
        searchQuery?: string;
        searchExperience?: string;
        searchQueryLabel?: string;
        searchQueryIndex?: number;
      }> = [];

      // Discover similar vacancy IDs from multiple primary seeds until we have enough candidates
      const maxSeedsToQuery = Math.min(collectedSeeds.length, Math.max(3, Math.ceil(similarLimit / 4)));
      for (let sIdx = 0; sIdx < maxSeedsToQuery && similarCandidates.length < similarLimit; sIdx += 1) {
        if (signal.aborted) {
          stopReason = 'stopped_by_user';
          warningMessage = `Сбор остановлен пользователем. Сохранено ${collectedPrimary} основных и ${collectedSimilar} похожих вакансий.`;
          break;
        }

        const seed = collectedSeeds[sIdx];
        if (activeJob) {
          activeJob.stage = `Поиск похожих вакансий hh.ru на основе «${seed.title.slice(0, 42)}»…`;
        }

        const needed = similarLimit - similarCandidates.length;
        const simRes = await deps.fetchSimilarIds(seed.hhId, Math.max(needed + 5, 15), signal, {
          areas: selectedAreas,
          experience,
          page: 0,
        });

        if (simRes.block?.blocked) {
          stopReason = simRes.block.reason;
          warningMessage = `${simRes.block.message} Основные вакансии (${collectedPrimary}) сохранены.`;
          appendActivityLog({
            category: 'hh',
            level: 'error',
            action: 'hh.similar.blocked',
            message: `Блокировка при поиске похожих вакансий для #${seed.hhId}: ${simRes.block.message}`,
            details: { seedId: seed.hhId, seedTitle: seed.title, reason: simRes.block.reason },
          });
          break;
        }

        appendActivityLog({
          category: 'hh',
          level: 'info',
          action: 'hh.similar.seed',
          message: `Похожие на «${seed.title}» (#${seed.hhId}): найдено ${simRes.ids.length} кандидатов.`,
          details: { seedId: seed.hhId, foundIds: simRes.ids.length, needed },
        });

        for (const simId of simRes.ids) {
          if (similarCandidates.length >= similarLimit) break;
          if (!seenIds.has(simId)) {
            seenIds.add(simId);
            similarCandidates.push({
              hhId: simId,
              sourceId: seed.hhId,
              sourceTitle: seed.title,
              searchQuery: seed.searchQuery,
              searchExperience: seed.searchExperience,
              searchQueryLabel: seed.searchQueryLabel,
              searchQueryIndex: seed.searchQueryIndex,
            });
          }
        }

        if (similarCandidates.length < similarLimit && sIdx + 1 < maxSeedsToQuery) {
          const continued = await deps.sleep(900, signal);
          if (!continued) {
            stopReason = 'stopped_by_user';
            break;
          }
        }
      }

      // Fetch full details (description + ALL key skills) for each discovered similar vacancy
      if (!stopReason && !signal.aborted && similarCandidates.length > 0) {
        const finalTarget = collectedPrimary + similarCandidates.length;
        if (activeJob) {
          activeJob.total = Math.max(finalTarget, totalPlannedPrimary + similarLimit);
        }

        for (let i = 0; i < similarCandidates.length; i += 1) {
          if (signal.aborted) {
            stopReason = 'stopped_by_user';
            warningMessage = `Сбор остановлен пользователем. Сохранено ${collectedPrimary} основных и ${collectedSimilar} похожих вакансий.`;
            break;
          }

          const cand = similarCandidates[i];
          if (activeJob) {
            activeJob.stage = `Похожие вакансии: загрузка ${i + 1} из ${similarCandidates.length} (#${cand.hhId})…`;
          }

          const detail = await deps.fetchVacancyDetail(
            cand.hhId,
            'hh_similar',
            signal,
            cand.sourceId,
            cand.sourceTitle,
          );

          if (detail.block?.blocked) {
            stopReason = detail.block.reason;
            warningMessage = `${detail.block.message} Сохранено ${collectedPrimary} основных и ${collectedSimilar} похожих вакансий.`;
            break;
          }

          if (detail.vacancy) {
            persistCollectedVacancy({
              ...detail.vacancy,
              searchQuery: cand.searchQuery ?? detail.vacancy.searchQuery,
              searchExperience: cand.searchExperience ?? detail.vacancy.searchExperience,
              searchQueryLabel: cand.searchQueryLabel ?? detail.vacancy.searchQueryLabel,
              searchQueryIndex: cand.searchQueryIndex ?? detail.vacancy.searchQueryIndex,
            });
            collectedSimilar += 1;
          } else {
            failedCount += 1;
          }

          if (activeJob) {
            activeJob.completed = collectedPrimary + collectedSimilar;
            activeJob.failed = failedCount;
          }

          if (i + 1 < similarCandidates.length) {
            const continued = await deps.sleep(750, signal);
            if (!continued) {
              stopReason = 'stopped_by_user';
              warningMessage = `Сбор остановлен пользователем. Сохранено ${collectedPrimary} основных и ${collectedSimilar} похожих вакансий.`;
              break;
            }
          }
        }
      }
    }

    // Commit staged replacement only if NOT aborted mid-run by captcha/block/rate_limit;
    // on mid-run captcha/block/rate_limit, preserve old vacancies and merge newly fetched ones safely.
    const abortedByAntiBot =
      stopReason === 'captcha' || stopReason === 'blocked' || stopReason === 'rate_limit';
    if (payload.replaceExisting && stagedReplacement.length > 0) {
      if (abortedByAntiBot) {
        deps.upsertVacancies(stagedReplacement);
        warningMessage = `${warningMessage ? `${warningMessage} ` : ''}Предыдущая выборка сохранена полностью (новые ${stagedReplacement.length} вак. добавлены к ней).`;
      } else {
        deps.replaceVacancies(stagedReplacement);
      }
    }

    const totalCollected = collectedPrimary + collectedSimilar;
    const finalExpected = Math.max(expectedPrimary + similarLimit, totalCollected);
    const isStopped = stopReason === 'stopped_by_user';
    const isIncomplete =
      Boolean(stopReason) || failedCount > 0 || (finalExpected > 0 && totalCollected < finalExpected);

    const status: ActiveJobState['status'] = isStopped
      ? 'stopped'
      : isIncomplete && totalCollected === 0
        ? 'error'
        : isIncomplete
          ? 'partial'
          : 'completed';

    const summaryParts = [`основных: ${collectedPrimary}`];
    if (payload.includeSimilar) {
      summaryParts.push(`похожих: ${collectedSimilar}`);
    }
    const perQuerySummary = isMultiQuery
      ? ` По запросам: ${queryProgress
          .map((qp) => {
            const dupSuffix = qp.duplicatesSkipped > 0 ? `, дублей пропущено: ${qp.duplicatesSkipped}` : '';
            return `«${qp.label}» — ${qp.collectedCount}${dupSuffix}`;
          })
          .join('; ')}.`
      : '';

    const message =
      warningMessage ||
      (failedCount > 0
        ? `Сбор завершён частично: загружено ${totalCollected} (${summaryParts.join(', ')}), не удалось загрузить ${failedCount}.${perQuerySummary}`
        : `Сбор завершён: загружено ${totalCollected} вакансий (${summaryParts.join(', ')}).${perQuerySummary}`);

    deps.recordNotice({
      id: `notice-${Date.now()}`,
      kind: 'collection',
      status,
      reason: stopReason || (failedCount > 0 ? 'partial_urls' : undefined),
      message,
      completedCount: totalCollected,
      expectedCount: finalExpected,
      timestamp: new Date().toISOString(),
    });

    appendActivityLog({
      category: 'hh',
      level: status === 'error' ? 'error' : status === 'completed' ? 'info' : 'warn',
      action: 'hh.collect.finish',
      message,
      details: {
        status,
        reason: stopReason,
        collectedPrimary,
        collectedSimilar,
        failedCount,
        expected: finalExpected,
        areas: selectedAreas,
        queryProgress: queryProgress.length > 0 ? queryProgress : undefined,
      },
    });

    if (activeJob) {
      activeJob = {
        ...activeJob,
        status,
        stage: message,
        completed: totalCollected,
        total: finalExpected,
        failed: failedCount,
        reason: stopReason,
        warningMessage: isIncomplete ? message : undefined,
        queryProgress: queryProgress.length > 0 ? queryProgress.map((qp) => ({ ...qp })) : undefined,
        startedAt,
        finishedAt: new Date().toISOString(),
      };
    }

    return {
      collectedPrimary,
      collectedSimilar,
      failedCount,
      stopReason,
      warningMessage,
      queryProgress: queryProgress.length > 0 ? queryProgress : undefined,
    };
  } catch (err) {
    if (payload.replaceExisting && stagedReplacement.length > 0) {
      deps.upsertVacancies(stagedReplacement);
    }
    const totalCollected = collectedPrimary + collectedSimilar;
    const isAbort = err instanceof Error && err.name === 'AbortError';
    const reason: IncompleteReason = isAbort ? 'stopped_by_user' : 'network_error';
    const msg = isAbort
      ? `Сбор остановлен пользователем. Сохранено ${totalCollected} вакансий.`
      : `Сбой сети при обращении к hh.ru: ${err instanceof Error ? err.message : String(err)}. Сохранено ${totalCollected} вакансий.`;

    deps.recordNotice({
      id: `notice-${Date.now()}`,
      kind: 'collection',
      status: isAbort ? 'stopped' : totalCollected > 0 ? 'partial' : 'error',
      reason,
      message: msg,
      completedCount: totalCollected,
      expectedCount: Math.max(expectedPrimary + similarLimit, totalCollected),
      timestamp: new Date().toISOString(),
    });

    if (activeJob && activeAbortController?.signal === signal) {
      activeJob = {
        ...activeJob,
        status: isAbort ? 'stopped' : 'error',
        stage: msg,
        completed: totalCollected,
        failed: failedCount,
        reason,
        warningMessage: msg,
        finishedAt: new Date().toISOString(),
      };
    }

    return { collectedPrimary, collectedSimilar, failedCount, stopReason: reason, warningMessage: msg };
  } finally {
    if (activeAbortController?.signal === signal) {
      activeAbortController = null;
    }
  }
}

export function startAnalysisJob(payload: AnalyzeRequestPayload): {
  started: boolean;
  error?: string;
  job?: ActiveJobState;
} {
  if (activeJob && (activeJob.status === 'running' || activeJob.status === 'stopping')) {
    return { started: false, error: 'Уже выполняется другая задача. Дождитесь завершения или нажмите «Стоп».' };
  }

  const ws = loadWorkspace();
  let targets = ws.vacancies;

  if (Array.isArray(payload.vacancyIds) && payload.vacancyIds.length > 0) {
    const idSet = new Set(payload.vacancyIds);
    targets = targets.filter((v) => idSet.has(v.id));
  } else if (payload.onlyFailedOrPending !== false) {
    targets = targets.filter((v) => v.analysisStatus !== 'done' || payload.forceReanalyze);
  }

  if (targets.length === 0) {
    return { started: false, error: 'Нет вакансий, требующих ИИ-разбора.' };
  }

  const controller = new AbortController();
  activeAbortController = controller;

  const jobId = `analyze-${Date.now()}`;
  activeJob = {
    id: jobId,
    kind: 'analysis',
    status: 'running',
    stage: 'Проверка локального кэша и подготовка пакетов…',
    completed: 0,
    total: targets.length,
    failed: 0,
    fromCache: 0,
    startedAt: new Date().toISOString(),
  };

  void runAnalysis(targets.map((t) => t.id), payload, controller.signal, undefined, jobId);

  return { started: true, job: activeJob };
}

export async function runAnalysis(
  targetIds: string[],
  payload: AnalyzeRequestPayload,
  signal: AbortSignal,
  depsOverrides?: Partial<AnalysisRunnerDeps>,
  expectedJobId?: string,
): Promise<{
  completed: number;
  failed: number;
  fromCache: number;
  stopReason?: IncompleteReason;
  warningMessage?: string;
}> {
  const deps: AnalysisRunnerDeps = {
    loadWs: depsOverrides?.loadWs ?? loadWorkspace,
    saveWs: depsOverrides?.saveWs ?? saveWorkspace,
    getCached: depsOverrides?.getCached ?? getCachedExtraction,
    setCached: depsOverrides?.setCached ?? setCachedExtraction,
    isConfigured: depsOverrides?.isConfigured ?? isModelConfigured,
    runBatch: depsOverrides?.runBatch ?? analyzeVacancyBatch,
    recordOutcome: depsOverrides?.recordOutcome ?? recordGeminiCallOutcome,
    recordNotice: depsOverrides?.recordNotice ?? recordAnalysisNotice,
    sleep: depsOverrides?.sleep ?? sleepWithAbort,
    requestTimeoutMs: depsOverrides?.requestTimeoutMs ?? DEFAULT_AI_REQUEST_TIMEOUT_MS,
  };

  const isOwnedJob = (): boolean =>
    Boolean(activeJob && (!expectedJobId || activeJob.id === expectedJobId) && activeJob.status !== 'stopped');
  const isAlreadyForceStopped = (): boolean =>
    Boolean(expectedJobId && (!activeJob || activeJob.id !== expectedJobId || activeJob.status === 'stopped'));

  const model = resolveGeminiModel(payload.model);
  const provider = getProviderForModel(model);
  const providerLabel = provider === 'groq' ? 'Groq' : 'Gemini';
  const batchSize = Math.max(1, Math.min(MAX_BATCH_ITEMS, Number(payload.batchSize) || 6));
  const delayMs = Math.max(1000, Math.min(20000, Number(payload.delayMs) || 4500));
  const forceReanalyze = Boolean(payload.forceReanalyze);
  const timeoutSec = Math.max(1, Math.round(deps.requestTimeoutMs / 1000));

  let completed = 0;
  let failed = 0;
  let fromCache = 0;
  let stopReason: IncompleteReason | undefined;
  let warningMessage: string | undefined;

  try {
    const wsInitial = deps.loadWs();
    const targetSet = new Set(targetIds);
    const targetVacancies = wsInitial.vacancies.filter((v) => targetSet.has(v.id));

    const uncached: Vacancy[] = [];

    // Step 1: Resolve cached descriptions instantly (0 Gemini API calls)
    for (const v of targetVacancies) {
      if (!v.description.trim()) {
        const ws = deps.loadWs();
        const found = ws.vacancies.find((item) => item.id === v.id);
        if (found) {
          found.analysisStatus = 'failed';
          found.analysisError = 'Пустой текст описания вакансии.';
          deps.saveWs(ws);
        }
        failed += 1;
        continue;
      }

      const hash = computeDescriptionHash(v.description, model);
      const cached = !forceReanalyze ? deps.getCached(hash) : null;
      if (cached) {
        const ws = deps.loadWs();
        const found = ws.vacancies.find((item) => item.id === v.id);
        if (found) {
          const isTruncated = v.description.length > MAX_DESCRIPTION_CHARS;
          found.extractedKeywords = cached;
          found.analysisStatus = 'done';
          found.analysisError = undefined;
          found.analyzedAt = new Date().toISOString();
          found.promptVersion = CURRENT_PROMPT_VERSION;
          found.descriptionTruncated = isTruncated;
          found.truncatedFromChars = isTruncated ? v.description.length : undefined;
          found.fromCache = true;
          deps.saveWs(ws);
        }
        completed += 1;
        fromCache += 1;
      } else {
        uncached.push(v);
      }
    }

    if (isOwnedJob() && activeJob) {
      activeJob.completed = completed;
      activeJob.failed = failed;
      activeJob.fromCache = fromCache;
    }

    // Step 2: Check provider API key before sending uncached batches
    if (uncached.length > 0 && !deps.isConfigured(model)) {
      stopReason = 'missing_api_key';
      warningMessage =
        provider === 'groq'
          ? 'Переменная GROQ_API_KEY не настроена на сервере. Добавьте бесплатный ключ с console.groq.com в панель Secrets (или .env) и перезапустите сервер. Кэшированные вакансии уже применены.'
          : 'Переменная GEMINI_API_KEY не настроена на сервере. Добавьте бесплатный ключ в .env (или в панель секретов) и перезапустите сервер. Кэшированные вакансии уже применены.';

      const ws = deps.loadWs();
      for (const v of uncached) {
        const found = ws.vacancies.find((item) => item.id === v.id);
        if (found) {
          found.analysisStatus = 'failed';
          found.analysisError =
            provider === 'groq' ? 'Не задан GROQ_API_KEY на сервере.' : 'Не задан GEMINI_API_KEY на сервере.';
        }
      }
      deps.saveWs(ws);
      failed += uncached.length;
    } else if (uncached.length > 0) {
      const maxCharsForProvider = provider === 'groq' ? MAX_GROQ_BATCH_CHARS : MAX_BATCH_CHARS;
      const allBatches = buildAnalysisBatches(uncached, batchSize, maxCharsForProvider);
      const maxRequests =
        typeof payload.maxRequests === 'number' && Number.isFinite(payload.maxRequests) && payload.maxRequests > 0
          ? Math.floor(payload.maxRequests)
          : null;
      const batches = maxRequests !== null ? allBatches.slice(0, maxRequests) : allBatches;
      const skippedByCap = allBatches.length - batches.length;

      appendActivityLog({
        category: 'gemini',
        level: 'info',
        action: 'gemini.analyze.start',
        message: `Запуск ИИ-разбора (${providerLabel} · ${model}): всего ${targetIds.length} вак., из кэша ${fromCache}, к отправке ${uncached.length} вак. в ${batches.length} пакетах (пауза ${(delayMs / 1000).toFixed(1)}с).`,
        details: {
          provider,
          model,
          totalTarget: targetIds.length,
          fromCache,
          uncached: uncached.length,
          batchesCount: batches.length,
          batchSize,
          delayMs,
          maxRequests,
          skippedByCap,
          forceReanalyze,
        },
      });

      for (let bIdx = 0; bIdx < batches.length; bIdx += 1) {
        if (signal.aborted) {
          stopReason = 'stopped_by_user';
          warningMessage = `ИИ-разбор остановлен пользователем. Разобрано ${completed} из ${targetIds.length} вакансий; результаты сохранены в кэше.`;
          break;
        }

        const batch = batches[bIdx];
        if (isOwnedJob() && activeJob) {
          activeJob.stage = `Пакет ${bIdx + 1} из ${batches.length} (${batch.length} вак.) — запрос к ${providerLabel} (${model}), таймаут ${timeoutSec} сек…`;
        }

        let batchMap: Map<string, Vacancy['extractedKeywords']> | null = null;
        let batchDroppedMap: Map<string, string[]> | null = null;
        let batchFailedErrors: Map<string, unknown> | null = null;
        let batchPartialLastError: unknown;
        let lastErrInfo: ReturnType<typeof classifyGeminiError> | null = null;

        // Smart retry for transient RPM 429 / 503 (for 503 UNAVAILABLE: waits 30s between up to 3 attempts,
        // and if all 3 attempts fail with 503, stops the whole run without attempting remaining batches;
        // never retries daily RPD exhaustion or unsupported location; splits batch in half on truncated JSON
        // and preserves any successful half even if the other half fails).
        for (let attempt = 0; attempt < GEMINI_BATCH_MAX_ATTEMPTS; attempt += 1) {
          if (signal.aborted) {
            stopReason = 'stopped_by_user';
            break;
          }
          const reqStartedAt = Date.now();
          let subCallsRecorded = 0;
          try {
            const batchResult = await executeBatchWithSplitRecovery({
              batch,
              signal,
              onSplit: (orig, leftSize, rightSize) => {
                if (isOwnedJob() && activeJob) {
                  activeJob.stage = `Ответ JSON оборван — делим пакет ${bIdx + 1} (${orig} вак.) на части ${leftSize} + ${rightSize} и повторяем…`;
                }
                appendActivityLog({
                  category: 'gemini',
                  level: 'warn',
                  action: 'gemini.batch.split_truncated_json',
                  message: `Ответ ${providerLabel} пришёл оборванным (некорректный JSON) для пакета из ${orig} вак. Делим пополам (${leftSize} + ${rightSize}) и повторяем.`,
                  details: { model, batchIndex: bIdx + 1, originalSize: orig, leftSize, rightSize },
                });
              },
              runBatch: async (subBatch) => {
                try {
                  const res = await runWithAbortAndTimeout({
                    signal,
                    timeoutMs: deps.requestTimeoutMs,
                    providerLabel,
                    task: (reqSignal) => deps.runBatch(subBatch, model, reqSignal, deps.requestTimeoutMs),
                  });
                  subCallsRecorded += 1;
                  deps.recordOutcome({
                    model,
                    status: 'ok',
                    tokensUsed: res.totalTokens,
                    consumeRequest: true,
                  });
                  return res;
                } catch (subErr) {
                  if (isAbortError(subErr)) {
                    throw subErr;
                  }
                  // Count failed API call (including truncated JSON responses and timeouts that hit the provider)
                  const classifiedSub = classifyGeminiError(subErr);
                  subCallsRecorded += 1;
                  deps.recordOutcome({
                    model,
                    status: classifiedSub.health,
                    quotaScope: classifiedSub.quotaScope,
                    errorMessage: classifiedSub.message,
                    consumeRequest: classifiedSub.reason !== 'missing_api_key',
                  });
                  throw subErr;
                }
              },
            });

            const durationMs = Date.now() - reqStartedAt;
            batchMap = batchResult.resultsByVacancyId;
            batchDroppedMap = batchResult.droppedByVacancyId ?? null;
            batchFailedErrors = batchResult.failedVacancyErrors;
            batchPartialLastError = batchResult.lastError;
            appendActivityLog({
              category: 'gemini',
              level: batchResult.failedVacancyErrors.size > 0 ? 'warn' : 'info',
              action: 'gemini.batch.ok',
              message:
                batchResult.failedVacancyErrors.size > 0
                  ? `Пакет ${bIdx + 1}/${batches.length} (${model}) разобран частично за ${(durationMs / 1000).toFixed(1)}с: сохранено ${batchResult.resultsByVacancyId.size} из ${batch.length} вак., ошибок в частях: ${batchResult.failedVacancyErrors.size}.`
                  : `Пакет ${bIdx + 1}/${batches.length} (${model}) разобран за ${(durationMs / 1000).toFixed(1)}с: ${batch.length} вак., ${batchResult.totalTokens} токенов${batchResult.splitCount > 0 ? ` (разделений из-за обрыва JSON: ${batchResult.splitCount})` : ''}.`,
              details: {
                model,
                batchIndex: bIdx + 1,
                batchesTotal: batches.length,
                vacancyIds: batch.map((v) => v.id),
                attempt: attempt + 1,
                totalTokens: batchResult.totalTokens,
                splitCount: batchResult.splitCount,
                partialFailures: batchResult.failedVacancyErrors.size,
                durationMs,
              },
            });
            lastErrInfo = null;
            break;
          } catch (err) {
            if (isAbortError(err) || signal.aborted) {
              stopReason = 'stopped_by_user';
              break;
            }
            const durationMs = Date.now() - reqStartedAt;
            lastErrInfo = classifyGeminiError(err);
            const is503 = isGemini503Error(lastErrInfo);
            if (subCallsRecorded === 0) {
              deps.recordOutcome({
                model,
                status: lastErrInfo.health,
                quotaScope: lastErrInfo.quotaScope,
                errorMessage: lastErrInfo.message,
                consumeRequest: lastErrInfo.reason !== 'missing_api_key',
              });
            }
            appendActivityLog({
              category: 'gemini',
              level: lastErrInfo.retryable && attempt < GEMINI_BATCH_MAX_ATTEMPTS - 1 ? 'warn' : 'error',
              action: 'gemini.batch.error',
              message: `Ошибка ${providerLabel} (${model}) на пакете ${bIdx + 1}/${batches.length}, попытка ${attempt + 1}/${GEMINI_BATCH_MAX_ATTEMPTS}: ${lastErrInfo.message}`,
              details: {
                model,
                batchIndex: bIdx + 1,
                attempt: attempt + 1,
                durationMs,
                httpStatus: lastErrInfo.httpStatus,
                apiStatus: lastErrInfo.apiStatus,
                health: lastErrInfo.health,
                quotaScope: lastErrInfo.quotaScope,
                quotaIds: lastErrInfo.quotaIds,
                retryAfterSec: lastErrInfo.retryAfterSec,
                retryable: lastErrInfo.retryable,
                rawDetail: lastErrInfo.rawDetail,
              },
            });
            if (!lastErrInfo.retryable || attempt === GEMINI_BATCH_MAX_ATTEMPTS - 1) {
              break;
            }
            const backoffMs = is503
              ? lastErrInfo.retryAfterSec
                ? Math.min(65000, Math.max(GEMINI_503_RETRY_DELAY_MS, (lastErrInfo.retryAfterSec + 2) * 1000))
                : GEMINI_503_RETRY_DELAY_MS
              : lastErrInfo.retryAfterSec
                ? Math.min(65000, Math.max(5000, (lastErrInfo.retryAfterSec + 2) * 1000))
                : (attempt + 1) * 7500;
            if (isOwnedJob() && activeJob) {
              const waitSec = Math.round(backoffMs / 1000);
              activeJob.stage = is503
                ? `Ошибка 503 на пакете ${bIdx + 1}/${batches.length} — ждём ${waitSec} сек перед попыткой ${attempt + 2} из ${GEMINI_BATCH_MAX_ATTEMPTS}…`
                : `Пауза ${waitSec} сек перед повтором пакета ${bIdx + 1} (${lastErrInfo.httpStatus ?? 'временный сбой'})…`;
            }
            const waited = await deps.sleep(backoffMs, signal);
            if (!waited) {
              stopReason = 'stopped_by_user';
              break;
            }
          }
        }

        if (stopReason === 'stopped_by_user') {
          warningMessage = `ИИ-разбор остановлен пользователем. Разобрано ${completed} из ${targetIds.length} вакансий.`;
          break;
        }

        if (lastErrInfo || !batchMap) {
          const errMsg = lastErrInfo?.message || 'Не удалось получить ответ от Gemini API.';
          const ws = deps.loadWs();
          for (const v of batch) {
            const found = ws.vacancies.find((item) => item.id === v.id);
            if (found) {
              found.analysisStatus = 'failed';
              found.analysisError = errMsg;
            }
          }
          deps.saveWs(ws);
          failed += batch.length;

          if (isOwnedJob() && activeJob) {
            activeJob.failed = failed;
          }

          if (isGemini503Error(lastErrInfo)) {
            stopReason = 'ai_error';
            const remainingBatches = batches.length - (bIdx + 1);
            warningMessage = `Пакет ${bIdx + 1} из ${batches.length} не прошёл за ${GEMINI_BATCH_MAX_ATTEMPTS} попытки (пауза по ${Math.round(GEMINI_503_RETRY_DELAY_MS / 1000)} сек) из-за ошибки 503 UNAVAILABLE на стороне ${provider === 'groq' ? 'Groq' : 'Google'}. ${
              remainingBatches > 0
                ? `Прогон остальных пакетов (${remainingBatches}) остановлен, чтобы не тратить дневной лимит впустую; `
                : ''
            }уже разобранные вакансии сохранены.`;
            appendActivityLog({
              category: 'gemini',
              level: 'error',
              action: 'gemini.analyze.stopped_on_503',
              message: warningMessage,
              details: {
                provider,
                model,
                failedBatchIndex: bIdx + 1,
                batchesTotal: batches.length,
                remainingBatchesSkipped: remainingBatches,
                attempts: GEMINI_BATCH_MAX_ATTEMPTS,
                retryDelayMs: GEMINI_503_RETRY_DELAY_MS,
              },
            });
            break;
          }

          if (
            lastErrInfo?.reason === 'ai_quota' ||
            lastErrInfo?.reason === 'missing_api_key' ||
            lastErrInfo?.reason === 'ai_location_blocked'
          ) {
            stopReason = lastErrInfo.reason;
            warningMessage = errMsg;
            break;
          }
        } else {
          // Persist every vacancy in the batch immediately + write to disk cache
          // (including the successful half when the other half failed after a JSON split)
          const ws = deps.loadWs();
          for (const v of batch) {
            const extracted = batchMap.get(v.id);
            const found = ws.vacancies.find((item) => item.id === v.id);
            if (!found) continue;

            if (extracted && extracted.length > 0) {
              const isTruncated = v.description.length > MAX_DESCRIPTION_CHARS;
              const droppedTerms = batchDroppedMap?.get(v.id) ?? [];
              found.extractedKeywords = extracted;
              found.droppedHallucinatedCount = droppedTerms.length;
              found.droppedHallucinatedTerms = droppedTerms.slice(0, 30);
              found.analysisStatus = 'done';
              found.analysisError = undefined;
              found.analyzedAt = new Date().toISOString();
              found.promptVersion = CURRENT_PROMPT_VERSION;
              found.descriptionTruncated = isTruncated;
              found.truncatedFromChars = isTruncated ? v.description.length : undefined;
              found.fromCache = false;
              deps.setCached(computeDescriptionHash(v.description, model), model, extracted);
              appendActivityLog({
                category: 'gemini',
                level: 'info',
                action: 'gemini.grounding.checked',
                message: `Проверка по тексту («${found.title}»): отброшено выдуманных ИИ слов — ${droppedTerms.length}.`,
                details: {
                  vacancyId: found.id,
                  title: found.title,
                  droppedCount: droppedTerms.length,
                  droppedTerms: droppedTerms.slice(0, 20),
                },
              });
              completed += 1;
            } else {
              const partErr = batchFailedErrors?.get(v.id);
              const partErrMsg = partErr
                ? classifyGeminiError(partErr).message
                : 'Модель не вернула ключевые слова для этой вакансии. Нажмите «Повторить неудачные».';
              found.analysisStatus = 'failed';
              found.analysisError = partErrMsg;
              failed += 1;
            }
          }
          deps.saveWs(ws);

          if (isOwnedJob() && activeJob) {
            activeJob.completed = completed;
            activeJob.failed = failed;
          }

          if (batchPartialLastError !== undefined) {
            if (batchPartialLastError instanceof Error && batchPartialLastError.name === 'AbortError') {
              stopReason = 'stopped_by_user';
              warningMessage = `ИИ-разбор остановлен пользователем. Разобрано ${completed} из ${targetIds.length} вакансий.`;
              break;
            }
            const partialClassified = classifyGeminiError(batchPartialLastError);
            if (
              partialClassified.reason === 'missing_api_key' ||
              partialClassified.reason === 'ai_location_blocked' ||
              (partialClassified.reason === 'ai_quota' && !partialClassified.retryable)
            ) {
              stopReason = partialClassified.reason;
              warningMessage = partialClassified.message;
              break;
            }
            if (partialClassified.reason === 'ai_quota' && partialClassified.retryable && bIdx + 1 < batches.length) {
              const cooldownMs = Math.min(65000, Math.max(delayMs, ((partialClassified.retryAfterSec ?? 15) + 2) * 1000));
              if (isOwnedJob() && activeJob) {
                activeJob.stage = `Пауза ${Math.round(cooldownMs / 1000)} сек после минутного лимита ${providerLabel} перед следующим пакетом…`;
              }
              const continued = await deps.sleep(cooldownMs, signal);
              if (!continued) {
                stopReason = 'stopped_by_user';
                warningMessage = `ИИ-разбор остановлен пользователем. Разобрано ${completed} из ${targetIds.length} вакансий.`;
                break;
              }
              continue;
            }
          }
        }

        // Respect free-tier rate-limit pause between batches
        if (bIdx + 1 < batches.length && !signal.aborted) {
          if (isOwnedJob() && activeJob) {
            activeJob.stage = `Пауза ${(delayMs / 1000).toFixed(1)} сек между пакетами (защита лимита ${providerLabel} API)…`;
          }
          const continued = await deps.sleep(delayMs, signal);
          if (!continued) {
            stopReason = 'stopped_by_user';
            warningMessage = `ИИ-разбор остановлен пользователем. Разобрано ${completed} из ${targetIds.length} вакансий.`;
            break;
          }
        }
      }

      if (!stopReason && skippedByCap > 0) {
        warningMessage = `Выполнено в пределах заданного лимита (${batches.length} запр.): разобрано ${completed} из ${targetIds.length} вакансий, остальные оставлены в очереди.`;
      }
    }

    const wsFinal = deps.loadWs();
    const workspaceTotal = wsFinal.vacancies.length;
    const workspaceDone = wsFinal.vacancies.filter((v) => v.analysisStatus === 'done').length;

    const total = targetIds.length;
    const noticeTotal = workspaceTotal > 0 ? workspaceTotal : total;
    const noticeDone = workspaceTotal > 0 ? workspaceDone : completed;
    const isStopped = stopReason === 'stopped_by_user';
    const isIncomplete = Boolean(stopReason) || failed > 0 || completed < total;

    const status: ActiveJobState['status'] = isStopped
      ? 'stopped'
      : isIncomplete && completed === 0
        ? 'error'
        : isIncomplete
          ? 'partial'
          : 'completed';

    const message =
      warningMessage ||
      (failed > 0
        ? `ИИ-разбор завершён частично: разобрано ${noticeDone} из ${noticeTotal} вакансий, ошибок в запуске — ${failed} (из кэша: ${fromCache}).`
        : `ИИ-разбор завершён: разобрано ${noticeDone} из ${noticeTotal} вакансий (из кэша: ${fromCache}).`);

    if (isAlreadyForceStopped()) {
      return { completed, failed, fromCache, stopReason: stopReason ?? 'stopped_by_user', warningMessage };
    }

    deps.recordNotice({
      id: `notice-${Date.now()}`,
      kind: 'analysis',
      status,
      reason: stopReason || (failed > 0 ? 'ai_error' : undefined),
      message,
      completedCount: noticeDone,
      expectedCount: noticeTotal,
      timestamp: new Date().toISOString(),
    });

    appendActivityLog({
      category: 'gemini',
      level: status === 'error' ? 'error' : status === 'completed' ? 'info' : 'warn',
      action: 'gemini.analyze.finish',
      message,
      details: {
        model,
        status,
        reason: stopReason,
        completed,
        total,
        failed,
        fromCache,
      },
    });

    if (isOwnedJob() && activeJob) {
      activeJob = {
        ...activeJob,
        status,
        stage: message,
        completed,
        total,
        failed,
        fromCache,
        reason: stopReason,
        warningMessage: isIncomplete ? message : undefined,
        finishedAt: new Date().toISOString(),
      };
    }

    return { completed, failed, fromCache, stopReason, warningMessage };
  } finally {
    if (activeAbortController?.signal === signal) {
      activeAbortController = null;
    }
  }
}
