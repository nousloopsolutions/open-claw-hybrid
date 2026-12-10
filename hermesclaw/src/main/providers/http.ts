export interface ProviderLimits {
  listTimeoutMs?: number;
  chatTimeoutMs?: number;
  maxResponseBytes?: number;
  maxErrorBytes?: number;
  maxRetries?: number;
  retryDelayMs?: number;
}

export const DEFAULT_LIST_TIMEOUT_MS = 15_000;
export const DEFAULT_CHAT_TIMEOUT_MS = 120_000;
export const DEFAULT_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
export const DEFAULT_MAX_ERROR_BYTES = 8 * 1024;
export const DEFAULT_MAX_RETRIES = 2;
export const DEFAULT_RETRY_DELAY_MS = 250;

const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);

function positiveOr(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

function nonNegativeIntOr(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
}

export function resolveLimits(limits?: ProviderLimits): Required<ProviderLimits> {
  return {
    listTimeoutMs: positiveOr(limits?.listTimeoutMs, DEFAULT_LIST_TIMEOUT_MS),
    chatTimeoutMs: positiveOr(limits?.chatTimeoutMs, DEFAULT_CHAT_TIMEOUT_MS),
    maxResponseBytes: positiveOr(limits?.maxResponseBytes, DEFAULT_MAX_RESPONSE_BYTES),
    maxErrorBytes: positiveOr(limits?.maxErrorBytes, DEFAULT_MAX_ERROR_BYTES),
    maxRetries: nonNegativeIntOr(limits?.maxRetries, DEFAULT_MAX_RETRIES),
    retryDelayMs: nonNegativeIntOr(limits?.retryDelayMs, DEFAULT_RETRY_DELAY_MS),
  };
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseJsonObject(raw: string, context: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    throw new Error(`${context} returned invalid JSON: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (!isPlainObject(parsed)) {
    throw new Error(`${context} returned non-object JSON payload`);
  }
  return parsed;
}

export function toAbortError(reason: unknown, fallbackMessage: string): Error {
  if (reason instanceof Error) return reason;
  if (reason !== undefined && reason !== null && String(reason)) {
    return new Error(String(reason));
  }
  return new Error(fallbackMessage);
}

export interface RequestScope {
  signal: AbortSignal;
  remainingMs: () => number;
  cleanup: () => void;
}

export function createRequestScope(timeoutMs: number, externalSignal?: AbortSignal): RequestScope {
  const controller = new AbortController();
  const deadline = Date.now() + timeoutMs;

  if (externalSignal?.aborted) {
    controller.abort(toAbortError(externalSignal.reason, 'Request aborted'));
    return {
      signal: controller.signal,
      remainingMs: () => 0,
      cleanup: () => {},
    };
  }

  const onExternalAbort = () => {
    controller.abort(toAbortError(externalSignal?.reason, 'Request aborted'));
  };

  if (externalSignal) {
    externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }

  const timer = setTimeout(() => {
    controller.abort(new Error(`Request timed out after ${timeoutMs}ms`));
  }, timeoutMs);

  return {
    signal: controller.signal,
    remainingMs: () => Math.max(0, deadline - Date.now()),
    cleanup: () => {
      clearTimeout(timer);
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    },
  };
}

export async function readBoundedText(res: Response, maxBytes: number, signal?: AbortSignal): Promise<string> {
  if (signal?.aborted) {
    await res.body?.cancel().catch(() => {});
    throw toAbortError(signal.reason, 'Request aborted');
  }

  const contentLengthHeader = res.headers?.get('content-length');
  if (contentLengthHeader) {
    const contentLength = Number(contentLengthHeader);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`Response body too large (${contentLength} bytes > limit ${maxBytes} bytes)`);
    }
  }

  if (!res.body) {
    let text: string;
    try {
      text = await res.text();
    } catch (e) {
      if (signal?.aborted) throw toAbortError(signal.reason, 'Request aborted');
      throw new Error(`Response stream error: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new Error(`Response body too large (> limit ${maxBytes} bytes)`);
    }
    return text;
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  const onAbort = () => {
    void reader.cancel(toAbortError(signal?.reason, 'Request aborted')).catch(() => {});
  };
  if (signal) {
    signal.addEventListener('abort', onAbort, { once: true });
  }

  try {
    while (true) {
      if (signal?.aborted) {
        throw toAbortError(signal.reason, 'Request aborted');
      }
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error(`Response body too large (> limit ${maxBytes} bytes)`);
        }
        chunks.push(value);
      }
    }
  } catch (e) {
    if (signal?.aborted) {
      throw toAbortError(signal.reason, 'Request aborted');
    }
    if (e instanceof Error && e.message.startsWith('Response body too large')) {
      throw e;
    }
    throw new Error(`Response stream error: ${e instanceof Error ? e.message : String(e)}`);
  } finally {
    if (signal) {
      signal.removeEventListener('abort', onAbort);
    }
    try {
      reader.releaseLock();
    } catch {}
  }

  return Buffer.concat(chunks, totalBytes).toString('utf8');
}

