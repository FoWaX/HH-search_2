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
  extractVacancyIdFromInput,
  fetchHhSafe,
  fetchHhVacancyDetails,
  fetchSimilarVacancyIds,
  parseHhSearchHtml,
} from './hhParser';
import {
  getCachedExtraction,
  loadWorkspace,
  recordGeminiCallOutcome,
  saveWorkspace,
  setCachedExtraction,
} from './storage';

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

  activeJob = {
    id: jobId,
    kind: 'collection',
    status: 'running',
    stage: payload.mode === 'search' ? 'Запрос выдачи hh.ru…' : 'Проверка ссылок hh.ru…',
    completed: 0,
    total: payload.mode === 'urls' ? (payload.urls?.length ?? 0) : limit,
    failed: 0,
    fromCache: 0,
    startedAt: new Date().toISOString(),
  };

  void runCollection(payload, limit, controller.signal);

  return { started: true, job: activeJob };
}

async function runCollection(
  payload: CollectRequestPayload,
  limit: number,
  signal: AbortSignal,
): Promise<void> {
  const startedAt = new Date().toISOString();
  let collectedCount = 0;
  let failedCount = 0;
  let expectedCount = limit;
  let stopReason: IncompleteReason | undefined;
  let warningMessage: string | undefined;

  try {
    const queue: Array<{ hhId: string; source: Vacancy['source']; similarSourceId?: string }> = [];
    const queuedIds = new Set<string>();

    if (payload.mode === 'urls') {
      const rawUrls = payload.urls ?? [];
      expectedCount = rawUrls.length;
      for (const raw of rawUrls) {
        const hhId = extractVacancyIdFromInput(raw);
        if (!hhId) {
          failedCount += 1;
          continue;
        }
        if (!queuedIds.has(hhId)) {
          queuedIds.add(hhId);
          queue.push({ hhId, source: 'hh_url' });
        }
      }

      if (queue.length === 0) {
        stopReason = 'partial_urls';
        warningMessage = 'Не найдено ни одной корректной ссылки формата https://hh.ru/vacancy/123456.';
      }
    } else {
      const query = (payload.query ?? '').trim();
      const area = (payload.area ?? '113').trim();
      const experience = (payload.experience ?? '').trim();
      const maxPages = Math.min(4, Math.ceil(limit / 20) + 1);

      for (let page = 0; page < maxPages; page += 1) {
        if (signal.aborted) {
          stopReason = 'stopped_by_user';
          warningMessage = 'Сбор остановлен пользователем. Уже найденные вакансии сохранены.';
          break;
        }

        if (activeJob) {
          activeJob.stage = `Загрузка страницы поиска hh.ru (${page + 1})…`;
        }

        const params = new URLSearchParams();
        params.set('text', query);
        if (area) params.set('area', area);
        if (experience) params.set('experience', experience);
        params.set('page', String(page));
        params.set('items_on_page', '20');

        const searchUrl = `https://hh.ru/search/vacancy?${params.toString()}`;
        const res = await fetchHhSafe(searchUrl, signal);

        if (res.block?.blocked) {
          stopReason = res.block.reason;
          warningMessage = res.block.message;
          break;
        }

        if (!res.ok) {
          stopReason = 'network_error';
          warningMessage = `hh.ru вернул ошибку (${res.error || res.status}). Вы можете вставить ссылки или текст вакансий вручную.`;
          break;
        }

        const foundIds = parseHhSearchHtml(res.body);
        if (foundIds.length === 0) {
          if (page === 0) {
            warningMessage =
              'На странице поиска hh.ru не найдено ссылок на вакансии (возможно, hh.ru ограничил выдачу или ничего не найдено по запросу). Попробуйте загрузку по ссылкам или ручную вставку.';
          }
          break;
        }

        for (const id of foundIds) {
          if (queue.length >= limit) break;
          if (!queuedIds.has(id)) {
            queuedIds.add(id);
            queue.push({ hhId: id, source: 'hh_search' });
          }
        }

        if (queue.length >= limit) break;

        const continued = await sleepWithAbort(1400, signal);
        if (!continued) {
          stopReason = 'stopped_by_user';
          warningMessage = 'Сбор остановлен пользователем.';
          break;
        }
      }

      expectedCount = Math.max(queue.length, collectedCount);
    }

    if (activeJob) {
      activeJob.total = Math.max(queue.length, expectedCount);
      activeJob.failed = failedCount;
    }

    const primaryIdsForSimilar: string[] = [];

    // Fetch full details (description + all key skills) for each queued vacancy
    for (let i = 0; i < queue.length; i += 1) {
      if (signal.aborted) {
        stopReason = 'stopped_by_user';
        warningMessage = `Сбор остановлен пользователем после ${collectedCount} из ${queue.length} вакансий. Все собранные данные сохранены.`;
        break;
      }

      const item = queue[i];
      if (activeJob) {
        activeJob.stage = `Загрузка вакансии ${i + 1} из ${queue.length} (#${item.hhId})…`;
        activeJob.total = queue.length;
      }

      const detail = await fetchHhVacancyDetails(item.hhId, item.source, signal, item.similarSourceId);
      if (detail.block?.blocked) {
        stopReason = detail.block.reason;
        warningMessage = `${detail.block.message} Собрано ${collectedCount} из ${queue.length}.`;
        break;
      }

      if (detail.vacancy) {
        // Save immediately after each vacancy so nothing is lost on stop/crash/captcha
        upsertVacanciesIntoWorkspace([detail.vacancy]);
        collectedCount += 1;
        if (item.source !== 'hh_similar') {
          primaryIdsForSimilar.push(item.hhId);
        }

        // Queue similar vacancies if requested and found on the page
        if (payload.includeSimilar && item.source !== 'hh_similar') {
          const perVacancy = Math.max(1, Math.min(5, Number(payload.similarPerVacancy) || 2));
          let added = 0;
          for (const simId of detail.similarIds) {
            if (added >= perVacancy) break;
            if (!queuedIds.has(simId) && queue.length < 60) {
              queuedIds.add(simId);
              queue.push({ hhId: simId, source: 'hh_similar', similarSourceId: item.hhId });
              added += 1;
            }
          }
        }
      } else {
        failedCount += 1;
      }

      if (activeJob) {
        activeJob.completed = collectedCount;
        activeJob.failed = failedCount;
        activeJob.total = queue.length;
      }

      if (i + 1 < queue.length) {
        const continued = await sleepWithAbort(1200, signal);
        if (!continued) {
          stopReason = 'stopped_by_user';
          warningMessage = `Сбор остановлен пользователем после ${collectedCount} вакансий. Все собранные данные сохранены.`;
          break;
        }
      }
    }

    // If user wanted similar vacancies and HTML pages didn't contain inline similar links, try explicit similar lookup
    if (
      payload.includeSimilar &&
      !stopReason &&
      !signal.aborted &&
      primaryIdsForSimilar.length > 0 &&
      queue.every((q) => q.source !== 'hh_similar')
    ) {
      const perVacancy = Math.max(1, Math.min(4, Number(payload.similarPerVacancy) || 2));
      const seeds = primaryIdsForSimilar.slice(0, 3);
      for (const seedId of seeds) {
        if (signal.aborted) {
          stopReason = 'stopped_by_user';
          break;
        }
        if (activeJob) {
          activeJob.stage = `Поиск похожих вакансий для #${seedId}…`;
        }
        const simRes = await fetchSimilarVacancyIds(seedId, perVacancy, signal);
        if (simRes.block?.blocked) {
          stopReason = simRes.block.reason;
          warningMessage = `${simRes.block.message} Основные вакансии (${collectedCount}) сохранены.`;
          break;
        }
        for (const simId of simRes.ids) {
          if (queuedIds.has(simId) || signal.aborted) continue;
          queuedIds.add(simId);
          const simDetail = await fetchHhVacancyDetails(simId, 'hh_similar', signal, seedId);
          if (simDetail.block?.blocked) {
            stopReason = simDetail.block.reason;
            warningMessage = `${simDetail.block.message} Уже собрано ${collectedCount} вакансий.`;
            break;
          }
          if (simDetail.vacancy) {
            upsertVacanciesIntoWorkspace([simDetail.vacancy]);
            collectedCount += 1;
            if (activeJob) {
              activeJob.completed = collectedCount;
              activeJob.total = Math.max(activeJob.total, collectedCount);
            }
          }
          await sleepWithAbort(1200, signal);
        }
        if (stopReason) break;
      }
    }

    const finalExpected = Math.max(queue.length, expectedCount, collectedCount);
    const isStopped = stopReason === 'stopped_by_user';
    const isIncomplete = Boolean(stopReason) || failedCount > 0 || (finalExpected > 0 && collectedCount < finalExpected);

    const status: ActiveJobState['status'] = isStopped
      ? 'stopped'
      : isIncomplete && collectedCount === 0
        ? 'error'
        : isIncomplete
          ? 'partial'
          : 'completed';

    const message =
      warningMessage ||
      (failedCount > 0
        ? `Сбор завершён частично: загружено ${collectedCount}, не удалось загрузить ${failedCount}.`
        : `Сбор завершён: загружено ${collectedCount} вакансий.`);

    recordCollectionNotice({
      id: `notice-${Date.now()}`,
      kind: 'collection',
      status,
      reason: stopReason || (failedCount > 0 ? 'partial_urls' : undefined),
      message,
      completedCount: collectedCount,
      expectedCount: finalExpected,
      timestamp: new Date().toISOString(),
    });

    if (activeJob) {
      activeJob = {
        ...activeJob,
        status,
        stage: message,
        completed: collectedCount,
        total: finalExpected,
        failed: failedCount,
        reason: stopReason,
        warningMessage: isIncomplete ? message : undefined,
        startedAt,
        finishedAt: new Date().toISOString(),
      };
    }
  } catch (err) {
    const isAbort = err instanceof Error && err.name === 'AbortError';
    const reason: IncompleteReason = isAbort ? 'stopped_by_user' : 'network_error';
    const msg = isAbort
      ? `Сбор остановлен пользователем. Сохранено ${collectedCount} вакансий.`
      : `Сбой сети при обращении к hh.ru: ${err instanceof Error ? err.message : String(err)}. Сохранено ${collectedCount} вакансий.`;

    recordCollectionNotice({
      id: `notice-${Date.now()}`,
      kind: 'collection',
      status: isAbort ? 'stopped' : collectedCount > 0 ? 'partial' : 'error',
      reason,
      message: msg,
      completedCount: collectedCount,
      expectedCount: Math.max(expectedCount, collectedCount),
      timestamp: new Date().toISOString(),
    });

    if (activeJob) {
      activeJob = {
        ...activeJob,
        status: isAbort ? 'stopped' : 'error',
        stage: msg,
        completed: collectedCount,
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

        // Exponential backoff retry for transient RPM 429 / 503 (never retries daily RPD exhaustion)
        for (let attempt = 0; attempt < 3; attempt += 1) {
          if (signal.aborted) {
            stopReason = 'stopped_by_user';
            break;
          }
          try {
            const batchResult = await analyzeVacancyBatch(batch, model);
            batchMap = batchResult.resultsByVacancyId;
            recordGeminiCallOutcome({
              model,
              status: 'ok',
              tokensUsed: batchResult.totalTokens,
              consumeRequest: true,
            });
            lastErrInfo = null;
            break;
          } catch (err) {
            lastErrInfo = classifyGeminiError(err);
            recordGeminiCallOutcome({
              model,
              status: lastErrInfo.health,
              quotaScope: lastErrInfo.quotaScope,
              errorMessage: lastErrInfo.message,
              consumeRequest: false,
            });
            if (!lastErrInfo.retryable || attempt === 2) {
              break;
            }
            const backoffMs = (attempt + 1) * 7500;
            if (activeJob) {
              activeJob.stage = `Пауза ${Math.round(backoffMs / 1000)} сек перед повтором пакета ${bIdx + 1} (лимит/сеть)…`;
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
