import type {
  ActiveJobState,
  AnalyzeRequestPayload,
  CollectRequestPayload,
  IncompleteReason,
  RunNotice,
  Vacancy,
} from '../shared/types';
import {
  analyzeVacancyBatch,
  buildAnalysisBatches,
  classifyGeminiError,
  computeDescriptionHash,
  isGeminiConfigured,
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

export function requestStopActiveJob(): ActiveJobState | null {
  if (activeJob && activeJob.status === 'running') {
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
      stage: 'Останавливаем задачу и сохраняем уже полученные данные…',
    };
    activeAbortController?.abort();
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
        extractedKeywords: existing.extractedKeywords,
        fromCache: existing.fromCache,
      });
    } else {
      byId.set(incoming.id, incoming);
    }
  }
  ws.vacancies = Array.from(byId.values());
  saveWorkspace(ws);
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

export function startCollectionJob(payload: CollectRequestPayload): {
  started: boolean;
  error?: string;
  job?: ActiveJobState;
} {
  if (activeJob && (activeJob.status === 'running' || activeJob.status === 'stopping')) {
    return { started: false, error: 'Уже выполняется другая задача. Дождитесь завершения или нажмите «Стоп».' };
  }

  const controller = new AbortController();
  activeAbortController = controller;

  const jobId = `collect-${Date.now()}`;
  const limit = Math.max(1, Math.min(60, Number(payload.limit) || 15));
  const similarLimit = payload.includeSimilar
    ? Math.max(1, Math.min(50, Number(payload.similarLimit) || 10))
    : 0;
  const initialTotal =
    (payload.mode === 'urls' ? (payload.urls?.length ?? 0) : limit) + similarLimit;

  activeJob = {
    id: jobId,
    kind: 'collection',
    status: 'running',
    stage: payload.mode === 'search' ? 'Запрос выдачи hh.ru…' : 'Проверка ссылок hh.ru…',
    completed: 0,
    total: initialTotal,
    failed: 0,
    fromCache: 0,
    startedAt: new Date().toISOString(),
  };

  void runCollection(payload, limit, similarLimit, controller.signal);

  return { started: true, job: activeJob };
}

