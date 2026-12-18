import 'dotenv/config';
import express from 'express';
import http from 'node:http';
import path from 'node:path';
import { createServer as createViteServer } from 'vite';
import { createDemoVacancies, DEMO_RESUME_SAMPLE } from './src/shared/demoData';
import type {
  AllowedGeminiModel,
  AnalyzeRequestPayload,
  CollectRequestPayload,
  CollectSearchQueryItem,
  ManualVacancyPayload,
  SynonymGroup,
  Vacancy,
} from './src/shared/types';
import {
  ALLOWED_GEMINI_MODELS,
  DEFAULT_GEMINI_MODEL,
  estimateAnalysisForVacancies,
  isGeminiConfigured,
  probeGeminiModel,
  resolveGeminiModel,
} from './src/server/geminiAnalyzer';
import { isGroqConfigured } from './src/server/groqAnalyzer';
import {
  fetchHhAreasTree,
  fetchHhSuggestions,
  previewHhSearchVacancies,
  validateHhUrl,
} from './src/server/hhParser';
import {
  getActiveJob,
  requestStopActiveJob,
  startAnalysisJob,
  startCollectionJob,
} from './src/server/jobManager';
import {
  clearAiCache,
  getAiCacheCount,
  getAiCacheKeySet,
  getGeminiUsageSnapshot,
  loadWorkspace,
  recordGeminiCallOutcome,
  resetGeminiDailyUsage,
  sanitizeResumeOverrides,
  saveWorkspace,
  updateGeminiModelLimits,
} from './src/server/storage';
import {
  appendActivityLog,
  clearActivityLogs,
  formatActivityLogsAsText,
  queryActivityLogs,
  readRawActivityLogJsonl,
} from './src/server/activityLogger';
import {
  MAX_BATCH_ITEMS,
  MAX_SEARCH_QUERIES,
  formatSearchQueryLabel,
  getExperienceLabel,
} from './src/shared/constants';
import {
  blockDataDirectoryMiddleware,
  rejectForeignOriginMiddleware,
  resolveServerHost,
} from './src/server/security';
import type { ActivityLogCategory, ActivityLogLevel, ActivityLogSource } from './src/shared/types';

