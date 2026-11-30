import type { EvidenceId, RunRecord } from '../contracts/index.ts';

type ResultRow = { round: number; outcome: 'Win' | 'Loss' | 'Unknown'; score?: number; frameId?: EvidenceId };

/** A newly awarded personal record can independently confirm the terminal display, even when capture ended before a repeated frame. */
function awardedScore(summary: string) {
  const marker = summary.match(/\bnew (?:personal )?(?:high|best|record) score\s*[:=·–]?\s*([−-]?\d[\d,]*(?:\.\d+)?)(?![\d:])/i)?.[1]
    ?? summary.match(/\bnew (?:personal )?(?:best|record)(?: (?:attempt|record))?\s*[:=·–]?\s*([−-]?\d[\d,]*(?:\.\d+)?)\s*(?:points?|pts?)\b/i)?.[1];
  return marker === undefined ? undefined : Number(marker.replaceAll(',', '').replace('−', '-'));
}

/** Completed scored rounds only. An attempt can end at a budget even when its final screen shows a game result. */
export function scoredRoundResults(run: RunRecord) {
  const numbers = new Map(run.scenarios.filter(s => s.kind === 'scored').map((s, i) => [s.id, i + 1]));
  const rows: ResultRow[] = [];
  const finished = new Map(run.attempts.filter(attempt => attempt.outcome).map(attempt => [attempt.id, attempt]));
  for (const attempt of finished.values()) {
    const round = numbers.get(attempt.scenarioId);
    if (!round) continue;
    const owned = new Set(attempt.evidence.filter(e => e.kind === 'frame' && e.attemptId === attempt.id).map(e => e.id));
    const last = attempt.observations.at(-1);
    const previous = attempt.observations.at(-2);
    const saved = attempt.checkpoint;
    const checkpoint = saved && attempt.observations.find(o => o.id === saved.observationId && o.result && owned.has(o.frameId));
    const frame = checkpoint || (last?.result && owned.has(last.frameId) ? last : undefined);
    const result = frame?.result;
    const won = result?.kind === 'completed' && /\b(?:victory|you (?:win|(?:have )?won)|(?:game|match|round) won|winner|you (?:are |were )(?:the |a )?champion|mission accomplished)\b/i.test(result.summary);
    const outcome = result?.kind === 'loss' ? 'Loss' : won ? 'Win' : 'Unknown';
    // Modern checkpoints explicitly omit the score when a counter never settles.
    // Older runs can establish a final number from two matching, owned result frames.
    const matchingFrames = frame === last && previous?.result && owned.has(previous.frameId) &&
      previous.result.kind === result?.kind && previous.result.score === result.score;
    const confirmedScore = checkpoint ? saved?.score !== undefined && saved.score === result?.score : matchingFrames;
    const score = result && (confirmedScore || awardedScore(result.summary) === result.score) ? result.score : undefined;
    rows.push({ round, outcome, ...(frame ? { frameId: frame.frameId } : {}), ...(Number.isFinite(score) ? { score } : {}) });
  }
  rows.sort((a, b) => a.round - b.round);
  const scores = rows.flatMap(row => row.score === undefined ? [] : [row.score]).sort((a, b) => a - b);
  const high = scores.at(-1);
  const mid = Math.floor(scores.length / 2);
  const median = scores.length ? scores[mid]! / 2 + scores[Math.floor((scores.length - 1) / 2)]! / 2 : undefined;
  const wins = rows.filter(row => row.outcome === 'Win').length, losses = rows.filter(row => row.outcome === 'Loss').length;
  return { rows, wins, losses, unknown: rows.length - wins - losses, scores, high, median };
}

/** Show exact frequencies for small sets. Larger sets use six equal-width intervals labeled with the actual score range in each. */
export function scoreDistribution(scores: readonly number[]) {
  const counts = new Map<number, number>();
  for (const value of scores) counts.set(value, (counts.get(value) ?? 0) + 1);
  const values = [...counts.keys()].sort((a, b) => a - b);
  if (values.length <= 6) return values.map(value => ({ label: value.toLocaleString(), count: counts.get(value)! }));
  const low = values[0]!, high = values.at(-1)!;
  // Group actual score values, so labels stay precise for fractional scores and huge ranges too.
  const bands = Array.from({ length: 6 }, () => ({ low: Infinity, high: -Infinity, count: 0 }));
  for (const value of values) {
    const band = bands[Math.min(5, Math.floor(6 * ((value / 2 - low / 2) / (high / 2 - low / 2))))]!;
    band.low = Math.min(band.low, value);
    band.high = Math.max(band.high, value);
    band.count += counts.get(value)!;
  }
  return bands.filter(b => b.count).map(b => ({
    label: b.low === b.high ? b.low.toLocaleString() : b.low.toLocaleString() + ' to ' + b.high.toLocaleString(), count: b.count,
  }));
}
