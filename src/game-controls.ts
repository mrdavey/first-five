import type { GameAction, VisibleControl } from './contracts/index.ts';

/** A conventional entry caption is a useful candidate when discovery has no more specific directions. */
export function findStartControl(controls: VisibleControl[]) {
  return controls.find(({ label }) => /^(?:start(?: game| run| playing)?|play(?: game| now)?|begin(?: game)?|skip (?:intro|tutorial))$/i.test(label));
}

export function formatGameAction(action: GameAction): string {
  switch (action.type) {
    case 'key':
      return action.holdMs
        ? `Key ${action.key} (hold ${action.holdMs} ms)`
        : `Key ${action.key}`;
    case 'click': {
      const pctX = Math.round(action.x * 100);
      const pctY = Math.round(action.y * 100);
      const button = action.button && action.button !== 'left' ? ` (${action.button})` : '';
      return `Click${button} at (${pctX}%, ${pctY}%)`;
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
