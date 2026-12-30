import type { DiscoveryKnowledge, GameAction, VisibleControl } from './contracts/index.ts';

/** A conventional entry caption is a useful candidate when discovery has no more specific directions. */
export const START_CAPTION = /^(?:start(?: game| run| playing)?|play(?: game| now)?|begin(?: game)?|skip (?:intro|tutorial))$/i;
export function findStartControl(controls: VisibleControl[]) {
  return controls.find(({ label }) => START_CAPTION.test(label));
}

export const GUIDE_CAPTION = /^(?:how to play|learn to play|instructions|tutorial|help)$/i;
export const TRAINING_CAPTION = /^(?:first time\s*\??|controls|practice(?: mode)?|training(?: mode)?)$/i;

/** Canvas OCR has no interaction semantics. Offer clear navigation verbs as shortcuts;
 * the visual player can still choose any target it sees on the screen. */
export function isCanvasMenuCaption(label: string): boolean {
  const caption = label.trim();
  return GUIDE_CAPTION.test(caption) || TRAINING_CAPTION.test(caption) ||
    /^(?:start(?: game| run| playing)?|play(?: game| now| again)?|begin(?: game)?|continue(?: tutorial)?|resume(?: game)?|skip(?: intro| tutorial)?|settings|options|try again|retry|restart(?: game| level)?|next(?: level| page| step)?|main menu|keep playing|back|close|quit|exit(?: tutorial)?)$/i.test(caption);
}

/** A clock can itself be a pause button. Its changing readout is still HUD text. */
export function isClockCaption(label: string): boolean {
  return /^(?:(?:time(?: left| remaining| elapsed)?|timer)\s*[:–-]?\s*)?\d{1,3}(?::[0-5]\d){1,2}(?:[.,]\d{1,3})?$/i.test(label.trim());
}

const named = ['Enter', 'Space', 'Escape', 'Tab', 'Shift', 'Backspace', 'Delete', 'Home', 'End', 'PageUp', 'PageDown',
  'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'];
const arrows: Record<string, string> = { '←': 'ArrowLeft', '→': 'ArrowRight', '↑': 'ArrowUp', '↓': 'ArrowDown' };
const keyToken = '(?:' + named.join('|') + '|[A-Z←→↑↓])';
const group = keyToken + '(?:\\s*[/+]\\s*' + keyToken + ')*';
const legendEntry = new RegExp('^(' + group + '(?:\\s+or\\s+' + group + ')?)\\s+(?=\\p{L}{2})', 'u');

/** A steering hint doesn't advertise vertical movement. Explicit bindings still count. */
export function advertisedArrows(line: string) {
  const steering = /\b(?:steer(?:ing)?|turn|left\s*(?:[&/]|and|or)\s*right|sideways)\b/i.test(line);
  return steering && !/\b(?:up\s*(?:[&/]|and|or)\s*down|all four|any direction)\b/i.test(line)
    ? ['ArrowLeft', 'ArrowRight'] : Object.values(arrows);
}

/** Keep measured passive motion out of all choices, even if OCR repeats the original hint. */
export function groundedKeys({ controls, keys, effects }: Pick<DiscoveryKnowledge, 'controls' | 'keys' | 'effects'>) {
  const steering = controls.some(line => /\barrow keys\b/i.test(line) && advertisedArrows(line).length === 2);
  const taught = steering ? visibleGameKeys(controls) : [];
  return (keys ?? []).filter(key => {
    if (effects?.some(e => e.key === key && e.effect === 'automatic')) return false;
    return !steering || !/^Arrow(?:Up|Down)$/.test(key) || taught.includes(key) ||
      effects?.some(e => e.key === key && e.effect !== 'unclear');
  });
}

