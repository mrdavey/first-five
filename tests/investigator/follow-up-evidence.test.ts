import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getFollowUpRequests } from '../../src/contracts/index.ts';
import { SECOND_FOLLOW_UP_EXAMPLE } from '../../src/contracts/examples.ts';
import { buildInvestigationInput, buildSynthesisInput } from '../../src/investigator/summaries.ts';

test('selection and synthesis retain the prior rounds after the last investigation was declined', async () => {
  const run = structuredClone(SECOND_FOLLOW_UP_EXAMPLE);
  const requests = getFollowUpRequests(run);
  const latest = requests.at(-1)!;
  const priorAttempt = run.attempts.at(-1)!;
  run.attempts.push({
    ...priorAttempt, id: latest.attemptId, scenarioId: latest.scenario.id,
    events: [], observations: [], evidence: [],
  });
  run.followUpHistory = requests;
  run.followUp = { status: 'skipped', reason: 'No further question.' };
  const selection = await buildInvestigationInput({ run });
  const synthesis = await buildSynthesisInput({ run });
  for (const input of [selection, synthesis.input]) {
    assert.deepEqual(input.attempts.filter(attempt => attempt.kind === 'follow-up').map(attempt => attempt.attemptId),
      requests.map(request => request.attemptId));
    assert.equal(input.coverage.followUpAttempts, 2);
    assert.equal(input.attempts.at(-1)?.basisAttemptId, latest.basisAttemptId);
  }
  assert.equal(synthesis.eligibleEvents.get('event_help_repeat_close')?.attemptId, priorAttempt.id);
});

test('large campaigns expose only the sampled actions as possible evidence for another round', async () => {
  const run = structuredClone(SECOND_FOLLOW_UP_EXAMPLE);
  const template = run.attempts.find(a => a.id === 'attempt_help')!;
  const scenario = run.scenarios.find(s => s.id === template.scenarioId)!;
  for (let i = 0; i < 25; i++) {
    const scenarioId = `scenario_extra_${i}` as const;
    run.scenarios.push({ ...scenario, id: scenarioId });
    run.attempts.push({ ...template, id: `attempt_extra_${i}`, scenarioId,
      events: Array.from({ length: 100 }, (_, j) => ({ ...template.events[0]!, id: `event_extra_${i}_${j}` })) });
  }
  const { attempts } = await buildInvestigationInput({ run });
  assert.equal(attempts.reduce((count, attempt) => count + attempt.events.length, 0), 2_000);
  assert.equal(attempts.at(-1)?.totalEvents, 100);
  assert.ok(attempts.at(-1)!.events.length < 100);
});
