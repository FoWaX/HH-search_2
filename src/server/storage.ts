import fs from 'node:fs';
import path from 'node:path';
import {
  AI_MODEL_OPTIONS,
  DEFAULT_STOP_WORDS,
  DEFAULT_SYNONYM_GROUPS,
  getProviderForModel,
} from '../shared/constants';
import { cleanResumePhrase, isPhrasePresentInResume } from '../shared/matcher';
import type {
  AllowedGeminiModel,
  ExtractedKeyword,
  GeminiModelHealth,
  GeminiModelUsageState,
  GeminiQuotaScope,
  GeminiUsageSnapshot,
  ResumeMatchOverrideEntry,
  WorkspaceState,
} from '../shared/types';
import { appendActivityLog } from './activityLogger';

const DATA_DIR = path.resolve(process.cwd(), 'data');
const WORKSPACE_FILE = path.resolve(DATA_DIR, 'workspace.json');
const AI_CACHE_FILE = path.resolve(DATA_DIR, 'ai-cache.json');
const GEMINI_USAGE_FILE = path.resolve(DATA_DIR, 'gemini-usage.json');

const TRACKED_MODELS: ReadonlyArray<AllowedGeminiModel> = AI_MODEL_OPTIONS.map((m) => m.id);

export const DEFAULT_DAILY_LIMITS: Record<AllowedGeminiModel, number> = Object.fromEntries(
  AI_MODEL_OPTIONS.map((m) => [m.id, m.defaultDailyLimit]),
) as Record<AllowedGeminiModel, number>;

interface AiCacheEntry {
  model: string;
  cachedAt: string;
  keywords: ExtractedKeyword[];
}

type AiCacheMap = Record<string, AiCacheEntry>;

interface StoredModelUsage {
  requestsToday: number;
  tokensToday: number;
  dailyLimit: number;
  recentRequestTimestamps: number[];
  lastStatus: GeminiModelHealth;
  quotaScope?: GeminiQuotaScope;
  lastCheckedAt?: string;
  lastError?: string;
}

interface StoredGeminiUsage {
  usageDateUtc: string;
  models: Record<AllowedGeminiModel, StoredModelUsage>;
}

