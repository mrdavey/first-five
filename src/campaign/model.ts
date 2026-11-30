import type { InferenceReply, InferenceRequest } from '../contracts/index.ts';
import { requiresDeviceOnly } from '../contracts/index.ts';

/** Stop waiting even when an adapter cannot cancel its underlying operation. */
export async function untilAborted<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let onAbort: () => void = () => {};
  const cancelled = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    const pending = new Promise<T>((resolve) => {
      resolve(work());
    });
    const result = await Promise.race([cancelled, pending]);
    signal.throwIfAborted();
    return result;
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

export function checkInferenceTrace(request: InferenceRequest, reply: InferenceReply): void {
  const { route, source, durationMs } = reply.trace;
  if (route !== request.route || (source !== 'device' && source !== 'cloud') ||
      !Number.isFinite(durationMs) || durationMs < 0) {
    throw new Error('Inference returned invalid provenance.');
  }
  if (requiresDeviceOnly(request) && source !== 'device') {
    throw new Error('A private game frame requires on-device inference.');
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function isModelDecodeError(error: unknown): boolean {
  return error instanceof Error && /^Model returned invalid JSON:/i.test(error.message);
}
