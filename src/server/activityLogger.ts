import fs from 'node:fs';
import path from 'node:path';
import type {
  ActivityLogCategory,
  ActivityLogEntry,
  ActivityLogLevel,
  ActivityLogSource,
} from '../shared/types';

const DATA_DIR = path.resolve(process.cwd(), 'data');
export const ACTIVITY_LOG_FILE = path.join(DATA_DIR, 'activity.log.jsonl');
const MAX_STORED_ENTRIES = 2000;
const COMPACT_THRESHOLD = 2400;

let pendingLineCount = 0;

function ensureDataDir(filePath: string): void {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

/**
 * Redacts API keys, Bearer tokens, and query secrets from any logged string.
 */
export function redactSecrets(input: string): string {
  return input
    .replace(/AIza[0-9A-Za-z_-]{15,}/g, '[REDACTED_GEMINI_KEY]')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]{10,}/gi, '$1[REDACTED_TOKEN]')
    .replace(/([?&](?:key|api_key|token|access_token)=)[^&\s"']+/gi, '$1[REDACTED]');
}

/**
 * Sanitizes and bounds structured details so logs stay concise, safe, and free of secrets or huge blobs.
 */
export function sanitizeLogDetails(
  value: unknown,
  depth = 0,
): unknown {
  if (value === null || value === undefined) return undefined;
  if (typeof value === 'boolean' || typeof value === 'number') {
    return Number.isFinite(value as number) || typeof value === 'boolean' ? value : String(value);
  }
  if (typeof value === 'string') {
    const clean = redactSecrets(value);
    return clean.length > 600 ? `${clean.slice(0, 597)}…` : clean;
  }
  if (depth >= 3) {
    return '[depth_limit]';
  }
  if (Array.isArray(value)) {
    const limited = value.slice(0, 25).map((item) => sanitizeLogDetails(item, depth + 1));
    if (value.length > 25) {
      limited.push(`…(+${value.length - 25} more)`);
    }
    return limited;
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    const entries = Object.entries(value as Record<string, unknown>).slice(0, 30);
    for (const [k, v] of entries) {
      if (/api.?key|secret|password|authorization|cookie/i.test(k)) {
        out[k] = '[REDACTED]';
        continue;
      }
      const sanitized = sanitizeLogDetails(v, depth + 1);
      if (sanitized !== undefined) {
        out[k] = sanitized;
      }
    }
    return out;
  }
  return redactSecrets(String(value)).slice(0, 300);
}

function readAllLines(filePath: string): ActivityLogEntry[] {
  if (!fs.existsSync(filePath)) return [];
  try {
    const raw = fs.readFileSync(filePath, 'utf-8');
    if (!raw.trim()) return [];
    const lines = raw.split('\n');
    const entries: ActivityLogEntry[] = [];
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as ActivityLogEntry;
        if (parsed && typeof parsed.ts === 'string' && typeof parsed.action === 'string') {
          entries.push(parsed);
        }
      } catch {
        // Ignore malformed partial line
      }
    }
    return entries;
  } catch {
    return [];
  }
}

function compactLogFile(filePath: string): void {
  const entries = readAllLines(filePath);
  if (entries.length <= MAX_STORED_ENTRIES) {
    pendingLineCount = entries.length;
    return;
  }
  const kept = entries.slice(-MAX_STORED_ENTRIES);
  const content = kept.map((e) => JSON.stringify(e)).join('\n') + '\n';
  const tmpPath = `${filePath}.tmp`;
  fs.writeFileSync(tmpPath, content, 'utf-8');
  fs.renameSync(tmpPath, filePath);
  pendingLineCount = kept.length;
}

export interface AppendLogInput {
  source?: ActivityLogSource;
  level?: ActivityLogLevel;
  category: ActivityLogCategory;
  action: string;
  message: string;
  details?: Record<string, unknown>;
}

export function appendActivityLog(
  input: AppendLogInput,
  filePath = ACTIVITY_LOG_FILE,
): ActivityLogEntry {
  ensureDataDir(filePath);

  const sanitizedDetails =
    input.details && Object.keys(input.details).length > 0
      ? (sanitizeLogDetails(input.details) as Record<string, unknown>)
      : undefined;

  const entry: ActivityLogEntry = {
    id: `log-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    ts: new Date().toISOString(),
    source: input.source ?? 'server',
    level: input.level ?? 'info',
    category: input.category,
    action: input.action.slice(0, 80),
    message: redactSecrets(input.message).slice(0, 800),
    ...(sanitizedDetails ? { details: sanitizedDetails } : {}),
  };

  try {
    fs.appendFileSync(filePath, `${JSON.stringify(entry)}\n`, 'utf-8');
    pendingLineCount += 1;
    if (pendingLineCount >= COMPACT_THRESHOLD) {
      compactLogFile(filePath);
    }
  } catch {
    // Logging must never crash business logic
  }

  return entry;
}

export interface QueryLogsOptions {
  limit?: number;
  level?: ActivityLogLevel | 'all';
  category?: ActivityLogCategory | 'all';
  source?: ActivityLogSource | 'all';
  q?: string;
}

export function queryActivityLogs(
  options: QueryLogsOptions = {},
  filePath = ACTIVITY_LOG_FILE,
): { entries: ActivityLogEntry[]; total: number; errorCount: number; warnCount: number } {
  const all = readAllLines(filePath);
  let errorCount = 0;
  let warnCount = 0;
  for (const e of all) {
    if (e.level === 'error') errorCount += 1;
    else if (e.level === 'warn') warnCount += 1;
  }

  const qLower = (options.q ?? '').trim().toLowerCase();

  const filtered = all.filter((e) => {
    if (options.level && options.level !== 'all' && e.level !== options.level) return false;
    if (options.category && options.category !== 'all' && e.category !== options.category) return false;
    if (options.source && options.source !== 'all' && e.source !== options.source) return false;
    if (qLower) {
      const hay = `${e.action} ${e.message} ${e.details ? JSON.stringify(e.details) : ''}`.toLowerCase();
      if (!hay.includes(qLower)) return false;
    }
    return true;
  });

  const limit = Math.max(1, Math.min(1000, Number(options.limit) || 200));
  const newestFirst = filtered.slice(-limit).reverse();

  return {
    entries: newestFirst,
    total: filtered.length,
    errorCount,
    warnCount,
  };
}

export function clearActivityLogs(filePath = ACTIVITY_LOG_FILE): void {
  ensureDataDir(filePath);
  try {
    fs.writeFileSync(filePath, '', 'utf-8');
    pendingLineCount = 0;
  } catch {
    // Ignore
  }
  appendActivityLog(
    {
      source: 'server',
      level: 'info',
      category: 'system',
      action: 'logs.cleared',
      message: 'Журнал действий очищен пользователем.',
    },
    filePath,
  );
}

export function formatActivityLogsAsText(filePath = ACTIVITY_LOG_FILE): string {
  const all = readAllLines(filePath);
  if (all.length === 0) return 'Журнал действий пуст.\n';
  return all
    .map((e) => {
      const detailsPart = e.details ? ` | ${JSON.stringify(e.details)}` : '';
      return `[${e.ts}] [${e.level.toUpperCase()}] [${e.source}/${e.category}] ${e.action}: ${e.message}${detailsPart}`;
    })
    .join('\n') + '\n';
}

export function readRawActivityLogJsonl(filePath = ACTIVITY_LOG_FILE): string {
  if (!fs.existsSync(filePath)) return '';
  try {
    return fs.readFileSync(filePath, 'utf-8');
  } catch {
    return '';
  }
}
