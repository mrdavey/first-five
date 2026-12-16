import { INPUT_LIMITS } from '../contracts/index.ts';
import type { GameAction, InferenceRequest } from '../contracts/index.ts';

type Key = Extract<GameAction, { type: 'key' }>;
type PlayInput = Extract<InferenceRequest, { purpose: 'play' }>['input'];

/** Match only a duration attached directly to one or two already recognized keys.
 * A nearby round timer or a different key's duration cannot supply the timing. */
export function taughtHolds(lines: readonly string[], known: readonly string[]) {
  const keys = new Map(known.map(key => [key.toLowerCase(), key]));
  const holds = new Map<string, Key>();
  for (const line of lines) {
    const pattern = /(?:^|[.!?;:·|\n])\s*(?:hold|press(?: and hold)?)\s+(\w+)(?:(?:\s*\+\s*|\s+and\s+)(\w+)(?:\s+together)?)?\s+(?:for\s+)?(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|seconds?)\b/gi;
    for (const [, first, second, amount, unit] of line.matchAll(pattern)) {
      const key = keys.get(first!.toLowerCase());
      const withKey = second && keys.get(second.toLowerCase());
      const holdMs = Math.round(Number(amount) * (/^m/i.test(unit!) ? 1 : 1000));
      if (!key || (second && (!withKey || withKey === key)) || holdMs < 70 || holdMs > INPUT_LIMITS.holdMs) continue;
      const label = 'Hold ' + key + (withKey ? ' + ' + withKey : '') + ' for ' + holdMs + ' ms';
      holds.set(label, { type: 'key', key, ...(withKey ? { withKey } : {}), holdMs });
      if (holds.size === 6) return holds;
    }
  }
  return holds;
}

export function adaptiveHolds(input: PlayInput) {
  if (!input.progression) return new Map<string, Key>();
  return taughtHolds([input.instructions ?? '', ...(input.visibleText ?? []), ...(input.knowledge?.controls ?? [])],
    input.progression.controls);
}
