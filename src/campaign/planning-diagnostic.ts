import { AIErrorCode } from 'firebase/ai';
import { isContextLimit } from '../inference/compact-play.ts';
import { isModelDecodeError } from './model.ts';

const providerCodes = new Set<string>(Object.values(AIErrorCode));
const browserErrors = new Set(['AbortError', 'InvalidStateError', 'NotAllowedError', 'NotSupportedError',
  'NetworkError', 'NotReadableError', 'OperationError', 'QuotaExceededError', 'TimeoutError']);

/** Provider errors and invalid JSON can contain URLs, credentials or game text. Record only known causes. */
export function planningFailureReason(error: unknown): string {
  if (!(error instanceof Error)) return 'Inference failed without a recognized error code.';
  if (isModelDecodeError(error)) return 'Model reply was not valid JSON.';
  if (error.message === 'Invalid goal selection count.' || /^Expected \d+ scored scenarios\.$/.test(error.message)) {
    return 'Model returned the wrong number of goals.';
  }
  if (error.message === 'Unknown goal selection.') return 'Model selected a goal outside the offered choices.';
  if (error.message === 'Scored scenario descriptions must be distinct.') return 'Model selected duplicate goals.';
  if (error.name === 'ZodError') return 'Model reply did not match the scenario schema.';
  if (isContextLimit(error)) return 'Model input exceeded the context limit.';
  if ('code' in error && typeof error.code === 'string' && providerCodes.has(error.code)) {
    const data = 'customErrorData' in error && error.customErrorData;
    const status = data && typeof data === 'object' && 'status' in data ? data.status : undefined;
    const http = typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599 ? ` (HTTP ${status})` : '';
    return `Firebase AI error: ${error.code}${http}.`;
  }
  if (browserErrors.has(error.name)) return `Model request failed with ${error.name}.`;
  return 'Inference failed without a recognized error code.';
}