async function runCollection(
  payload: CollectRequestPayload,
  limit: number,
  similarLimit: number,
  signal: AbortSignal,
): Promise<void> {
  const startedAt = new Date().toISOString();
  let collectedPrimary = 0;
  let collectedSimilar = 0;
  let failedCount = 0;
  let expectedPrimary = limit;
  let stopReason: IncompleteReason | undefined;
  let warningMessage: string | undefined;

  const selectedAreas = normalizeAreaIds(payload.areas, payload.area);
  const experience = (payload.experience ?? '').trim();

  appendActivityLog({
    category: 'hh',
    level: 'info',
    action: 'hh.collect.start',
    message:
      payload.mode === 'urls'
        ? `Запуск загрузки по ссылкам hh.ru (${payload.urls?.length ?? 0} шт., похожих: ${similarLimit}).`
        : `Запуск поиска hh.ru по запросу «${payload.query ?? ''}» (лимит: ${limit}, похожих: ${similarLimit}).`,
    details: {
      mode: payload.mode,
      query: payload.query,
      areas: selectedAreas,
      experience: experience || 'any',
      limit,
      includeSimilar: Boolean(payload.includeSimilar),
      similarLimit,
      urlsCount: payload.urls?.length ?? 0,
    },
  });

  try {
    const primaryQueue: Array<{ hhId: string; source: Vacancy['source'] }> = [];
    const seenIds = new Set<string>();

    if (payload.mode === 'urls') {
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

      if (primaryQueue.length === 0) {
        stopReason = 'partial_urls';
        warningMessage = 'Не найдено ни одной корректной ссылки формата https://hh.ru/vacancy/123456.';
      }
    } else {
      const query = (payload.query ?? '').trim();
      const maxPages = Math.min(5, Math.ceil(limit / 20) + 1);

      for (let page = 0; page < maxPages; page += 1) {
        if (signal.aborted) {
          stopReason = 'stopped_by_user';
          warningMessage = 'Сбор остановлен пользователем. Уже найденные вакансии сохранены.';
          break;
        }

        if (activeJob) {
          activeJob.stage = `Обычный поиск hh.ru — страница ${page + 1}…`;
        }

        const searchUrl = buildHhSearchUrl({
          query,
          areas: selectedAreas,
          experience,
          page,
          itemsOnPage: 20,
        });
        const res = await fetchHhSafe(searchUrl, signal);

        if (res.block?.blocked) {
          stopReason = res.block.reason;
          warningMessage = res.block.message;
          appendActivityLog({
            category: 'hh',
            level: 'error',
            action: 'hh.search.blocked',
            message: `hh.ru ограничил доступ на странице поиска ${page + 1}: ${res.block.message}`,
            details: { page: page + 1, status: res.status, reason: res.block.reason, url: searchUrl },
          });
          break;
        }

        if (!res.ok) {
          stopReason = 'network_error';
          warningMessage = `hh.ru вернул ошибку (${res.error || res.status}). Вы можете вставить ссылки или текст вакансий вручную.`;
          appendActivityLog({
            category: 'hh',
            level: 'error',
            action: 'hh.search.error',
            message: `Ошибка HTTP при поиске hh.ru (стр. ${page + 1}): ${res.error || res.status}`,
            details: { page: page + 1, status: res.status, error: res.error, url: searchUrl },
          });
          break;
        }

        const foundIds = parseHhSearchHtml(res.body);
        appendActivityLog({
          category: 'hh',
          level: foundIds.length > 0 ? 'info' : 'warn',
          action: 'hh.search.page',
          message: `Страница поиска hh.ru #${page + 1}: найдено ${foundIds.length} вакансий.`,
          details: { page: page + 1, foundCount: foundIds.length, url: searchUrl },
        });
        if (foundIds.length === 0) {
          if (page === 0) {
            warningMessage =
              'На странице поиска hh.ru не найдено ссылок на вакансии (возможно, по выбранному запросу и регионам нет выдачи). Попробуйте расширить регионы или вставить ссылки вручную.';
          }
          break;
        }

        for (const id of foundIds) {
          if (primaryQueue.length >= limit) break;
          if (!seenIds.has(id)) {
            seenIds.add(id);
            primaryQueue.push({ hhId: id, source: 'hh_search' });
          }
        }

        if (primaryQueue.length >= limit) break;

        const continued = await sleepWithAbort(1000, signal);
        if (!continued) {
          stopReason = 'stopped_by_user';
          warningMessage = 'Сбор остановлен пользователем.';
          break;
        }
      }

      expectedPrimary = Math.max(primaryQueue.length, collectedPrimary);
    }

    const totalPlanned = primaryQueue.length + similarLimit;
    if (activeJob) {
      activeJob.total = Math.max(totalPlanned, expectedPrimary);
      activeJob.failed = failedCount;
    }

    const collectedSeeds: Array<{ hhId: string; title: string }> = [];

    // Phase 1: Fetch full details (description + ALL key skills) for primary vacancies
    for (let i = 0; i < primaryQueue.length; i += 1) {
      if (signal.aborted) {
        stopReason = 'stopped_by_user';
        warningMessage = `Сбор остановлен пользователем после ${collectedPrimary} основных вакансий. Все собранные данные сохранены.`;
        break;
      }

      const item = primaryQueue[i];
      if (activeJob) {
        activeJob.stage = `Обычный поиск: загрузка вакансии ${i + 1} из ${primaryQueue.length} (#${item.hhId})…`;
        activeJob.total = primaryQueue.length + similarLimit;
      }

      const detail = await fetchHhVacancyDetails(item.hhId, item.source, signal);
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
        break;
      }

      if (detail.vacancy) {
        upsertVacanciesIntoWorkspace([detail.vacancy]);
        collectedPrimary += 1;
        collectedSeeds.push({ hhId: item.hhId, title: detail.vacancy.title });
      } else {
        failedCount += 1;
        appendActivityLog({
          category: 'hh',
          level: 'warn',
          action: 'hh.vacancy.failed',
          message: `Не удалось загрузить или распарсить вакансию #${item.hhId}.`,
          details: { hhId: item.hhId, error: detail.error },
        });
      }

      if (activeJob) {
        activeJob.completed = collectedPrimary + collectedSimilar;
        activeJob.failed = failedCount;
      }

      if (i + 1 < primaryQueue.length) {
        const continued = await sleepWithAbort(750, signal);
        if (!continued) {
          stopReason = 'stopped_by_user';
          warningMessage = `Сбор остановлен пользователем после ${collectedPrimary} основных вакансий. Все собранные данные сохранены.`;
          break;
        }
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
      const similarCandidates: Array<{ hhId: string; sourceId: string; sourceTitle: string }> = [];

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
        const simRes = await fetchSimilarVacancyIds(seed.hhId, Math.max(needed + 5, 15), signal, {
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
            });
          }
        }

        if (similarCandidates.length < similarLimit && sIdx + 1 < maxSeedsToQuery) {
          const continued = await sleepWithAbort(900, signal);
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
          activeJob.total = Math.max(finalTarget, primaryQueue.length + similarLimit);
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

          const detail = await fetchHhVacancyDetails(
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
            upsertVacanciesIntoWorkspace([detail.vacancy]);
            collectedSimilar += 1;
          } else {
            failedCount += 1;
          }

          if (activeJob) {
            activeJob.completed = collectedPrimary + collectedSimilar;
            activeJob.failed = failedCount;
          }

          if (i + 1 < similarCandidates.length) {
            const continued = await sleepWithAbort(750, signal);
            if (!continued) {
              stopReason = 'stopped_by_user';
              warningMessage = `Сбор остановлен пользователем. Сохранено ${collectedPrimary} основных и ${collectedSimilar} похожих вакансий.`;
              break;
            }
          }
        }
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

    const message =
      warningMessage ||
      (failedCount > 0
        ? `Сбор завершён частично: загружено ${totalCollected} (${summaryParts.join(', ')}), не удалось загрузить ${failedCount}.`
        : `Сбор завершён: загружено ${totalCollected} вакансий (${summaryParts.join(', ')}).`);

    recordCollectionNotice({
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
        startedAt,
        finishedAt: new Date().toISOString(),
      };
    }
  } catch (err) {
    const totalCollected = collectedPrimary + collectedSimilar;
    const isAbort = err instanceof Error && err.name === 'AbortError';
    const reason: IncompleteReason = isAbort ? 'stopped_by_user' : 'network_error';
    const msg = isAbort
      ? `Сбор остановлен пользователем. Сохранено ${totalCollected} вакансий.`
      : `Сбой сети при обращении к hh.ru: ${err instanceof Error ? err.message : String(err)}. Сохранено ${totalCollected} вакансий.`;

    recordCollectionNotice({
      id: `notice-${Date.now()}`,
      kind: 'collection',
      status: isAbort ? 'stopped' : totalCollected > 0 ? 'partial' : 'error',
      reason,
      message: msg,
      completedCount: totalCollected,
      expectedCount: Math.max(expectedPrimary + similarLimit, totalCollected),
      timestamp: new Date().toISOString(),
    });

    if (activeJob) {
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
  } finally {
    activeAbortController = null;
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

  void runAnalysis(targets.map((t) => t.id), payload, controller.signal);

  return { started: true, job: activeJob };
}

async function runAnalysis(
  targetIds: string[],
  payload: AnalyzeRequestPayload,
  signal: AbortSignal,
): Promise<void> {
  const model = resolveGeminiModel(payload.model);
  const batchSize = Math.max(1, Math.min(5, Number(payload.batchSize) || 3));
  const delayMs = Math.max(1000, Math.min(20000, Number(payload.delayMs) || 4500));
  const forceReanalyze = Boolean(payload.forceReanalyze);

  let completed = 0;
  let failed = 0;
  let fromCache = 0;
  let stopReason: IncompleteReason | undefined;
  let warningMessage: string | undefined;

  try {
    const wsInitial = loadWorkspace();
    const targetSet = new Set(targetIds);
    const targetVacancies = wsInitial.vacancies.filter((v) => targetSet.has(v.id));

    const uncached: Vacancy[] = [];

    // Step 1: Resolve cached descriptions instantly (0 Gemini API calls)
    for (const v of targetVacancies) {
      if (!v.description.trim()) {
        const ws = loadWorkspace();
        const found = ws.vacancies.find((item) => item.id === v.id);
        if (found) {
          found.analysisStatus = 'failed';
          found.analysisError = 'Пустой текст описания вакансии.';
          saveWorkspace(ws);
        }
        failed += 1;
        continue;
      }

      const hash = computeDescriptionHash(v.description, model);
      const cached = !forceReanalyze ? getCachedExtraction(hash) : null;
      if (cached) {
        const ws = loadWorkspace();
        const found = ws.vacancies.find((item) => item.id === v.id);
        if (found) {
          found.extractedKeywords = cached;
          found.analysisStatus = 'done';
          found.analysisError = undefined;
          found.analyzedAt = new Date().toISOString();
          found.fromCache = true;
          saveWorkspace(ws);
        }
        completed += 1;
        fromCache += 1;
      } else {
        uncached.push(v);
      }
    }

    if (activeJob) {
      activeJob.completed = completed;
      activeJob.failed = failed;
      activeJob.fromCache = fromCache;
    }

    // Step 2: Check Gemini API key before sending uncached batches
    if (uncached.length > 0 && !isGeminiConfigured()) {
      stopReason = 'missing_api_key';
      warningMessage =
        'Переменная GEMINI_API_KEY не настроена на сервере. Добавьте бесплатный ключ в .env (или в панель секретов) и перезапустите сервер. Кэшированные вакансии уже применены.';

      const ws = loadWorkspace();
      for (const v of uncached) {
        const found = ws.vacancies.find((item) => item.id === v.id);
        if (found) {
          found.analysisStatus = 'failed';
          found.analysisError = 'Не задан GEMINI_API_KEY на сервере.';
        }
      }
      saveWorkspace(ws);
      failed += uncached.length;
    } else if (uncached.length > 0) {
      const allBatches = buildAnalysisBatches(uncached, batchSize);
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
        message: `Запуск ИИ-разбора (${model}): всего ${targetIds.length} вак., из кэша ${fromCache}, к отправке ${uncached.length} вак. в ${batches.length} пакетах (пауза ${(delayMs / 1000).toFixed(1)}с).`,
        details: {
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
        if (activeJob) {
          activeJob.stage = `Пакет ${bIdx + 1} из ${batches.length} (${batch.length} вак.) — запрос к Gemini (${model})…`;
        }

        let batchMap: Map<string, Vacancy['extractedKeywords']> | null = null;
        let lastErrInfo: ReturnType<typeof classifyGeminiError> | null = null;

        // Smart retry for transient RPM 429 / 503 (honors Google retryDelay; never retries daily RPD exhaustion)
        for (let attempt = 0; attempt < 3; attempt += 1) {
          if (signal.aborted) {
            stopReason = 'stopped_by_user';
            break;
          }
          const reqStartedAt = Date.now();
          try {
            const batchResult = await analyzeVacancyBatch(batch, model);
            const durationMs = Date.now() - reqStartedAt;
            batchMap = batchResult.resultsByVacancyId;
            recordGeminiCallOutcome({
              model,
              status: 'ok',
              tokensUsed: batchResult.totalTokens,
              consumeRequest: true,
            });
            appendActivityLog({
              category: 'gemini',
              level: 'info',
              action: 'gemini.batch.ok',
              message: `Пакет ${bIdx + 1}/${batches.length} (${model}) разобран за ${(durationMs / 1000).toFixed(1)}с: ${batch.length} вак., ${batchResult.totalTokens} токенов.`,
              details: {
                model,
                batchIndex: bIdx + 1,
                batchesTotal: batches.length,
                vacancyIds: batch.map((v) => v.id),
                attempt: attempt + 1,
                totalTokens: batchResult.totalTokens,
                durationMs,
              },
            });
            lastErrInfo = null;
            break;
          } catch (err) {
            const durationMs = Date.now() - reqStartedAt;
            lastErrInfo = classifyGeminiError(err);
            recordGeminiCallOutcome({
              model,
              status: lastErrInfo.health,
              quotaScope: lastErrInfo.quotaScope,
              errorMessage: lastErrInfo.message,
              consumeRequest: false,
            });
            appendActivityLog({
              category: 'gemini',
              level: lastErrInfo.retryable && attempt < 2 ? 'warn' : 'error',
              action: 'gemini.batch.error',
              message: `Ошибка Gemini (${model}) на пакете ${bIdx + 1}/${batches.length}, попытка ${attempt + 1}/3: ${lastErrInfo.message}`,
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
            if (!lastErrInfo.retryable || attempt === 2) {
              break;
            }
            const backoffMs = lastErrInfo.retryAfterSec
              ? Math.min(65000, Math.max(5000, (lastErrInfo.retryAfterSec + 2) * 1000))
              : (attempt + 1) * 7500;
            if (activeJob) {
              activeJob.stage = `Пауза ${Math.round(backoffMs / 1000)} сек перед повтором пакета ${bIdx + 1} (${lastErrInfo.httpStatus ?? 'временный сбой'})…`;
            }
            const waited = await sleepWithAbort(backoffMs, signal);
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
          const ws = loadWorkspace();
          for (const v of batch) {
            const found = ws.vacancies.find((item) => item.id === v.id);
            if (found) {
              found.analysisStatus = 'failed';
              found.analysisError = errMsg;
            }
          }
          saveWorkspace(ws);
          failed += batch.length;

          if (activeJob) {
            activeJob.failed = failed;
          }

          if (lastErrInfo?.reason === 'ai_quota' || lastErrInfo?.reason === 'missing_api_key') {
            stopReason = lastErrInfo.reason;
            warningMessage = errMsg;
            break;
          }
        } else {
          // Persist every vacancy in the batch immediately + write to disk cache
          const ws = loadWorkspace();
          for (const v of batch) {
            const extracted = batchMap.get(v.id);
            const found = ws.vacancies.find((item) => item.id === v.id);
            if (!found) continue;

            if (extracted && extracted.length > 0) {
              found.extractedKeywords = extracted;
              found.analysisStatus = 'done';
              found.analysisError = undefined;
              found.analyzedAt = new Date().toISOString();
              found.fromCache = false;
              setCachedExtraction(computeDescriptionHash(v.description, model), model, extracted);
              completed += 1;
            } else {
              found.analysisStatus = 'failed';
              found.analysisError = 'Модель не вернула ключевые слова для этой вакансии. Нажмите «Повторить неудачные».';
              failed += 1;
            }
          }
          saveWorkspace(ws);

          if (activeJob) {
            activeJob.completed = completed;
            activeJob.failed = failed;
          }
        }

        // Respect free-tier rate-limit pause between batches
        if (bIdx + 1 < batches.length && !signal.aborted) {
          if (activeJob) {
            activeJob.stage = `Пауза ${(delayMs / 1000).toFixed(1)} сек между пакетами (защита лимита Gemini API)…`;
          }
          const continued = await sleepWithAbort(delayMs, signal);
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

    const total = targetIds.length;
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
        ? `ИИ-разбор завершён частично: разобрано ${completed} из ${total}, ошибок — ${failed} (из кэша: ${fromCache}).`
        : `ИИ-разбор завершён: разобрано ${completed} из ${total} вакансий (из кэша: ${fromCache}).`);

    recordAnalysisNotice({
      id: `notice-${Date.now()}`,
      kind: 'analysis',
      status,
      reason: stopReason || (failed > 0 ? 'ai_error' : undefined),
      message,
      completedCount: completed,
      expectedCount: total,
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

    if (activeJob) {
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
  } finally {
    activeAbortController = null;
  }
}