function ensureDataDir(): void {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

function writeJsonAtomic(filePath: string, data: unknown, allowedBaseDir = DATA_DIR): void {
  const baseDir = path.resolve(allowedBaseDir);
  if (!fs.existsSync(baseDir)) {
    fs.mkdirSync(baseDir, { recursive: true });
  }
  // Ensure strict confinement inside baseDir
  const resolved = path.resolve(filePath);
  if (!resolved.startsWith(baseDir + path.sep)) {
    throw new Error('Недопустимый путь для записи локального файла.');
  }
  const tmpPath = `${resolved}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmpPath, resolved);
}

export function sanitizeResumeOverrides(
  raw: unknown,
  resumeText?: string,
): Record<string, ResumeMatchOverrideEntry> {
  const out: Record<string, ResumeMatchOverrideEntry> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = k.trim();
    if (!key || key.length > 200) continue;
    if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
    const rec = v as Record<string, unknown>;
    if (rec.decision !== 'present' && rec.decision !== 'absent') continue;
    if (typeof rec.phrase !== 'string') continue;
    const phrase = cleanResumePhrase(rec.phrase).slice(0, 500);
    if (!phrase) continue;
    if (typeof resumeText === 'string' && !isPhrasePresentInResume(phrase, resumeText)) {
      continue;
    }
    out[key] = { decision: rec.decision, phrase };
  }
  return out;
}

export function createEmptyWorkspace(): WorkspaceState {
  return {
    vacancies: [],
    resumeText: '',
    stopWords: [...DEFAULT_STOP_WORDS],
    synonymGroups: DEFAULT_SYNONYM_GROUPS.map((g) => ({ ...g, aliases: [...g.aliases] })),
    resumeMatchOverrides: {},
    lastCollectionNotice: null,
    lastAnalysisNotice: null,
    corruptionWarning: null,
    updatedAt: new Date().toISOString(),
  };
}

function backupCorruptedWorkspaceFile(resolvedFile: string): string {
  const dir = path.dirname(resolvedFile);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  let backupName = `workspace.corrupted-${stamp}.json`;
  let backupPath = path.resolve(dir, backupName);
  let counter = 1;
  while (fs.existsSync(backupPath)) {
    backupName = `workspace.corrupted-${stamp}-${counter}.json`;
    backupPath = path.resolve(dir, backupName);
    counter += 1;
  }
  if (!backupPath.startsWith(path.resolve(dir) + path.sep)) {
    throw new Error('Недопустимый путь для резервной копии.');
  }
  fs.copyFileSync(resolvedFile, backupPath);
  return backupName;
}

export function loadWorkspace(workspaceFilePath = WORKSPACE_FILE): WorkspaceState {
  const resolvedFile = path.resolve(workspaceFilePath);
  const dir = path.dirname(resolvedFile);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  if (!fs.existsSync(resolvedFile)) {
    const empty = createEmptyWorkspace();
    writeJsonAtomic(resolvedFile, empty, dir);
    return empty;
  }

  try {
    const raw = fs.readFileSync(resolvedFile, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('workspace.json не является JSON-объектом');
    }
    const obj = parsed as Partial<WorkspaceState>;
    const resumeText = typeof obj.resumeText === 'string' ? obj.resumeText : '';
    return {
      vacancies: Array.isArray(obj.vacancies) ? obj.vacancies : [],
      resumeText,
      stopWords: Array.isArray(obj.stopWords) ? obj.stopWords : [...DEFAULT_STOP_WORDS],
      synonymGroups: Array.isArray(obj.synonymGroups)
        ? obj.synonymGroups
        : DEFAULT_SYNONYM_GROUPS.map((g) => ({ ...g, aliases: [...g.aliases] })),
      resumeMatchOverrides: sanitizeResumeOverrides(obj.resumeMatchOverrides, resumeText),
      lastCollectionNotice: obj.lastCollectionNotice ?? null,
      lastAnalysisNotice: obj.lastAnalysisNotice ?? null,
      corruptionWarning:
        obj.corruptionWarning &&
        typeof obj.corruptionWarning.backupFileName === 'string' &&
        typeof obj.corruptionWarning.message === 'string'
          ? obj.corruptionWarning
          : null,
      updatedAt: typeof obj.updatedAt === 'string' ? obj.updatedAt : new Date().toISOString(),
    };
  } catch (err) {
    let backupFileName = '';
    try {
      backupFileName = backupCorruptedWorkspaceFile(resolvedFile);
    } catch {
      backupFileName = 'не удалось создать копию';
    }

    const message = `Файл workspace.json был повреждён и не смог открыться. Исходный файл сохранён как резервная копия data/${backupFileName}, открыта чистая рабочая область.`;
    appendActivityLog({
      category: 'workspace',
      level: 'error',
      action: 'workspace.corrupted.backup',
      message,
      details: {
        backupFileName,
        error: err instanceof Error ? err.message : String(err),
      },
    });

    const recovered: WorkspaceState = {
      ...createEmptyWorkspace(),
      corruptionWarning: {
        backupFileName,
        message,
      },
    };
    try {
      writeJsonAtomic(resolvedFile, recovered, dir);
    } catch {
      // Return recovered workspace even if disk write fails
    }
    return recovered;
  }
}

export function saveWorkspace(state: WorkspaceState, workspaceFilePath = WORKSPACE_FILE): WorkspaceState {
  const resolvedFile = path.resolve(workspaceFilePath);
  const next: WorkspaceState = {
    ...state,
    resumeMatchOverrides: sanitizeResumeOverrides(state.resumeMatchOverrides, state.resumeText),
    updatedAt: new Date().toISOString(),
  };
  writeJsonAtomic(resolvedFile, next, path.dirname(resolvedFile));
  return next;
}

function loadAiCache(): AiCacheMap {
  ensureDataDir();
  if (!fs.existsSync(AI_CACHE_FILE)) {
    return {};
  }
  try {
    const raw = fs.readFileSync(AI_CACHE_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as AiCacheMap) : {};
  } catch {
    return {};
  }
}

function saveAiCache(cache: AiCacheMap): void {
  writeJsonAtomic(AI_CACHE_FILE, cache);
}

export function getCachedExtraction(hash: string): ExtractedKeyword[] | null {
  const cache = loadAiCache();
  const entry = cache[hash];
  if (!entry || !Array.isArray(entry.keywords)) return null;
  return entry.keywords;
}

export function getAiCacheKeySet(): Set<string> {
  const cache = loadAiCache();
  const keys = new Set<string>();
  for (const [k, entry] of Object.entries(cache)) {
    if (entry && Array.isArray(entry.keywords)) {
      keys.add(k);
    }
  }
  return keys;
}

export function setCachedExtraction(hash: string, model: string, keywords: ExtractedKeyword[]): void {
  const cache = loadAiCache();
  cache[hash] = {
    model,
    cachedAt: new Date().toISOString(),
    keywords,
  };
  saveAiCache(cache);
}

export function getAiCacheCount(): number {
  return Object.keys(loadAiCache()).length;
}

export function clearAiCache(): void {
  saveAiCache({});
}

// --- Gemini per-model usage & availability tracking (daily reset at 00:00 America/Los_Angeles PT) ---

export function getCurrentPacificDateString(now = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const year = parts.find((p) => p.type === 'year')?.value ?? '1970';
  const month = parts.find((p) => p.type === 'month')?.value ?? '01';
  const day = parts.find((p) => p.type === 'day')?.value ?? '01';
  return `${year}-${month}-${day}`;
}

function createFreshModelUsage(model: AllowedGeminiModel, dailyLimit?: number): StoredModelUsage {
  return {
    requestsToday: 0,
    tokensToday: 0,
    dailyLimit:
      typeof dailyLimit === 'number' && Number.isFinite(dailyLimit) && dailyLimit >= 0
        ? Math.min(100000, Math.round(dailyLimit))
        : DEFAULT_DAILY_LIMITS[model],
    recentRequestTimestamps: [],
    lastStatus: 'unknown',
  };
}

function loadStoredGeminiUsage(
  now = new Date(),
  usageFilePath = GEMINI_USAGE_FILE,
): StoredGeminiUsage {
  const resolvedFile = path.resolve(usageFilePath);
  const dir = path.dirname(resolvedFile);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const todayPt = getCurrentPacificDateString(now);
  let parsed: Partial<StoredGeminiUsage> | null = null;

  if (fs.existsSync(resolvedFile)) {
    try {
      const raw = fs.readFileSync(resolvedFile, 'utf8');
      const obj = JSON.parse(raw);
      if (obj && typeof obj === 'object') {
        parsed = obj as Partial<StoredGeminiUsage>;
      }
    } catch {
      parsed = null;
    }
  }

  const sameDay = parsed?.usageDateUtc === todayPt;
  const models = {} as Record<AllowedGeminiModel, StoredModelUsage>;
  const cutoffMs = now.getTime() - 60_000;

  for (const model of TRACKED_MODELS) {
    const prev = parsed?.models?.[model];
    const preservedLimit =
      typeof prev?.dailyLimit === 'number' && Number.isFinite(prev.dailyLimit) && prev.dailyLimit >= 0
        ? Math.min(100000, Math.round(prev.dailyLimit))
        : DEFAULT_DAILY_LIMITS[model];

    if (sameDay && prev) {
      models[model] = {
        requestsToday: Math.max(0, Number(prev.requestsToday) || 0),
        tokensToday: Math.max(0, Number(prev.tokensToday) || 0),
        dailyLimit: preservedLimit,
        recentRequestTimestamps: Array.isArray(prev.recentRequestTimestamps)
          ? prev.recentRequestTimestamps.filter((ts) => typeof ts === 'number' && ts >= cutoffMs)
          : [],
        lastStatus: prev.lastStatus ?? 'unknown',
        quotaScope: prev.quotaScope,
        lastCheckedAt: prev.lastCheckedAt,
        lastError: prev.lastError,
      };
    } else {
      models[model] = createFreshModelUsage(model, preservedLimit);
    }
  }

  return {
    usageDateUtc: todayPt,
    models,
  };
}

function saveStoredGeminiUsage(
  usage: StoredGeminiUsage,
  usageFilePath = GEMINI_USAGE_FILE,
): void {
  const resolvedFile = path.resolve(usageFilePath);
  writeJsonAtomic(resolvedFile, usage, path.dirname(resolvedFile));
}

function toPublicModelUsage(
  model: AllowedGeminiModel,
  stored: StoredModelUsage,
  nowMs: number,
): GeminiModelUsageState {
  const recentCount = stored.recentRequestTimestamps.filter((ts) => ts >= nowMs - 60_000).length;
  const rawRemaining = Math.max(0, stored.dailyLimit - stored.requestsToday);
  const remainingEstimate =
    stored.lastStatus === 'quota_exhausted' && stored.quotaScope === 'daily' ? 0 : rawRemaining;

  return {
    model,
    provider: getProviderForModel(model),
    requestsToday: stored.requestsToday,
    tokensToday: stored.tokensToday,
    requestsLastMinute: recentCount,
    dailyLimit: stored.dailyLimit,
    remainingEstimate,
    lastStatus: stored.lastStatus,
    quotaScope: stored.quotaScope,
    lastCheckedAt: stored.lastCheckedAt,
    lastError: stored.lastError,
  };
}

export function getGeminiUsageSnapshot(
  now = new Date(),
  usageFilePath = GEMINI_USAGE_FILE,
): GeminiUsageSnapshot {
  const stored = loadStoredGeminiUsage(now, usageFilePath);
  const nowMs = now.getTime();
  const models = {} as Record<AllowedGeminiModel, GeminiModelUsageState>;
  for (const model of TRACKED_MODELS) {
    models[model] = toPublicModelUsage(model, stored.models[model], nowMs);
  }
  return {
    usageDateUtc: stored.usageDateUtc,
    models,
  };
}

export function recordGeminiCallOutcome(params: {
  model: AllowedGeminiModel;
  status: GeminiModelHealth;
  tokensUsed?: number;
  quotaScope?: GeminiQuotaScope;
  errorMessage?: string;
  consumeRequest?: boolean;
  now?: Date;
  usageFilePath?: string;
}): GeminiUsageSnapshot {
  const now = params.now ?? new Date();
  const usageFilePath = params.usageFilePath ?? GEMINI_USAGE_FILE;
  const nowMs = now.getTime();
  const stored = loadStoredGeminiUsage(now, usageFilePath);
  const entry = stored.models[params.model];

  if (params.consumeRequest !== false) {
    entry.requestsToday += 1;
    entry.recentRequestTimestamps = [
      ...entry.recentRequestTimestamps.filter((ts) => ts >= nowMs - 60_000),
      nowMs,
    ];
  }
  if (typeof params.tokensUsed === 'number' && Number.isFinite(params.tokensUsed) && params.tokensUsed > 0) {
    entry.tokensToday += Math.round(params.tokensUsed);
  }
  entry.lastStatus = params.status;
  entry.quotaScope = params.quotaScope;
  entry.lastCheckedAt = now.toISOString();
  entry.lastError = params.status === 'ok' ? undefined : params.errorMessage;

  saveStoredGeminiUsage(stored, usageFilePath);
  return getGeminiUsageSnapshot(now, usageFilePath);
}

export function updateGeminiModelLimits(
  limits: Partial<Record<AllowedGeminiModel, number>>,
): GeminiUsageSnapshot {
  const now = new Date();
  const stored = loadStoredGeminiUsage(now);

  for (const model of TRACKED_MODELS) {
    const val = limits[model];
    if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
      stored.models[model].dailyLimit = Math.min(100000, Math.round(val));
    }
  }

  saveStoredGeminiUsage(stored);
  return getGeminiUsageSnapshot(now);
}

export function resetGeminiDailyUsage(model?: AllowedGeminiModel): GeminiUsageSnapshot {
  const now = new Date();
  const stored = loadStoredGeminiUsage(now);
  const targets = model ? [model] : TRACKED_MODELS;

  for (const m of targets) {
    stored.models[m] = createFreshModelUsage(m, stored.models[m].dailyLimit);
  }

  saveStoredGeminiUsage(stored);
  return getGeminiUsageSnapshot(now);
}
