import assert from 'node:assert/strict';
import test from 'node:test';
import { familiarMovement, remainingReactionMs, timedGameplayClick, timedGameplayKey } from '../../src/campaign/player-style.ts';
import { PROGRESSION_EXAMPLE } from '../../src/contracts/examples.ts';
import type { CapturedObservation, GameAction } from '../../src/contracts/index.ts';

test('style timing uses a demonstrated hold, honors a precise instruction and releases a shown chord together', () => {
  const key = { type: 'key', key: 'j', holdMs: 300 } as const;
  const demo = [{ ...key, holdMs: 420 }];
  const bindings = [{ key: 'j', text: 'Press J to jump.', observationId: 'observation_jump' }] as const;
  assert.equal((timedGameplayKey(key, 'practiced', 0, [...bindings], demo) as typeof key).holdMs, 420);
  assert.equal(timedGameplayKey(key, 'explorer', 0, [...bindings], demo, 'Hold for 300 ms.'), key);
  const chord = [{ ...bindings[0], text: 'Press J + K together to dash.' }];
  assert.deepEqual(timedGameplayKey(key, 'practiced', 0, chord, []), { ...key, withKey: 'k' });
  assert.equal(timedGameplayKey(key, 'novice', 0, [], []), key);
  const capturedAt = new Date(5000).toISOString();
  assert.equal(remainingReactionMs('novice', capturedAt, 5100), 240);
  assert.equal(remainingReactionMs('practiced', capturedAt, 5100), 20);
  assert.equal(remainingReactionMs('explorer', capturedAt, 6400), 0);
});

test('quick movement needs paired gameplay evidence and yields to strategic review on a scene change or after two quick choices', () => {
  const attempt = structuredClone(PROGRESSION_EXAMPLE);
  const original = attempt.events[0]!;
  attempt.observedBindings = [{ observationId: original.beforeObservationId, key: 'j', text: 'Press J to move.' }];
  const event = { ...original, action: { type: 'key', key: 'j' } as GameAction, playState: 'gameplay' as const };
  attempt.events = [event, { ...event, id: 'event_2' }];
  const frame: CapturedObservation = { observation: { ...attempt.observations[0]!, id: event.afterObservationId! },
    evidence: { id: 'evidence_latest', attemptId: attempt.id, kind: 'frame', mimeType: 'image/png' },
    image: { mimeType: 'image/png', base64: 'AAAA' } };
  assert.deepEqual(familiarMovement(attempt, frame, [0.02, 0.02])?.map(m => m.label), ['j']);
  assert.equal(familiarMovement(attempt, frame, [0.2, 0.02]), undefined);
  assert.equal(familiarMovement(attempt, frame, [0.02, 0]), undefined);
  assert.equal(familiarMovement(attempt, { ...frame, controlsChanged: true }, [0.02, 0.02]), undefined);
  assert.equal(familiarMovement(attempt, { ...frame, visibleText: ['Game over'] }, [0.02, 0.02]), undefined);
  for (const e of attempt.events) e.inference = { source: 'device', route: 'device-preferred', durationMs: 1, playMode: 'quick-move' };
  assert.equal(familiarMovement(attempt, frame, [0.02, 0.02]), undefined);
});

test('pointer holds use visible instructions or demonstrated timing on a freshly chosen gameplay target', () => {
  const shot: CapturedObservation = { observation: PROGRESSION_EXAMPLE.observations[0]!,
    evidence: { id: 'evidence_latest', attemptId: PROGRESSION_EXAMPLE.id, kind: 'frame', mimeType: 'image/png' },
    image: { mimeType: 'image/png', base64: 'AAAA' } };
  const action = { type: 'click', x: 0.22, y: 0.68 } as const;
  const demo = [{ ...action, x: 0.85, y: 0.1, holdMs: 370 }];
  assert.equal(timedGameplayClick(action, 'explorer', 0, shot, [], 700), action);
  assert.deepEqual(timedGameplayClick(action, 'practiced', 0, shot, demo, 700), { ...action, holdMs: 370 });
  const scene = { ...shot, visibleText: ['Hold the left mouse button for 0.5 seconds to charge.'] };
  assert.deepEqual(timedGameplayClick(action, 'novice', 0, scene, []), { ...action, holdMs: 500 });
  assert.equal(timedGameplayClick({ ...action, button: 'right' }, 'explorer', 0, scene, []).holdMs, undefined);
  assert.equal(timedGameplayClick(action, 'explorer', 0, { ...scene, visibleControls: [{ ...action, label: 'Back' }] }, demo), action);
});
