import type { AttemptSummary, InvestigationInput } from './ports.ts';

export const MAX_CLOUD_FRAMES = 4;
const MAX_CLOUD_ACTIONS = 2_000;
type Event = AttemptSummary['events'][number];

/** Prefer a failed interaction, then a distinctive visible observation. Break
 * ties toward the end of play, where a player is furthest from the opening. */
function mostInformative(events: Event[]): Event | undefined {
  const observed = events.map(event => (event.observedChange ?? '').trim().toLowerCase());
  const frequency = new Map<string, number>();
  for (const change of observed) frequency.set(change, (frequency.get(change) ?? 0) + 1);
  let choice: Event | undefined;
  let best = -1;
  for (const [index, event] of events.entries()) {
    const change = observed[index]!;
    const failure = event.result === 'failed' || /\b(?:error|failed|cannot|could not|did not|unresponsive|stuck|still (?:open|closed|visible|blocked))\b/.test(change);
    const generic = !change || /^(?:the captured image |the screen (?:has )?changed\b|no change\b|\.+$)/.test(change);
    const score = failure ? 2 : generic ? 0 : 1 / frequency.get(change)!;
    if (score >= best) { best = score; choice = event; }
  }
  return choice;
}

/** Keep framed events and one meaningful observation per attempt. Distribute
 * the remaining slots across sessions and sample their whole timelines. */
export function selectCloudEvidenceAttempts(input: InvestigationInput): AttemptSummary[] {
  const { attempts } = input;
  const totalEvents = attempts.reduce((sum, attempt) => sum + attempt.events.length, 0);
  if (totalEvents <= MAX_CLOUD_ACTIONS) return attempts;

  const framed = new Set(input.frames.slice(0, MAX_CLOUD_FRAMES).map(({ eventId }) => eventId));
  for (const stall of input.reportFacts?.suspectedStalls.slice(0, 5) ?? []) {
    for (const id of stall.eventIds.slice(0, 4)) framed.add(id);
  }
  for (const group of input.reportFacts?.stallTrials?.slice(0, 20) ?? []) {
    for (const trial of group.trials.slice(0, 3)) for (const id of trial.eventIds.slice(0, 2)) framed.add(id);
  }
  let available = MAX_CLOUD_ACTIONS;
  const rows = attempts.map(attempt => {
    const selected = new Set(attempt.events.filter(event => framed.delete(event.id)));
    available -= selected.size;
    return { attempt, selected, extra: 0 };
  });
  for (const { attempt, selected } of rows) {
    if (!available) break;
    const best = mostInformative(attempt.events);
    if (best && !selected.has(best)) {
      selected.add(best);
      available--;
    }
  }
  let active = rows.filter(row => row.attempt.events.length > row.selected.size);
  while (available > 0 && active.length) {
    for (const row of active) {
      row.extra++;
      if (--available === 0) break;
    }
    active = active.filter(row => row.extra + row.selected.size < row.attempt.events.length);
  }
  return rows.map(({ attempt, selected, extra }) => {
    const remaining = attempt.events.filter(event => !selected.has(event));
    for (let slot = 0; slot < extra; slot++) {
      selected.add(remaining[Math.floor((slot + 0.5) * remaining.length / extra)]!);
    }
    return { ...attempt, totalEvents: attempt.totalEvents ?? attempt.events.length,
      events: attempt.events.filter(event => selected.has(event)) };
  });
}
