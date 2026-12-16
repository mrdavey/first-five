import { gameActionSchema } from '../contracts/index.ts';
import { advertisedArrows, groundedKeys } from '../game-controls.ts';
import type { ActionEvent, DiscoveryKnowledge, GameAction, LearnedMove, MoveCandidate, MoveDefinition } from '../contracts/index.ts';

const arrowKeys = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'];
const namedKeys = [...arrowKeys, 'Enter', 'Escape', 'Tab', 'Backspace', 'Delete', 'Shift', 'Home', 'End', 'PageUp', 'PageDown', 'Space'];
const namedKeyLookup = new Map(namedKeys.map(key => [key.toLowerCase(), key]));

/** Bind model choices to inputs the player saw or learned during discovery. */
export function moveCandidates(
  knowledge: Pick<DiscoveryKnowledge, 'controls' | 'keys' | 'effects'>,
  observed: Array<Pick<ActionEvent, 'action' | 'expectedChange'>>,
): MoveCandidate[] {
  const { controls } = knowledge;
  const keys = knowledge.keys && groundedKeys(knowledge);
  const candidates = new Map<string, MoveCandidate>();
  function add(action: GameAction, hint?: string) {
    const identity = JSON.stringify(action);
    if (candidates.has(identity)) return;
    const id = action.type === 'key' ? action.key + (action.withKey ? '+' + action.withKey : '') + (action.holdMs ? ' hold ' + action.holdMs : '') :
      action.type + ' ' + (candidates.size + 1);
    candidates.set(identity, { id, action, hint });
  }
  for (const { action, expectedChange } of observed) {
    if (action.type === 'key' && keys && (!keys.includes(action.key) || (action.withKey && !keys.includes(action.withKey)))) continue;
    add(action, expectedChange);
  }
  if (keys !== undefined) {
    for (const key of keys) {
      const parsed = gameActionSchema.safeParse({ type: 'key', key });
      if (parsed.success) add(parsed.data);
    }
    return [...candidates.values()];
  }
  // Discovery replies from earlier versions express keyboard bindings in prose.
  for (const control of controls) {
    for (const token of control.match(/[A-Za-z0-9]+/g) ?? []) {
      const canonical = namedKeyLookup.get(token.toLowerCase());
      if (canonical) add({ type: 'key', key: canonical });
    }
    if (/\barrow keys\b/i.test(control)) {
      for (const key of advertisedArrows(control)) add({ type: 'key', key });
    }
    if (/\bwasd\b/i.test(control)) for (const key of 'wasd') add({ type: 'key', key });
    for (const match of control.matchAll(/\b([A-Z0-9])\b|\b(?:press|hold|key)\s+['"`]?([a-z0-9])\b/gi)) {
      const key = match[2] ?? match[1];
      // Lowercase articles and pronouns in ordinary prose are not key bindings.
      if (!key || (!match[2] && key !== key.toUpperCase())) continue;
      add({ type: 'key', key: key.toLowerCase() });
    }
  }
  return [...candidates.values()];
}

/** Give the player access to bindings named by the user as well as those seen on screen. */
export function includeInstructedKeys(knowledge: DiscoveryKnowledge | undefined, instructions?: string) {
  if (!knowledge || !instructions) return knowledge;
  const inputs = [...moveCandidates(knowledge, []), ...moveCandidates({ controls: [instructions] }, [])];
  return { ...knowledge, keys: [...new Set(inputs.flatMap(({ action }) => action.type === 'key' ? [action.key] : []))] };
}

export function resolveMoveDefinitions(definitions: MoveDefinition[], candidates: MoveCandidate[]): LearnedMove[] {
  const moves: LearnedMove[] = [];
  const used = new Set<string>();
  for (const item of definitions) {
    const candidate = candidates.find(({ id }) => id === item.input);
    if (!candidate || used.has(candidate.id)) continue;
    used.add(candidate.id);
    moves.push({ label: item.label, action: candidate.action, expectedChange: item.expectedChange });
  }
  return moves;
}