async function startServer() {
  const app = express();
  const PORT = Number(process.env.PORT || 3000);
  const HOST = resolveServerHost(process.env.HOST);
  const isProduction = process.env.NODE_ENV === 'production' || process.argv.includes('--prod');

  app.use(blockDataDirectoryMiddleware);
  app.use(rejectForeignOriginMiddleware);
  app.use(express.json({ limit: '5mb' }));

  // --- API Routes ---

  app.get('/api/workspace', (_req, res) => {
    const workspace = loadWorkspace();
    res.json({
      workspace,
      activeJob: getActiveJob(),
      aiCacheCount: getAiCacheCount(),
      geminiConfigured: isGeminiConfigured(),
      groqConfigured: isGroqConfigured(),
      geminiModel: DEFAULT_GEMINI_MODEL,
      geminiUsage: getGeminiUsageSnapshot(),
    });
  });

  app.get('/api/jobs/status', (_req, res) => {
    res.json({
      activeJob: getActiveJob(),
      workspace: loadWorkspace(),
      aiCacheCount: getAiCacheCount(),
      geminiUsage: getGeminiUsageSnapshot(),
    });
  });

  app.post('/api/jobs/stop', (_req, res) => {
    const job = requestStopActiveJob();
    res.json({ ok: true, activeJob: job });
  });

  app.get('/api/hh/suggest', async (req, res) => {
    const text = typeof req.query.text === 'string' ? req.query.text.trim() : '';
    if (text.length < 2) {
      res.json({ ok: true, items: [] });
      return;
    }
    try {
      const items = await fetchHhSuggestions(text.slice(0, 120));
      res.json({ ok: true, items });
    } catch (err) {
      appendActivityLog({
        category: 'hh',
        level: 'warn',
        action: 'hh.suggest.error',
        message: `Ошибка загрузки подсказок hh.ru для «${text.slice(0, 40)}».`,
        details: { error: err instanceof Error ? err.message : String(err) },
      });
      res.json({ ok: true, items: [] });
    }
  });

  app.get('/api/hh/areas', async (_req, res) => {
    try {
      const result = await fetchHhAreasTree();
      appendActivityLog({
        category: 'hh',
        level: 'info',
        action: 'hh.areas.loaded',
        message: `Справочник регионов hh.ru загружен (источник: ${result.source}, стран: ${result.areas.length}).`,
        details: { source: result.source, countriesCount: result.areas.length },
      });
      res.json({ ok: true, areas: result.areas, source: result.source });
    } catch (err) {
      appendActivityLog({
        category: 'hh',
        level: 'error',
        action: 'hh.areas.error',
        message: 'Не удалось загрузить справочник регионов hh.ru.',
        details: { error: err instanceof Error ? err.message : String(err) },
      });
      res.status(500).json({ error: 'Не удалось загрузить справочник регионов hh.ru.' });
    }
  });

  function sanitizeSearchQueries(body: Partial<CollectRequestPayload>): CollectSearchQueryItem[] {
    if (Array.isArray(body.queries) && body.queries.length > 0) {
      const cleaned: CollectSearchQueryItem[] = [];
      for (const raw of body.queries.slice(0, MAX_SEARCH_QUERIES)) {
        if (!raw || typeof raw !== 'object') continue;
        const query = typeof raw.query === 'string' ? raw.query.trim() : '';
        const selectedHhIds = Array.isArray(raw.selectedHhIds)
          ? raw.selectedHhIds.map((id) => String(id).trim()).filter((id) => /^\d{5,12}$/.test(id))
          : undefined;
        if (!query && (!selectedHhIds || selectedHhIds.length === 0)) continue;
        cleaned.push({
          id: typeof raw.id === 'string' ? raw.id : undefined,
          query,
          experience: typeof raw.experience === 'string' ? raw.experience.trim() : '',
          limit: Math.max(1, Math.min(60, Number(raw.limit) || 15)),
          selectedHhIds: selectedHhIds && selectedHhIds.length > 0 ? selectedHhIds : undefined,
        });
      }
      return cleaned;
    }

    const query = typeof body.query === 'string' ? body.query.trim() : '';
    const selectedHhIds = Array.isArray(body.selectedHhIds)
      ? body.selectedHhIds.map((id) => String(id).trim()).filter((id) => /^\d{5,12}$/.test(id))
      : undefined;
    if (!query && (!selectedHhIds || selectedHhIds.length === 0)) {
      return [];
    }
    return [
      {
        query,
        experience: typeof body.experience === 'string' ? body.experience.trim() : '',
        limit: Math.max(1, Math.min(60, Number(body.limit) || 15)),
        selectedHhIds: selectedHhIds && selectedHhIds.length > 0 ? selectedHhIds : undefined,
      },
    ];
  }

  app.post('/api/hh/preview', async (req, res) => {
    const body = (req.body || {}) as Partial<CollectRequestPayload>;
    const rawQueries = sanitizeSearchQueries(body).filter((q) => q.query.trim().length > 0);
    if (rawQueries.length === 0) {
      res.status(400).json({ error: 'Введите хотя бы один поисковый запрос (например: Python разработчик).' });
      return;
    }

    const areas = Array.isArray(body.areas)
      ? body.areas.map(String).filter((a) => /^\d{1,8}$/.test(a.trim()))
      : body.area && /^\d{1,8}$/.test(String(body.area).trim())
        ? [String(body.area).trim()]
        : [];

    const seenIds = new Set<string>();
    const allItems: Array<{
      hhId: string;
      title: string;
      company?: string;
      area?: string;
      salary?: string;
      url: string;
      queryIndex: number;
      query: string;
      experience: string;
      queryLabel: string;
    }> = [];
    const groups: Array<{
      index: number;
      query: string;
      experience: string;
      experienceLabel: string;
      label: string;
      items: typeof allItems;
      duplicatesSkipped: number;
      error?: string;
    }> = [];

    try {
      for (let i = 0; i < rawQueries.length; i += 1) {
        const q = rawQueries[i];
        const queryIndex = i + 1;
        const experience = (q.experience ?? '').trim();
        const experienceLabel = getExperienceLabel(experience);
        const label = formatSearchQueryLabel(q.query, experience);
        const limit = Math.max(1, Math.min(60, Number(q.limit) || 15));

        const preview = await previewHhSearchVacancies({
          query: q.query,
          areas,
          experience,
          limit,
        });

        if (preview.block?.blocked) {
          appendActivityLog({
            category: 'hh',
            level: 'error',
            action: 'hh.search.preview.blocked',
            message: `hh.ru ограничил доступ при предпросмотре запроса ${queryIndex}/${rawQueries.length} «${label}».`,
            details: { query: q.query, experience, reason: preview.block.reason },
          });
          res.status(429).json({
            error: preview.block.message || 'hh.ru ограничил доступ при предпросмотре поиска.',
            reason: preview.block.reason,
            items: allItems,
            groups,
          });
          return;
        }

        const groupItems: typeof allItems = [];
        let duplicatesSkipped = 0;
        for (const item of preview.items) {
          if (seenIds.has(item.hhId)) {
            duplicatesSkipped += 1;
            continue;
          }
          seenIds.add(item.hhId);
          const tagged = {
            ...item,
            queryIndex,
            query: q.query,
            experience,
            queryLabel: label,
          };
          groupItems.push(tagged);
          allItems.push(tagged);
        }

        groups.push({
          index: queryIndex,
          query: q.query,
          experience,
          experienceLabel,
          label,
          items: groupItems,
          duplicatesSkipped,
          error: preview.error && preview.items.length === 0 ? preview.error : undefined,
        });

        if (i + 1 < rawQueries.length) {
          await new Promise((resolve) => setTimeout(resolve, 400));
        }
      }

      const erroredOnly = groups.length > 0 && groups.every((g) => Boolean(g.error)) && allItems.length === 0;
      if (erroredOnly) {
        res.status(502).json({
          error: `Ошибка предпросмотра hh.ru (${groups[0].error}). Попробуйте снова или вставьте ссылки вручную.`,
        });
        return;
      }

      const partialErrors = groups.filter((g) => g.error);
      const warning =
        partialErrors.length > 0
          ? `Часть запросов вернула ошибку (${partialErrors.map((g) => `«${g.label}»: ${g.error}`).join('; ')}).`
          : undefined;

      appendActivityLog({
        category: 'hh',
        level: partialErrors.length > 0 ? 'warn' : 'info',
        action: 'hh.search.preview',
        message: `Предпросмотр hh.ru (${rawQueries.length} зап.): найдено ${allItems.length} уникальных вакансий.`,
        details: {
          queriesCount: rawQueries.length,
          areas,
          foundCount: allItems.length,
          groups: groups.map((g) => ({
            index: g.index,
            label: g.label,
            found: g.items.length,
            duplicatesSkipped: g.duplicatesSkipped,
            error: g.error,
          })),
        },
      });
      res.json({ ok: true, items: allItems, groups, warning });
    } catch (err) {
      res.status(502).json({
        error: `Сбой при предпросмотре поиска hh.ru: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  });

  app.post('/api/hh/collect', (req, res) => {
    const body = req.body as Partial<CollectRequestPayload>;
    const mode = body.mode === 'urls' ? 'urls' : 'search';
    const sanitizedQueries = mode === 'search' ? sanitizeSearchQueries(body) : [];

    if (mode === 'search' && sanitizedQueries.length === 0) {
      res.status(400).json({ error: 'Введите хотя бы один поисковый запрос (например: Frontend разработчик).' });
      return;
    }

    if (mode === 'urls') {
      const urls = Array.isArray(body.urls) ? body.urls.map(String).filter((u) => u.trim()) : [];
      if (urls.length === 0) {
        res.status(400).json({ error: 'Вставьте хотя бы одну ссылку на вакансию hh.ru.' });
        return;
      }
      // Check for obviously invalid URLs upfront
      const invalidList = urls.filter((u) => !/^\d{5,12}$/.test(u.trim()) && !validateHhUrl(u).ok);
      if (invalidList.length === urls.length) {
        res.status(400).json({
          error: 'Поддерживаются только защищённые ссылки https://hh.ru/vacancy/... или числовые ID вакансий.',
        });
        return;
      }
    }

    const areas = Array.isArray(body.areas)
      ? body.areas.map(String).filter((a) => /^\d{1,8}$/.test(a.trim()))
      : undefined;

    const firstQuery = sanitizedQueries[0];
    const selectedHhIds = Array.isArray(body.selectedHhIds)
      ? body.selectedHhIds.map((id) => String(id).trim()).filter((id) => /^\d{5,12}$/.test(id))
      : undefined;

    const result = startCollectionJob({
      mode,
      query: firstQuery?.query ?? body.query?.trim(),
      queries: mode === 'search' ? sanitizedQueries : undefined,
      area: body.area?.trim(),
      areas,
      experience: firstQuery?.experience ?? body.experience?.trim(),
      limit: firstQuery?.limit ?? (Number(body.limit) || 15),
      urls: Array.isArray(body.urls) ? body.urls.map(String) : undefined,
      selectedHhIds,
      includeSimilar: Boolean(body.includeSimilar),
      similarLimit: Number(body.similarLimit) || 10,
      similarPerVacancy: Number(body.similarPerVacancy) || 2,
      replaceExisting: Boolean(body.replaceExisting),
    });

    if (!result.started) {
      res.status(409).json({ error: result.error });
      return;
    }

    res.status(202).json({ ok: true, activeJob: result.job });
  });

  app.post('/api/vacancies/manual', (req, res) => {
    const body = req.body as Partial<ManualVacancyPayload>;
    const title = typeof body.title === 'string' ? body.title.trim() : '';
    const description = typeof body.description === 'string' ? body.description.trim() : '';

    if (!title) {
      res.status(400).json({ error: 'Укажите название должности.' });
      return;
    }
    if (description.length < 20) {
      res.status(400).json({ error: 'Вставьте полное описание вакансии (минимум 20 символов).' });
      return;
    }

    let safeUrl: string | undefined;
    if (typeof body.url === 'string' && body.url.trim()) {
      const check = validateHhUrl(body.url.trim());
      if (!check.ok) {
        res.status(400).json({ error: check.error });
        return;
      }
      safeUrl = check.url;
    }

    const rawSkills = Array.isArray(body.keySkills) ? body.keySkills : [];
    const keySkills = Array.from(
      new Set(rawSkills.map((s) => String(s).trim()).filter((s) => s.length > 0 && s.length <= 80)),
    );

    const vacancy: Vacancy = {
      id: `manual-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      url: safeUrl,
      title,
      company: typeof body.company === 'string' && body.company.trim() ? body.company.trim() : 'Ручной ввод',
      area: typeof body.area === 'string' && body.area.trim() ? body.area.trim() : 'Не указан',
      experience: typeof body.experience === 'string' && body.experience.trim() ? body.experience.trim() : 'Не указан',
      description,
      keySkills,
      source: 'manual',
      collectedAt: new Date().toISOString(),
      analysisStatus: 'pending',
      extractedKeywords: [],
    };

    const ws = loadWorkspace();
    ws.vacancies = [vacancy, ...ws.vacancies];
    const saved = saveWorkspace(ws);

    appendActivityLog({
      category: 'workspace',
      level: 'info',
      action: 'vacancy.manual.add',
      message: `Добавлена вакансия вручную: «${vacancy.title}» (${vacancy.company}).`,
      details: { id: vacancy.id, area: vacancy.area, keySkillsCount: vacancy.keySkills.length, descChars: vacancy.description.length },
    });

    res.status(201).json({ ok: true, vacancy, workspace: saved });
  });

  app.delete('/api/vacancies/:id', (req, res) => {
    const id = req.params.id;
    const ws = loadWorkspace();
    const target = ws.vacancies.find((v) => v.id === id);
    ws.vacancies = ws.vacancies.filter((v) => v.id !== id);
    const saved = saveWorkspace(ws);
    appendActivityLog({
      category: 'workspace',
      level: 'info',
      action: 'vacancy.delete',
      message: `Удалена вакансия: ${target ? `«${target.title}»` : id}.`,
      details: { id, remainingCount: saved.vacancies.length },
    });
    res.json({ ok: true, workspace: saved });
  });

  app.post('/api/vacancies/clear', (_req, res) => {
    const ws = loadWorkspace();
    const prevCount = ws.vacancies.length;
    ws.vacancies = [];
    ws.lastCollectionNotice = null;
    ws.lastAnalysisNotice = null;
    const saved = saveWorkspace(ws);
    appendActivityLog({
      category: 'workspace',
      level: 'warn',
      action: 'vacancies.clear',
      message: `Список вакансий очищен (удалено ${prevCount} шт.).`,
      details: { removedCount: prevCount },
    });
    res.json({ ok: true, workspace: saved });
  });

  app.post('/api/vacancies/demo', (_req, res) => {
    const ws = loadWorkspace();
    const demoItems = createDemoVacancies();
    const existingIds = new Set(ws.vacancies.map((v) => v.id));
    let added = 0;
    for (const item of demoItems) {
      if (!existingIds.has(item.id)) {
        ws.vacancies.push(item);
        added += 1;
      }
    }
    if (!ws.resumeText.trim()) {
      ws.resumeText = DEMO_RESUME_SAMPLE;
    }
    const saved = saveWorkspace(ws);
    appendActivityLog({
      category: 'workspace',
      level: 'info',
      action: 'vacancies.demo.load',
      message: `Загружена демо-выборка (добавлено ${added} вакансий, всего ${saved.vacancies.length}).`,
      details: { added, total: saved.vacancies.length },
    });
    res.json({ ok: true, workspace: saved });
  });

  app.put('/api/workspace/settings', (req, res) => {
    const body = req.body as {
      resumeText?: unknown;
      stopWords?: unknown;
      synonymGroups?: unknown;
      resumeMatchOverrides?: unknown;
    };

    const ws = loadWorkspace();
    if (typeof body.resumeText === 'string') {
      ws.resumeText = body.resumeText.slice(0, 100000);
    }
    if (Array.isArray(body.stopWords)) {
      ws.stopWords = Array.from(
        new Set(body.stopWords.map((w) => String(w).trim()).filter((w) => w.length > 0 && w.length <= 80)),
      );
    }
    if (Array.isArray(body.synonymGroups)) {
      const cleaned: SynonymGroup[] = [];
      for (const raw of body.synonymGroups) {
        if (!raw || typeof raw !== 'object') continue;
        const rec = raw as Record<string, unknown>;
        const canonical = typeof rec.canonical === 'string' ? rec.canonical.trim() : '';
        if (!canonical) continue;
        const aliases = Array.isArray(rec.aliases)
          ? Array.from(
              new Set(
                rec.aliases
                  .map((a) => String(a).trim())
                  .filter((a) => a.length > 0 && a.toLowerCase() !== canonical.toLowerCase()),
              ),
            )
          : [];
        cleaned.push({
          id: typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : `syn-${Date.now()}-${cleaned.length}`,
          canonical,
          aliases,
        });
      }
      ws.synonymGroups = cleaned;
    }
    if (body.resumeMatchOverrides && typeof body.resumeMatchOverrides === 'object' && !Array.isArray(body.resumeMatchOverrides)) {
      ws.resumeMatchOverrides = sanitizeResumeOverrides(body.resumeMatchOverrides, ws.resumeText);
    } else if (typeof body.resumeText === 'string') {
      // Drop any saved manual overrides whose matched phrase no longer exists in the updated resume
      ws.resumeMatchOverrides = sanitizeResumeOverrides(ws.resumeMatchOverrides, ws.resumeText);
    }

    const saved = saveWorkspace(ws);
    appendActivityLog({
      category: 'workspace',
      level: 'info',
      action: 'workspace.settings.save',
      message: 'Обновлены настройки рабочей области (резюме / стоп-слова / синонимы / отметки совпадений).',
      details: {
        updatedResume: typeof body.resumeText === 'string',
        resumeChars: saved.resumeText.length,
        stopWordsCount: saved.stopWords.length,
        synonymGroupsCount: saved.synonymGroups.length,
        resumeMatchOverridesCount: Object.keys(saved.resumeMatchOverrides ?? {}).length,
      },
    });
    res.json({ ok: true, workspace: saved });
  });

  app.post('/api/workspace/dismiss-corruption-warning', (_req, res) => {
    const ws = loadWorkspace();
    ws.corruptionWarning = null;
    const saved = saveWorkspace(ws);
    res.json({ ok: true, workspace: saved });
  });

  app.post('/api/analyze/estimate', (req, res) => {
    const body = (req.body || {}) as AnalyzeRequestPayload;
    const model = resolveGeminiModel(body.model);
    const batchSize = Math.max(1, Math.min(MAX_BATCH_ITEMS, Number(body.batchSize) || 6));
    const forceReanalyze = Boolean(body.forceReanalyze);

    const ws = loadWorkspace();
    let targets = ws.vacancies;
    if (Array.isArray(body.vacancyIds) && body.vacancyIds.length > 0) {
      const idSet = new Set(body.vacancyIds.map(String));
      targets = targets.filter((v) => idSet.has(v.id));
    } else if (body.onlyFailedOrPending !== false) {
      targets = targets.filter((v) => v.analysisStatus !== 'done' || forceReanalyze);
    }

    const usage = getGeminiUsageSnapshot();
    const estimate = estimateAnalysisForVacancies({
      vacancies: targets,
      cachedHashes: getAiCacheKeySet(),
      model,
      batchSize,
      modelUsage: usage.models[model],
      forceReanalyze,
    });

    res.json({ ok: true, estimate, geminiUsage: usage });
  });

  app.post('/api/gemini/probe', async (req, res) => {
    const body = (req.body || {}) as { model?: string };
    const model = resolveGeminiModel(body.model);
    const startedAt = Date.now();
    const result = await probeGeminiModel(model);
    const durationMs = Date.now() - startedAt;
    const geminiUsage = recordGeminiCallOutcome({
      model,
      status: result.health,
      tokensUsed: result.totalTokens,
      quotaScope: result.quotaScope,
      errorMessage: result.ok ? undefined : result.message,
      consumeRequest: result.consumeRequest,
    });

    appendActivityLog({
      category: 'gemini',
      level: result.ok ? 'info' : 'error',
      action: 'gemini.probe',
      message: `Проверка модели ${model} (${durationMs} мс): ${result.message}`,
      details: {
        model,
        ok: result.ok,
        health: result.health,
        quotaScope: result.quotaScope,
        httpStatus: result.httpStatus,
        apiStatus: result.apiStatus,
        quotaIds: result.quotaIds,
        retryAfterSec: result.retryAfterSec,
        totalTokens: result.totalTokens,
        durationMs,
        rawDetail: result.rawDetail,
      },
    });

    res.json({
      ok: result.ok,
      model,
      health: result.health,
      quotaScope: result.quotaScope,
      message: result.message,
      geminiUsage,
    });
  });

  app.put('/api/gemini/limits', (req, res) => {
    const body = (req.body || {}) as { limits?: Record<string, unknown> };
    const raw = body.limits && typeof body.limits === 'object' ? body.limits : {};
    const parsed: Partial<Record<AllowedGeminiModel, number>> = {};

    for (const model of ALLOWED_GEMINI_MODELS) {
      const val = Number(raw[model]);
      if (Number.isFinite(val) && val >= 0) {
        parsed[model] = Math.min(100000, Math.round(val));
      }
    }

    const geminiUsage = updateGeminiModelLimits(parsed);
    appendActivityLog({
      category: 'gemini',
      level: 'info',
      action: 'gemini.limits.update',
      message: `Обновлены дневные лимиты моделей ИИ: ${JSON.stringify(parsed)}.`,
      details: { limits: parsed },
    });
    res.json({ ok: true, geminiUsage });
  });

  app.post('/api/gemini/usage/reset', (req, res) => {
    const body = (req.body || {}) as { model?: string };
    const targetModel = ALLOWED_GEMINI_MODELS.includes(body.model as AllowedGeminiModel)
      ? (body.model as AllowedGeminiModel)
      : undefined;
    const geminiUsage = resetGeminiDailyUsage(targetModel);
    appendActivityLog({
      category: 'gemini',
      level: 'warn',
      action: 'gemini.usage.reset',
      message: `Сброшен локальный счётчик запросов ИИ (${targetModel ?? 'все модели'}).`,
      details: { targetModel: targetModel ?? 'all' },
    });
    res.json({ ok: true, geminiUsage });
  });

  app.post('/api/analyze/start', (req, res) => {
    const body = (req.body || {}) as AnalyzeRequestPayload;
    const maxRequestsNum = Number(body.maxRequests);
    const result = startAnalysisJob({
      onlyFailedOrPending: body.onlyFailedOrPending !== false,
      vacancyIds: Array.isArray(body.vacancyIds) ? body.vacancyIds.map(String) : undefined,
      batchSize: Math.max(1, Math.min(MAX_BATCH_ITEMS, Number(body.batchSize) || 6)),
      delayMs: Number(body.delayMs) || 4500,
      forceReanalyze: Boolean(body.forceReanalyze),
      model: resolveGeminiModel(body.model),
      maxRequests: Number.isFinite(maxRequestsNum) && maxRequestsNum > 0 ? Math.floor(maxRequestsNum) : undefined,
    });

    if (!result.started) {
      appendActivityLog({
        category: 'gemini',
        level: 'warn',
        action: 'gemini.analyze.rejected',
        message: `Запуск ИИ-разбора отклонён: ${result.error}`,
        details: { model: body.model, error: result.error },
      });
      res.status(400).json({ error: result.error });
      return;
    }

    res.status(202).json({ ok: true, activeJob: result.job });
  });

  app.post('/api/cache/clear', (_req, res) => {
    const prev = getAiCacheCount();
    clearAiCache();
    appendActivityLog({
      category: 'workspace',
      level: 'warn',
      action: 'cache.clear',
      message: `Локальный кэш ИИ-описаний очищен (было записей: ${prev}).`,
      details: { previousCount: prev },
    });
    res.json({ ok: true, aiCacheCount: 0 });
  });

  // --- Activity Logs API (for user inspection & automated diagnostics) ---

  const VALID_LEVELS = new Set<string>(['info', 'warn', 'error', 'all']);
  const VALID_CATEGORIES = new Set<string>(['ui', 'hh', 'gemini', 'workspace', 'export', 'job', 'system', 'all']);
  const VALID_SOURCES = new Set<string>(['server', 'client', 'all']);

  app.get('/api/logs', (req, res) => {
    const levelRaw = typeof req.query.level === 'string' ? req.query.level : 'all';
    const catRaw = typeof req.query.category === 'string' ? req.query.category : 'all';
    const srcRaw = typeof req.query.source === 'string' ? req.query.source : 'all';
    const q = typeof req.query.q === 'string' ? req.query.q.slice(0, 120) : '';
    const limit = Math.max(1, Math.min(1000, Number(req.query.limit) || 250));

    const result = queryActivityLogs({
      limit,
      level: VALID_LEVELS.has(levelRaw) ? (levelRaw as ActivityLogLevel | 'all') : 'all',
      category: VALID_CATEGORIES.has(catRaw) ? (catRaw as ActivityLogCategory | 'all') : 'all',
      source: VALID_SOURCES.has(srcRaw) ? (srcRaw as ActivityLogSource | 'all') : 'all',
      q,
    });

    res.json({
      ok: true,
      ...result,
      logFilePath: 'data/activity.log.jsonl',
    });
  });

  app.post('/api/logs/client', (req, res) => {
    const body = (req.body || {}) as {
      events?: Array<{
        level?: unknown;
        category?: unknown;
        action?: unknown;
        message?: unknown;
        details?: unknown;
      }>;
    };

    const rawEvents = Array.isArray(body.events) ? body.events.slice(0, 30) : [];
    let recorded = 0;

    for (const ev of rawEvents) {
      if (!ev || typeof ev !== 'object') continue;
      const action = typeof ev.action === 'string' ? ev.action.trim() : '';
      const message = typeof ev.message === 'string' ? ev.message.trim() : '';
      if (!action || !message) continue;

      const level: ActivityLogLevel =
        ev.level === 'error' || ev.level === 'warn' || ev.level === 'info' ? ev.level : 'info';
      const category: ActivityLogCategory =
        typeof ev.category === 'string' && VALID_CATEGORIES.has(ev.category) && ev.category !== 'all'
          ? (ev.category as ActivityLogCategory)
          : 'ui';
      const details =
        ev.details && typeof ev.details === 'object' && !Array.isArray(ev.details)
          ? (ev.details as Record<string, unknown>)
          : undefined;

      appendActivityLog({
        source: 'client',
        level,
        category,
        action,
        message,
        details,
      });
      recorded += 1;
    }

    res.status(202).json({ ok: true, recorded });
  });

  app.post('/api/logs/clear', (_req, res) => {
    clearActivityLogs();
    res.json({ ok: true });
  });

  app.get('/api/logs/export', (req, res) => {
    const format = req.query.format === 'jsonl' ? 'jsonl' : 'txt';
    const stamp = new Date().toISOString().slice(0, 10);
    if (format === 'jsonl') {
      res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="vacansiyaradar-log-${stamp}.jsonl"`);
      res.send(readRawActivityLogJsonl());
    } else {
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="vacansiyaradar-log-${stamp}.txt"`);
      res.send(formatActivityLogsAsText());
    }
  });

  const httpServer = http.createServer(app);

  // --- Frontend Serving (Vite dev middleware or production dist) ---
  if (!isProduction) {
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: { server: httpServer },
        watch: process.env.DISABLE_HMR === 'true' ? null : {},
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  httpServer.listen(PORT, HOST, () => {
    const ws = loadWorkspace();
    appendActivityLog({
      category: 'system',
      level: 'info',
      action: 'server.start',
      message: `Сервер ВакансияРадар запущен на ${HOST}:${PORT} (${isProduction ? 'prod' : 'dev'}, вакансий в базе: ${ws.vacancies.length}, Gemini ключ: ${isGeminiConfigured() ? 'подключён' : 'не задан'}, Groq ключ: ${isGroqConfigured() ? 'подключён' : 'не задан'}).`,
      details: {
        host: HOST,
        port: PORT,
        mode: isProduction ? 'production' : 'development',
        vacanciesCount: ws.vacancies.length,
        aiCacheCount: getAiCacheCount(),
        geminiConfigured: isGeminiConfigured(),
        groqConfigured: isGroqConfigured(),
        defaultModel: DEFAULT_GEMINI_MODEL,
      },
    });
    console.log(`ВакансияРадар запущен на http://${HOST}:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Не удалось запустить сервер:', err);
  process.exit(1);
});
