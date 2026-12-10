import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_STOP_WORDS, DEFAULT_SYNONYM_GROUPS } from '../shared/constants';
import type {
  AllowedGeminiModel,
  ExtractedKeyword,
  GeminiModelHealth,
  GeminiModelUsageState,
  GeminiQuotaScope,
  GeminiUsageSnapshot,
  WorkspaceState,
} from '../shared/types';

const DATA_DIR = path.resolve(process.cwd(), 'data');
const WORKSPACE_FILE = path.resolve(DATA_DIR, 'workspace.json');
const AI_CACHE_FILE = path.resolve(DATA_DIR, 'ai-cache.json');
const GEMINI_USAGE_FILE = path.resolve(DATA_DIR, 'gemini-usage.json');

const TRACKED_MODELS: ReadonlyArray<AllowedGeminiModel> = [
  'gemini-4-hydrogen',
  'gemini-3.5-flash-lite',
];

export const DEFAULT_DAILY_LIMITS: Record<AllowedGeminiModel, number> = {
  'gemini-4-hydrogen': 20,
  'gemini-3.5-flash-lite': 20,
};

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

function writeJsonAtomic(filePath: string, data: unknown): void {
  ensureDataDir();
  // Ensure strict confinement inside DATA_DIR
  const resolved = path.resolve(filePath);
  if (!resolved.startsWith(DATA_DIR + path.sep)) {
    throw new Error('Недопустимый путь для записи локального файла.');
  }
  const tmpPath = `${resolved}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmpPath, resolved);
}

export function createEmptyWorkspace(): WorkspaceState {
  return {
    vacancies: [],
    resumeText: '',
    stopWords: [...DEFAULT_STOP_WORDS],
    synonymGroups: DEFAULT_SYNONYM_GROUPS.map((g) => ({ ...g, aliases: [...g.aliases] })),
    lastCollectionNotice: null,
    lastAnalysisNotice: null,
    updatedAt: new Date().toISOString(),
  };
}

export function loadWorkspace(): WorkspaceState {
  ensureDataDir();
  if (!fs.existsSync(WORKSPACE_FILE)) {
    const empty = createEmptyWorkspace();
    writeJsonAtomic(WORKSPACE_FILE, empty);
    return empty;
  }

  try {
    const raw = fs.readFileSync(WORKSPACE_FILE, 'utf8');
    const parsed = JSON.parse(raw) as Partial<WorkspaceState>;
    return {
      vacancies: Array.isArray(parsed.vacancies) ? parsed.vacancies : [],
      resumeText: typeof parsed.resumeText === 'string' ? parsed.resumeText : '',
      stopWords: Array.isArray(parsed.stopWords) ? parsed.stopWords : [...DEFAULT_STOP_WORDS],
      synonymGroups: Array.isArray(parsed.synonymGroups)
        ? parsed.synonymGroups
        : DEFAULT_SYNONYM_GROUPS.map((g) => ({ ...g, aliases: [...g.aliases] })),
      lastCollectionNotice: parsed.lastCollectionNotice ?? null,
      lastAnalysisNotice: parsed.lastAnalysisNotice ?? null,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
    };
  } catch {
    return createEmptyWorkspace();
  }
}

export function saveWorkspace(state: WorkspaceState): WorkspaceState {
  const next: WorkspaceState = {
    ...state,
    updatedAt: new Date().toISOString(),
  };
  writeJsonAtomic(WORKSPACE_FILE, next);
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

// --- Gemini per-model usage & availability tracking ---

function getCurrentUtcDateString(now = new Date()): string {
  return now.toISOString().slice(0, 10);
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

function loadStoredGeminiUsage(now = new Date()): StoredGeminiUsage {
  ensureDataDir();
  const todayUtc = getCurrentUtcDateString(now);
  let parsed: Partial<StoredGeminiUsage> | null = null;

  if (fs.existsSync(GEMINI_USAGE_FILE)) {
    try {
      const raw = fs.readFileSync(GEMINI_USAGE_FILE, 'utf8');
      const obj = JSON.parse(raw);
      if (obj && typeof obj === 'object') {
        parsed = obj as Partial<StoredGeminiUsage>;
      }
    } catch {
      parsed = null;
    }
  }

  const sameDay = parsed?.usageDateUtc === todayUtc;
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
    usageDateUtc: todayUtc,
    models,
  };
}

function saveStoredGeminiUsage(usage: StoredGeminiUsage): void {
  writeJsonAtomic(GEMINI_USAGE_FILE, usage);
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

export function getGeminiUsageSnapshot(now = new Date()): GeminiUsageSnapshot {
  const stored = loadStoredGeminiUsage(now);
  const nowMs = now.getTime();
  return {
    usageDateUtc: stored.usageDateUtc,
    models: {
      'gemini-4-hydrogen': toPublicModelUsage('gemini-4-hydrogen', stored.models['gemini-4-hydrogen'], nowMs),
      'gemini-3.5-flash-lite': toPublicModelUsage(
        'gemini-3.5-flash-lite',
        stored.models['gemini-3.5-flash-lite'],
        nowMs,
      ),
    },
  };
}

export function recordGeminiCallOutcome(params: {
  model: AllowedGeminiModel;
  status: GeminiModelHealth;
  tokensUsed?: number;
  quotaScope?: GeminiQuotaScope;
  errorMessage?: string;
  consumeRequest?: boolean;
}): GeminiUsageSnapshot {
  const now = new Date();
  const nowMs = now.getTime();
  const stored = loadStoredGeminiUsage(now);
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

  saveStoredGeminiUsage(stored);
  return getGeminiUsageSnapshot(now);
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
