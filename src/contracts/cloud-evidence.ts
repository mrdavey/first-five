import type { AttemptSummary, InvestigationInput } from './ports.ts';

export const MAX_CLOUD_FRAMES = 4;
const MAX_CLOUD_ACTIONS = 2_000;

/**
 * Keep every attempt summary. When a campaign exceeds the action budget,
 * reserve the actions shown in shared frames, then take one action per attempt
 * per round. Admission always selects a whole saved event in its original row.
 * The investigator can use the same selection when validating model citations.
 */
export function selectCloudEvidenceAttempts(input: InvestigationInput): AttemptSummary[] {
  const { attempts } = input;
  const totalEvents = attempts.reduce((sum, attempt) => sum + attempt.events.length, 0);
  if (totalEvents <= MAX_CLOUD_ACTIONS) return attempts;

  const framed = new Set(input.frames.slice(0, MAX_CLOUD_FRAMES).map(({ eventId }) => eventId));
  const selected = new Set<AttemptSummary['events'][number]>();
  for (const { events } of attempts) {
    for (const event of events) {
      if (framed.has(event.id)) selected.add(event);
    }
  }

  let remaining = attempts.filter(({ events }) => events.length > 0);
  for (let depth = 0; remaining.length && selected.size < MAX_CLOUD_ACTIONS; depth++) {
    for (const attempt of remaining) {
      selected.add(attempt.events[depth]!);
      if (selected.size >= MAX_CLOUD_ACTIONS) break;
    }
    remaining = remaining.filter(({ events }) => events.length > depth + 1);
  }
  return attempts.map((attempt) => ({
    ...attempt,
    events: attempt.events.filter((event) => selected.has(event)),
  }));
}