// A countdown belongs to a key only when both appear in the same short prompt.
// Round clocks, key hold durations and ordinary HUD legends are not input deadlines.
const countdown = '(\\d{1,2}(?:\\.\\d+)?)\\s*(?:s|secs?|seconds?)';
const cue = '(?:(?:Press|Tap|Hit)\\s+)?\\[?(' + keyToken + ')\\]?\\s+([\\p{L}][\\p{L} ]{1,44}(?:\\s*\\([^()]{1,18}\\))?)';
const divider = '\\s*[·•|:–—-]\\s*';
const timerFirst = new RegExp('^' + countdown + divider + cue + '[!.]?$', 'u');
const timerLast = new RegExp('^' + cue + divider + countdown + '[!.]?$', 'u');
const warning = new RegExp('^' + cue + '[!.]?$', 'u');

export function safeTimedAction(label: string) {
  return /^(?:to )?(?:turn (?:left|right)|jump|sprint|boost|dash|interact|inspect|collect|activate|dodge|grab)(?: now)?$/.test(label);
}

/** A warning can occupy its own line beside a timer or below the normal HUD. */
export function warnedKeys(lines: readonly string[]) {
  return lines.flatMap(line => {
    const match = line.trim().match(warning);
    if (!match || !/\b(?:quit|exit|restart|reset|leave|spend|buy|pay|costs?|ends? (?:the )?(?:run|game|round))\b|[+−-]\d/i.test(match[2]!)) return [];
    const key = match[1]!;
    return [arrows[key] ?? (key.length === 1 ? key.toLowerCase() : key)];
  });
}

export function timedKeyPrompt(lines: readonly string[]) {
  for (const line of lines) {
    const text = line.trim();
    const first = text.match(timerFirst);
    const last = first ? undefined : text.match(timerLast);
    const key = first?.[2] ?? last?.[1];
    const label = first?.[3] ?? last?.[2];
    if (key && label) return { key: arrows[key] ?? (key.length === 1 ? key.toLowerCase() : key),
      label: label.trim().toLowerCase(), durationMs: Math.round(Number(first?.[1] ?? last?.[3]) * 1000), text };
  }
}

/** Multiple key/action pairs give unpunctuated HUD labels their input semantics. */
export function visibleKeyLegend(line: string) {
  const entries = line.split(/\s*[·•|]\s*|\s+[-–—]\s*/u).flatMap(part => {
    const text = part.trim();
    const prefix = text.match(legendEntry)?.[1];
    if (!prefix) return [];
    const keys = prefix.split(/\s*(?:[/+]| or )\s*/u).map(key => arrows[key] ?? (key.length === 1 ? key.toLowerCase() : key));
    return [{ text, keys }];
  });
  const distinct = new Set(entries.flatMap(entry => entry.keys));
  return entries.length >= 2 && distinct.size >= 2 && [...distinct].some(key => key !== 'a' && key !== 'i') ? entries : [];
}