export async function readBoundedPrefix(res: Response, maxBytes: number, signal?: AbortSignal): Promise<string> {
  if (!res.body) {
    try {
      const text = await res.text();
      return text.slice(0, maxBytes);
    } catch {
      return '';
    }
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  const onAbort = () => {
    void reader.cancel().catch(() => {});
  };
  if (signal) {
    signal.addEventListener('abort', onAbort, { once: true });
  }

  try {
    while (totalBytes < maxBytes) {
      if (signal?.aborted) break;
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        const remaining = maxBytes - totalBytes;
        if (value.byteLength > remaining) {
          chunks.push(value.subarray(0, remaining));
          totalBytes += remaining;
          await reader.cancel().catch(() => {});
          break;
        }
        chunks.push(value);
        totalBytes += value.byteLength;
      }
    }
    if (totalBytes >= maxBytes) {
      await reader.cancel().catch(() => {});
    }
  } catch {
    // Preserve whatever prefix was already buffered
  } finally {
    if (signal) {
      signal.removeEventListener('abort', onAbort);
    }
    try {
      reader.releaseLock();
    } catch {}
  }

  return Buffer.concat(chunks, totalBytes).toString('utf8');
}

export async function formatErrorText(res: Response, maxErrorBytes: number, signal?: AbortSignal): Promise<string> {
  const body = await readBoundedPrefix(res, maxErrorBytes, signal);
  return `HTTP ${res.status} ${res.statusText}${body ? `: ${body.slice(0, 500)}` : ''}`;
}

export function isRetryableStatus(status: number): boolean {
  return RETRYABLE_STATUSES.has(status);
}

export function parseRetryAfterMs(res: Response): number | null {
  const raw = res.headers?.get('retry-after');
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    const secs = Number(trimmed);
    return Number.isFinite(secs) && secs >= 0 ? Math.ceil(secs * 1000) : null;
  }
  const timestamp = Date.parse(trimmed);
  if (Number.isFinite(timestamp)) {
    return Math.max(0, timestamp - Date.now());
  }
  return null;
}

export function sleepWithSignal(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(toAbortError(signal.reason, 'Request aborted'));
  }
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(toAbortError(signal.reason, 'Request aborted'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export async function fetchWithTransientRetry(
  url: string,
  initFactory: () => RequestInit,
  scope: RequestScope,
  limits: Required<ProviderLimits>
): Promise<Response> {
  let attempt = 0;
  while (true) {
    if (scope.signal.aborted) {
      throw toAbortError(scope.signal.reason, 'Request aborted');
    }

    let res: Response;
    try {
      res = await fetch(url, { ...initFactory(), signal: scope.signal });
    } catch (e) {
      if (scope.signal.aborted) {
        throw toAbortError(scope.signal.reason, 'Request aborted');
      }
      throw e;
    }

    if (res.ok || !isRetryableStatus(res.status) || attempt >= limits.maxRetries) {
      return res;
    }

    const retryAfterMs = parseRetryAfterMs(res);
    const backoffMs = Math.min(limits.retryDelayMs * (attempt + 1), 5000);
    const waitMs = retryAfterMs !== null ? retryAfterMs : backoffMs;
    const remaining = scope.remainingMs();

    if (waitMs >= remaining) {
      return res;
    }

    await res.body?.cancel().catch(() => {});
    attempt++;
    await sleepWithSignal(waitMs, scope.signal);
  }
}
