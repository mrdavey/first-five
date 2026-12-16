import type { EvidenceId, PlayerStyle, PreviousResults, RunRecord, ScoredOutcomes } from '../contracts/index.ts';

const scoreNumbers = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 21 });
export const formatScore = scoreNumbers.format;

type ResultRow = { round: number; testerStop: boolean; style?: PlayerStyle; version?: string; outcome: 'Win' | 'Loss' | 'Unknown'; score?: number; frameId?: EvidenceId };

/** A newly awarded personal record can independently confirm the terminal display, even when capture ended before a repeated frame. */
function awardedScore(summary: string) {
  const marker = summary.match(/\bnew (?:personal )?(?:high|best|record) score\s*[:=·–]?\s*([−-]?\d[\d,]*(?:\.\d+)?)(?![\d:])/i)?.[1]
    ?? summary.match(/\bnew (?:personal )?(?:best|record)(?: (?:attempt|record))?\s*[:=·–]?\s*([−-]?\d[\d,]*(?:\.\d+)?)\s*(?:points?|pts?)\b/i)?.[1];
  return marker === undefined ? undefined : Number(marker.replaceAll(',', '').replace('−', '-'));
}

/** Earlier captures could read an adjacent points adjustment as the total. */
export function hasAmbiguousPoints(summary: string) {
  return /\d\s+[+−-]?[\d,]+(?:\.\d+)?\s+points\b/i.test(summary) &&
    !/\b(?:final|your|total) score\s*[:=·]?\s*[−-]?\d/i.test(summary);
}

/** Completed scored rounds only. An attempt can end at a budget even when its final screen shows a game result. */
export function scoredRoundResults(run: RunRecord) {
  const numbers = new Map(run.scenarios.filter(s => s.kind === 'scored').map((s, i) => [s.id, i + 1]));
  const rows: ResultRow[] = [];
  const finished = new Map<string, RunRecord['attempts'][number]>();
  for (const attempt of run.attempts) {
    if (!attempt.outcome || !numbers.has(attempt.scenarioId)) continue;
    const prior = finished.get(attempt.scenarioId);
    if (!prior || (!run.input.portable && prior.outcome!.endedAt <= attempt.outcome.endedAt)) finished.set(attempt.scenarioId, attempt);
  }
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
    // The summary starts with the observed banner. Later result-panel text can name an opponent as the winner.
    const won = result?.kind === 'completed' && (result.roundWon ||
      /^(?:victory|you (?:win|(?:have )?won)|(?:game|match|round) won|you (?:are |were )(?:the |a )?champion|mission accomplished)\b|^winner(?:[!.…](?:\s|$)|$)|(?:^|[.!?]\s+)winner\s*[:–—-]\s*you\b/i.test(result.summary.trim()));
    const outcome = result?.kind === 'loss' ? 'Loss' : won ? 'Win' : 'Unknown';
    // Modern checkpoints explicitly omit the score when a counter never settles.
    // Older runs can establish a final number from two matching, owned result frames.
    const matchingFrames = frame === last && previous?.result && owned.has(previous.frameId) &&
      previous.result.kind === result?.kind && previous.result.score === result.score;
    const confirmedScore = checkpoint ? saved?.score !== undefined && saved.score === result?.score : matchingFrames;
    const score = result && !hasAmbiguousPoints(result.summary) &&
      (confirmedScore || awardedScore(result.summary) === result.score) ? result.score : undefined;
    const testerStop = ['model-error', 'browser-error', 'startup-limit', 'cancelled'].includes(attempt.outcome!.stopReason);
    rows.push({ round, testerStop, style: attempt.playerStyle, version: attempt.observations[0]?.gameVersion, outcome, ...(frame ? { frameId: frame.frameId } : {}), ...(Number.isFinite(score) ? { score } : {}) });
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
  if (values.length <= 6) return values.map(value => ({ label: formatScore(value), count: counts.get(value)! }));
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
    label: b.low === b.high ? formatScore(b.low) : formatScore(b.low) + ' to ' + formatScore(b.high), count: b.count,
  }));
}

export function scoredOutcomes(results: ReturnType<typeof scoredRoundResults>): ScoredOutcomes {
  const { rows, wins, losses, unknown, high, median, scores } = results;
  const versions = new Set(rows.map(row => row.version));
  const gameVersion = versions.size === 1 ? rows[0]?.version : undefined;
  return { rounds: rows.length, wins, losses, unknown, high, median, verifiedScores: scores.length,
    distribution: scoreDistribution(scores), testerStops: rows.filter(row => row.testerStop).length, gameVersion };
}

export function outcomesByStyle(rows: ResultRow[]) {
  const styles = new Map<PlayerStyle, { style: PlayerStyle; rounds: number; wins: number; losses: number; unknown: number; testerStops: number }>();
  for (const row of rows) {
    if (!row.style) continue;
    const group = styles.get(row.style) ?? { style: row.style, rounds: 0, wins: 0, losses: 0, unknown: 0, testerStops: 0 };
    group.rounds++;
    if (row.outcome === 'Win') group.wins++;
    else if (row.outcome === 'Loss') group.losses++;
    else group.unknown++;
    if (row.testerStop) group.testerStops++;
    styles.set(row.style, group);
  }
  return [...styles.values()];
}

function demonstratedSetup(demo: RunRecord['demonstration']) {
  if (!demo) return '';
  const { controls, keys, objectives, triedPaths, limitations, clarifications } = demo.knowledge;
  const actions = demo.actions.map(action => Object.entries(action).sort(([a], [b]) => a.localeCompare(b)));
  return JSON.stringify([demo.rounds, actions, controls, keys ?? [], objectives, triedPaths, limitations, clarifications ?? []]);
}

/** Compare only completed, earlier plays of the same URL with comparable instructions and attempt budgets. */
export function priorRunResults(run: RunRecord, candidate: RunRecord): PreviousResults | null {
  if (candidate.id === run.id || candidate.phase !== 'completed' || !candidate.report || candidate.endedEarly ||
      !(candidate.report.completedAt < run.createdAt) || candidate.input.gameUrl !== run.input.gameUrl ||
      (candidate.input.mode ?? 'scenarios') !== (run.input.mode ?? 'scenarios') ||
      (candidate.input.instructions ?? '').trim() !== (run.input.instructions ?? '').trim() ||
      demonstratedSetup(candidate.demonstration) !== demonstratedSetup(run.demonstration) ||
      candidate.limits.maxAttemptMs !== run.limits.maxAttemptMs || candidate.limits.maxDecisionsPerAttempt !== run.limits.maxDecisionsPerAttempt ||
      candidate.input.decisionIntervalMs !== run.input.decisionIntervalMs ||
      candidate.limits.concurrency !== run.limits.concurrency || candidate.input.allowCloudFrames !== run.input.allowCloudFrames) return null;
  const results = scoredOutcomes(scoredRoundResults(candidate));
  return results.rounds ? { ...results, runId: candidate.id, completedAt: candidate.report.completedAt } : null;
}
