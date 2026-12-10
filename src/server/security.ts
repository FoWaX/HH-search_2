import type { NextFunction, Request, Response } from 'express';
import path from 'node:path';

const SAFE_HTTP_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Resolves the bind host for the local HTTP server.
 * Defaults strictly to 127.0.0.1 unless explicitly overridden via HOST env var.
 */
export function resolveServerHost(envHost = process.env.HOST): string {
  const trimmed = typeof envHost === 'string' ? envHost.trim() : '';
  return trimmed || '127.0.0.1';
}

function safeDecodeRepeated(raw: string): string {
  let current = raw;
  for (let i = 0; i < 3; i += 1) {
    try {
      const next = decodeURIComponent(current);
      if (next === current) break;
      current = next;
    } catch {
      break;
    }
  }
  return current;
}

/**
 * Returns true if the requested URL path attempts to access the local `data/` directory
 * directly, via Vite's `/@fs/` prefix, via URL-encoding, or via path traversal.
 */
export function isForbiddenDataPath(rawUrl: string, cwd = process.cwd()): boolean {
  const pathOnly = rawUrl.split(/[?#]/, 1)[0] || '/';
  const decoded = safeDecodeRepeated(pathOnly).replace(/\\/g, '/');
  const lowerDecoded = decoded.toLowerCase();

  // Direct Vite /@fs/.../data or /@fs/.../data/... access
  if (lowerDecoded.startsWith('/@fs/') && /(?:^|\/)data(?:\/|$)/.test(lowerDecoded)) {
    return true;
  }

  // Normalized POSIX path check
  const normalizedPosix = path.posix.normalize(decoded.startsWith('/') ? decoded : `/${decoded}`);
  const lowerPosix = normalizedPosix.toLowerCase();
  if (lowerPosix === '/data' || lowerPosix.startsWith('/data/')) {
    return true;
  }

  // Resolve against project root to catch traversal like /foo/../data/workspace.json
  const dataDir = path.resolve(cwd, 'data');
  const candidate = path.resolve(cwd, normalizedPosix.replace(/^\/+/, ''));
  if (candidate === dataDir || candidate.startsWith(dataDir + path.sep)) {
    return true;
  }

  // Also block raw encoded attempts if decoding threw on malformed escapes
  const lowerRaw = pathOnly.toLowerCase();
  if (lowerRaw.includes('/data/') || lowerRaw === '/data' || lowerRaw.includes('%64ata')) {
    return true;
  }

  return false;
}

function addHostWithLoopbackVariants(set: Set<string>, hostValue: string): void {
  const clean = hostValue.trim().toLowerCase();
  if (!clean) return;
  set.add(clean);

  // Treat localhost, 127.0.0.1, and [::1] on the same port as equivalent local origins
  const m = clean.match(/^(localhost|127\.0\.0\.1|\[::1\])(?::(\d+))?$/);
  if (m) {
    const portSuffix = m[2] ? `:${m[2]}` : '';
    set.add(`localhost${portSuffix}`);
    set.add(`127.0.0.1${portSuffix}`);
    set.add(`[::1]${portSuffix}`);
  }
}

/**
 * Validates that mutating requests (POST, PUT, PATCH, DELETE) do not originate from a foreign Origin.
 * Safe methods (GET, HEAD, OPTIONS) and requests without an Origin header are allowed.
 */
export function isAllowedMutationOrigin(params: {
  method: string;
  origin?: string;
  host?: string;
  forwardedHost?: string;
  appUrl?: string;
}): boolean {
  const method = (params.method || 'GET').toUpperCase();
  if (SAFE_HTTP_METHODS.has(method)) {
    return true;
  }

  const rawOrigin = typeof params.origin === 'string' ? params.origin.trim() : '';
  if (!rawOrigin) {
    return true;
  }
  if (rawOrigin.toLowerCase() === 'null') {
    return false;
  }

  let originUrl: URL;
  try {
    originUrl = new URL(rawOrigin);
  } catch {
    return false;
  }
  if (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') {
    return false;
  }

  const allowedHosts = new Set<string>();
  if (params.host) {
    addHostWithLoopbackVariants(allowedHosts, params.host);
  }
  if (params.forwardedHost) {
    const firstForwarded = params.forwardedHost.split(',')[0] ?? '';
    addHostWithLoopbackVariants(allowedHosts, firstForwarded);
  }
  if (params.appUrl) {
    try {
      const parsedApp = new URL(params.appUrl);
      addHostWithLoopbackVariants(allowedHosts, parsedApp.host);
    } catch {
      // Ignore malformed APP_URL
    }
  }

  return allowedHosts.has(originUrl.host.toLowerCase());
}

export function blockDataDirectoryMiddleware(req: Request, res: Response, next: NextFunction): void {
  if (isForbiddenDataPath(req.originalUrl || req.url)) {
    res.status(403).json({ error: 'Доступ к локальной папке data/ запрещён.' });
    return;
  }
  next();
}

export function rejectForeignOriginMiddleware(req: Request, res: Response, next: NextFunction): void {
  const origin = req.get('origin');
  const host = req.get('host');
  const forwardedHost = req.get('x-forwarded-host');

  const allowed = isAllowedMutationOrigin({
    method: req.method,
    origin,
    host,
    forwardedHost,
    appUrl: process.env.APP_URL,
  });

  if (!allowed) {
    res.status(403).json({
      error: 'Запрос отклонён: изменяющие запросы с чужого Origin запрещены.',
    });
    return;
  }

  next();
}
