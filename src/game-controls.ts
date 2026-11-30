import type { VisibleControl } from './contracts/index.ts';

/** A conventional entry caption is a useful candidate when discovery has no more specific directions. */
export function findStartControl(controls: VisibleControl[]) {
  return controls.find(({ label }) => /^(?:start(?: game| run| playing)?|play(?: game| now)?|begin(?: game)?|skip (?:intro|tutorial))$/i.test(label));
}
