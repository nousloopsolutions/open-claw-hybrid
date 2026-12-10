export interface ProviderLimits {
  listTimeoutMs?: number;
  chatTimeoutMs?: number;
  maxResponseBytes?: number;
  maxErrorBytes?: number;
}

export const DEFAULT_LIST_TIMEOUT_MS = 15_000;
export const DEFAULT_CHAT_TIMEOUT_MS = 120_000;
export const DEFAULT_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
export const DEFAULT_MAX_ERROR_BYTES = 8 * 1024;

function positiveOr(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

export function resolveLimits(limits?: ProviderLimits): Required<ProviderLimits> {
  return {
    listTimeoutMs: positiveOr(limits?.listTimeoutMs, DEFAULT_LIST_TIMEOUT_MS),
    chatTimeoutMs: positiveOr(limits?.chatTimeoutMs, DEFAULT_CHAT_TIMEOUT_MS),
    maxResponseBytes: positiveOr(limits?.maxResponseBytes, DEFAULT_MAX_RESPONSE_BYTES),
    maxErrorBytes: positiveOr(limits?.maxErrorBytes, DEFAULT_MAX_ERROR_BYTES),
  };
}

export interface RequestScope {
  signal: AbortSignal;
  cleanup: () => void;
}

export function createRequestScope(timeoutMs: number, externalSignal?: AbortSignal): RequestScope {
  const controller = new AbortController();

  const onExternalAbort = () => {
    controller.abort(externalSignal?.reason ?? new Error('Aborted'));
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      onExternalAbort();
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  const timer = setTimeout(() => {
    controller.abort(new Error(`Request timed out after ${timeoutMs}ms`));
  }, timeoutMs);

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    },
  };
}

export async function readBoundedText(res: Response, maxBytes: number): Promise<string> {
  const contentLengthHeader = res.headers?.get('content-length');
  if (contentLengthHeader) {
    const contentLength = Number(contentLengthHeader);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`Response body too large (${contentLength} bytes > limit ${maxBytes} bytes)`);
    }
  }

  if (!res.body) {
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new Error(`Response body too large (> limit ${maxBytes} bytes)`);
    }
    return text;
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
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
  } finally {
    try {
      reader.releaseLock();
    } catch {}
  }

  return Buffer.concat(chunks, totalBytes).toString('utf8');
}

export async function readBoundedPrefix(res: Response, maxBytes: number): Promise<string> {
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

  try {
    while (totalBytes < maxBytes) {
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
    // Return whatever error prefix was captured before stream error/abort
  } finally {
    try {
      reader.releaseLock();
    } catch {}
  }

  return Buffer.concat(chunks, totalBytes).toString('utf8');
}

export async function formatErrorText(res: Response, maxErrorBytes: number): Promise<string> {
  const body = await readBoundedPrefix(res, maxErrorBytes);
  return `HTTP ${res.status} ${res.statusText}${body ? `: ${body.slice(0, 500)}` : ''}`;
}
