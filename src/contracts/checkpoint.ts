import type { RunRecord } from './records.ts';

/** Remember only the last acknowledged revision. Compare serialized records so
 * in-place changes and reviews attached after a play are never lost. */
export function checkpointEncoder() {
  let previous: { id: string; revision: number; attempts: Map<string, string> } | undefined;
  return (run: RunRecord, revision: number | null) => {
    const { id, revision: next } = run;
    const prior = previous?.id === id && previous.revision === revision ? previous.attempts : undefined;
    const attempts = new Map<string, string>();
    const rows = run.attempts.map(attempt => {
      if (!attempt.outcome) return attempt;
      const json = JSON.stringify(attempt);
      attempts.set(attempt.id, json);
      return prior?.get(attempt.id) === json ? attempt.id : attempt;
    });
    return {
      payload: JSON.stringify({ ...run, attempts: rows }),
      acknowledge() { previous = { id, revision: next, attempts }; },
    };
  };
}