/** Extract bindings only from visible instructions, never HUD letters or ordinary prose. */
export function visibleGameKeys(lines: readonly string[]): string[] {
  const keys = new Set<string>();
  const add = (key: string) => {
    const canonical = named.find(name => name.toLowerCase() === key.toLowerCase());
    if (canonical || /^[a-z0-9]$/i.test(key)) keys.add(canonical ?? key.toLowerCase());
  };
  for (const text of lines) {
    for (const entry of visibleKeyLegend(text)) for (const key of entry.keys) keys.add(key);
    for (const match of text.matchAll(/\b(?:press|hold|tap|using|with|use|key)\s+["'\[]?([a-z0-9]+)\b/gi)) {
      const next = text.slice(match.index + match[0].length);
      if (match[1] === 'a' && /^\s+(?!to\b|and\b|or\b)\w/i.test(next)) continue;
      add(match[1]!);
    }
    for (const match of text.matchAll(/\b(?:press|hold|tap|use|with)\s+([A-Z0-9])\s+(?:and|or)\s+([A-Z0-9])\b/gi)) {
      if (match[1] === match[1]!.toUpperCase() && match[2] === match[2]!.toUpperCase()) { add(match[1]!); add(match[2]!); }
    }
    for (const match of text.matchAll(/\b([A-Z0-9])\s*[/+]\s*([A-Z0-9])\b/g)) {
      if (/^\d$/.test(match[1]!) && /^\d$/.test(match[2]!)) continue;
      add(match[1]!); add(match[2]!);
    }
    // OCR often turns HUD digits or icons into fragments like "0:3" or "T=]".
    // A binding legend needs an action label or a directional symbol.
    for (const match of text.matchAll(/(?:^|[;.,]\s*|\s{2,})([A-Z0-9]|Shift|Space|Enter|Escape)\s*[:=–—-]\s*(?=\p{L}{2}|\p{Script=Han}|[←→↑↓])/gu)) add(match[1]!);
    if (/\bw\s*a\s*s\s*d\b/i.test(text)) for (const key of 'wasd') keys.add(key);
    if (/\b(?:press|use|with|steer|move|keys?)\b/i.test(text)) {
      for (const symbol of text.match(/[←→↑↓]/g) ?? []) keys.add(arrows[symbol]!);
      if (/\barrow keys\b/i.test(text)) for (const value of advertisedArrows(text)) keys.add(value);
    }
  }
  return [...keys];
}

export function motionInstruction(line: string) {
  return /\b(?:drag|swipe|move (?:the )?(?:mouse|pointer|cursor))\b/i.test(line);
}

/** Use unique, current captions only. Ambiguous paths require the full visual player. */
export function visibleMotion(lines: readonly string[], controls: VisibleControl[]) {
  const matchControl = (label: string) => {
    const matches = controls.filter(c => c.label.trim().toLowerCase() === label.trim().toLowerCase());
    return matches.length === 1 ? matches[0] : undefined;
  };
  for (const line of lines) {
    const path = line.match(/\b(drag|swipe|move (?:the )?(?:mouse|pointer|cursor)) (?:from )?(?:the )?(.+?) (?:to|onto|into) (?:the )?([^.!?]+)[.!?]?$/i);
    if (!path) continue;
    const from = matchControl(path[2]!), to = matchControl(path[3]!);
    if (!from || !to || from === to) continue;
    const type = /^move/i.test(path[1]!) ? 'move' : 'drag';
    const action: Extract<GameAction, { type: 'move' | 'drag' }> = { type, x: from.x, y: from.y, toX: to.x, toY: to.y, samples: 12, durationMs: 300 };
    return { action, description: path[0] };
  }
}

export function actionHint(action: GameAction) {
  return action.type === 'drag' || action.type === 'move'
    ? `${action.type} between visible targets (${action.durationMs} ms)` : formatGameAction(action);
}

export function formatGameAction(action: GameAction): string {
  switch (action.type) {
    case 'move':
    case 'drag': {
      const point = (x: number, y: number) => `(${Math.round(x * 100)}%, ${Math.round(y * 100)}%)`;
      const verb = action.type === 'move' ? 'Move pointer' : action.button && action.button !== 'left' ? `Drag (${action.button})` : 'Drag';
      return `${verb} from ${point(action.x, action.y)} to ${point(action.toX, action.toY)} in ${action.durationMs} ms`;
    }
    case 'key': {
      const keys = action.withKey ? action.key + ' + ' + action.withKey : action.key;
      return action.holdMs
        ? `Key ${keys} (hold ${action.holdMs} ms)`
        : `Key ${keys}`;
    }
    case 'click': {
      const pctX = Math.round(action.x * 100);
      const pctY = Math.round(action.y * 100);
      const button = action.button && action.button !== 'left' ? ` (${action.button})` : '';
      const hold = action.holdMs ? ` (hold ${action.holdMs} ms)` : '';
      return `Click${button} at (${pctX}%, ${pctY}%)${hold}`;
    }
    case 'scroll': {
      const pctX = Math.round(action.x * 100);
      const pctY = Math.round(action.y * 100);
      return `Scroll (${action.deltaX}, ${action.deltaY} px) at (${pctX}%, ${pctY}%)`;
    }
    case 'wait':
      return `Wait ${action.durationMs} ms`;
  }
}
