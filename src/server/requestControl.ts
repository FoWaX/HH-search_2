export const DEFAULT_AI_REQUEST_TIMEOUT_MS = 90_000;
export const DEFAULT_PROBE_TIMEOUT_MS = 30_000;

export class RequestTimeoutError extends Error {
  readonly timeoutMs: number;
  readonly providerLabel: string;
  readonly isTimeout = true;

  constructor(timeoutMs: number, providerLabel = 'ИИ') {
    const sec = Math.max(1, Math.round(timeoutMs / 1000));
    super(`REQUEST_TIMEOUT: Превышено время ожидания ответа от ${providerLabel} API (${sec} сек).`);
    this.name = 'RequestTimeoutError';
    this.timeoutMs = timeoutMs;
    this.providerLabel = providerLabel;
  }
}

export function createAbortError(message = 'Aborted'): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

export function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  return (err as { name?: string }).name === 'AbortError';
}

export function isRequestTimeoutError(err: unknown): err is RequestTimeoutError {
  if (err instanceof RequestTimeoutError) return true;
  if (!err || typeof err !== 'object') return false;
  const candidate = err as { isTimeout?: boolean; name?: string };
  return candidate.isTimeout === true || candidate.name === 'RequestTimeoutError';
}

/**
 * Runs an async task with both caller AbortSignal cancellation and a hard timeout.
 * Guarantees prompt rejection via Promise.race even if the underlying SDK/fetch promise hangs
 * and ignores AbortSignal.
 */
export async function runWithAbortAndTimeout<T>(params: {
  task: (signal: AbortSignal) => Promise<T>;
  signal?: AbortSignal;
  timeoutMs: number;
  providerLabel?: string;
}): Promise<T> {
  const { task, signal, timeoutMs, providerLabel = 'ИИ' } = params;

  if (signal?.aborted) {
    throw createAbortError();
  }

  const combinedController = new AbortController();
  let timedOut = false;

  const onCallerAbort = () => {
    combinedController.abort(signal?.reason);
  };

  if (signal) {
    signal.addEventListener('abort', onCallerAbort, { once: true });
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  let rejectRace!: (reason: unknown) => void;
  const interruptPromise = new Promise<never>((_, reject) => {
    rejectRace = reject;
  });

  const onCombinedAbort = () => {
    if (timedOut) {
      rejectRace(new RequestTimeoutError(timeoutMs, providerLabel));
    } else {
      rejectRace(createAbortError());
    }
  };
  combinedController.signal.addEventListener('abort', onCombinedAbort, { once: true });

  if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      combinedController.abort(new RequestTimeoutError(timeoutMs, providerLabel));
    }, timeoutMs);
  }

  try {
    const taskPromise = Promise.resolve().then(() => task(combinedController.signal));
    // Prevent UnhandledPromiseRejection if the underlying promise rejects after we already exited
    taskPromise.catch(() => {});
    return await Promise.race([taskPromise, interruptPromise]);
  } finally {
    if (timer) clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onCallerAbort);
    combinedController.signal.removeEventListener('abort', onCombinedAbort);
  }
}
