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
  ManualVacancyPayload,
  SynonymGroup,
  Vacancy,
} from './src/shared/types';
import {
  DEFAULT_GEMINI_MODEL,
  estimateAnalysisForVacancies,
  isGeminiConfigured,
  probeGeminiModel,
  resolveGeminiModel,
} from './src/server/geminiAnalyzer';
import { validateHhUrl } from './src/server/hhParser';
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
  saveWorkspace,
  updateGeminiModelLimits,
} from './src/server/storage';

async function startServer() {
  const app = express();
  const PORT = Number(process.env.PORT || 3000);

  app.use(express.json({ limit: '5mb' }));

  // --- API Routes ---

  app.get('/api/workspace', (_req, res) => {
    const workspace = loadWorkspace();
    res.json({
      workspace,
      activeJob: getActiveJob(),
      aiCacheCount: getAiCacheCount(),
      geminiConfigured: isGeminiConfigured(),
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

  app.post('/api/hh/collect', (req, res) => {
    const body = req.body as Partial<CollectRequestPayload>;
    const mode = body.mode === 'urls' ? 'urls' : 'search';

    if (mode === 'search' && (!body.query || !body.query.trim())) {
      res.status(400).json({ error: 'Введите поисковый запрос (например: Frontend разработчик).' });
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

    const result = startCollectionJob({
      mode,
      query: body.query?.trim(),
      area: body.area?.trim(),
      experience: body.experience?.trim(),
      limit: Number(body.limit) || 15,
      urls: Array.isArray(body.urls) ? body.urls.map(String) : undefined,
      includeSimilar: Boolean(body.includeSimilar),
      similarPerVacancy: Number(body.similarPerVacancy) || 2,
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

    res.status(201).json({ ok: true, vacancy, workspace: saved });
  });

  app.delete('/api/vacancies/:id', (req, res) => {
    const id = req.params.id;
    const ws = loadWorkspace();
    ws.vacancies = ws.vacancies.filter((v) => v.id !== id);
    const saved = saveWorkspace(ws);
    res.json({ ok: true, workspace: saved });
  });

  app.post('/api/vacancies/clear', (_req, res) => {
    const ws = loadWorkspace();
    ws.vacancies = [];
    ws.lastCollectionNotice = null;
    ws.lastAnalysisNotice = null;
    const saved = saveWorkspace(ws);
    res.json({ ok: true, workspace: saved });
  });

  app.post('/api/vacancies/demo', (_req, res) => {
    const ws = loadWorkspace();
    const demoItems = createDemoVacancies();
    const existingIds = new Set(ws.vacancies.map((v) => v.id));
    for (const item of demoItems) {
      if (!existingIds.has(item.id)) {
        ws.vacancies.push(item);
      }
    }
    if (!ws.resumeText.trim()) {
      ws.resumeText = DEMO_RESUME_SAMPLE;
    }
    const saved = saveWorkspace(ws);
    res.json({ ok: true, workspace: saved });
  });

  app.put('/api/workspace/settings', (req, res) => {
    const body = req.body as {
      resumeText?: unknown;
      stopWords?: unknown;
      synonymGroups?: unknown;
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

    const saved = saveWorkspace(ws);
    res.json({ ok: true, workspace: saved });
  });

  app.post('/api/analyze/estimate', (req, res) => {
    const body = (req.body || {}) as AnalyzeRequestPayload;
    const model = resolveGeminiModel(body.model);
    const batchSize = Math.max(1, Math.min(5, Number(body.batchSize) || 3));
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
    const result = await probeGeminiModel(model);
    const geminiUsage = recordGeminiCallOutcome({
      model,
      status: result.health,
      tokensUsed: result.totalTokens,
      quotaScope: result.quotaScope,
      errorMessage: result.ok ? undefined : result.message,
      consumeRequest: result.consumeRequest,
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

    for (const model of ['gemini-4-hydrogen', 'gemini-3.5-flash-lite'] as const) {
      const val = Number(raw[model]);
      if (Number.isFinite(val) && val >= 0) {
        parsed[model] = Math.min(100000, Math.round(val));
      }
    }

    const geminiUsage = updateGeminiModelLimits(parsed);
    res.json({ ok: true, geminiUsage });
  });

  app.post('/api/gemini/usage/reset', (req, res) => {
    const body = (req.body || {}) as { model?: string };
    const targetModel =
      body.model === 'gemini-4-hydrogen' || body.model === 'gemini-3.5-flash-lite'
        ? body.model
        : undefined;
    const geminiUsage = resetGeminiDailyUsage(targetModel);
    res.json({ ok: true, geminiUsage });
  });

  app.post('/api/analyze/start', (req, res) => {
    const body = (req.body || {}) as AnalyzeRequestPayload;
    const maxRequestsNum = Number(body.maxRequests);
    const result = startAnalysisJob({
      onlyFailedOrPending: body.onlyFailedOrPending !== false,
      vacancyIds: Array.isArray(body.vacancyIds) ? body.vacancyIds.map(String) : undefined,
      batchSize: Number(body.batchSize) || 3,
      delayMs: Number(body.delayMs) || 4500,
      forceReanalyze: Boolean(body.forceReanalyze),
      model: resolveGeminiModel(body.model),
      maxRequests: Number.isFinite(maxRequestsNum) && maxRequestsNum > 0 ? Math.floor(maxRequestsNum) : undefined,
    });

    if (!result.started) {
      res.status(400).json({ error: result.error });
      return;
    }

    res.status(202).json({ ok: true, activeJob: result.job });
  });

  app.post('/api/cache/clear', (_req, res) => {
    clearAiCache();
    res.json({ ok: true, aiCacheCount: 0 });
  });

  const httpServer = http.createServer(app);

  // --- Frontend Serving (Vite dev middleware or production dist) ---
  if (process.env.NODE_ENV !== 'production') {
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

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`ВакансияРадар запущен на http://localhost:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Не удалось запустить сервер:', err);
  process.exit(1);
});
