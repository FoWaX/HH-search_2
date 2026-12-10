import type { ActivityLogCategory, ActivityLogLevel } from '../shared/types';

interface ClientLogPayload {
  level: ActivityLogLevel;
  category: ActivityLogCategory;
  action: string;
  message: string;
  details?: Record<string, unknown>;
}

const queue: ClientLogPayload[] = [];
let flushTimer: number | null = null;
let globalHandlersInstalled = false;

function scheduleFlush(immediate = false): void {
  if (immediate) {
    if (flushTimer !== null) {
      window.clearTimeout(flushTimer);
      flushTimer = null;
    }
    void flushClientLogs();
    return;
  }
  if (flushTimer !== null) return;
  flushTimer = window.setTimeout(() => {
    flushTimer = null;
    void flushClientLogs();
  }, 900);
}

export async function flushClientLogs(useBeacon = false): Promise<void> {
  if (queue.length === 0) return;
  const batch = queue.splice(0, 30);
  const body = JSON.stringify({ events: batch });

  if (useBeacon && typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
    try {
      const blob = new Blob([body], { type: 'application/json' });
      navigator.sendBeacon('/api/logs/client', blob);
      return;
    } catch {
      // Fall back to fetch below
    }
  }

  try {
    await fetch('/api/logs/client', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      keepalive: true,
    });
  } catch {
    // Logging must never break UI
  }
}

export function logClientAction(
  action: string,
  message: string,
  options: {
    level?: ActivityLogLevel;
    category?: ActivityLogCategory;
    details?: Record<string, unknown>;
    immediate?: boolean;
  } = {},
): void {
  if (typeof window === 'undefined') return;
  queue.push({
    level: options.level ?? 'info',
    category: options.category ?? 'ui',
    action,
    message,
    details: options.details,
  });
  scheduleFlush(options.immediate || options.level === 'error' || queue.length >= 10);
}

export function installGlobalClientErrorLogging(): void {
  if (typeof window === 'undefined' || globalHandlersInstalled) return;
  globalHandlersInstalled = true;

  window.addEventListener('error', (event) => {
    const msg = event.message || 'Необработанная ошибка JavaScript в браузере';
    logClientAction('ui.window.error', msg, {
      level: 'error',
      category: 'ui',
      details: {
        filename: event.filename,
        lineno: event.lineno,
        colno: event.colno,
      },
      immediate: true,
    });
  });

  window.addEventListener('unhandledrejection', (event) => {
    const reason = event.reason instanceof Error ? event.reason.message : String(event.reason ?? 'Unknown rejection');
    logClientAction('ui.promise.unhandled', `Необработанная ошибка Promise: ${reason}`, {
      level: 'error',
      category: 'ui',
      immediate: true,
    });
  });

  window.addEventListener('pagehide', () => {
    void flushClientLogs(true);
  });
}
