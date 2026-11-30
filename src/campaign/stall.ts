import type { ActionEvent, AttemptRecord, CapturedObservation, EventId, StallEvidence, VisibleControl } from '../contracts/index.ts';
import { GRID_HEIGHT, GRID_WIDTH } from '../scene-sample.ts';

type Screen = Pick<CapturedObservation, 'sceneSample' | 'visibleControls' | 'visibleText'> & {
  observation: Pick<CapturedObservation['observation'], 'result' | 'visibleFailure'>;
};

function decode(sample?: string) {
  if (sample?.length !== GRID_WIDTH * GRID_HEIGHT * 4 / 3) return;
  try { return atob(sample); } catch { return undefined; }
}

/** Compare four parts of the playfield. HUD margins and small moving actors can
 * change while a player's camera remains pinned. */
function zones(a: string, b: string) {
  const sums = [0, 0, 0, 0];
  for (let y = 4; y < 20; y++) for (let x = 3; x < 29; x++) {
    const i = y * GRID_WIDTH + x;
    const zone = (y >= 12 ? 2 : 0) + (x >= 16 ? 1 : 0);
    sums[zone] = sums[zone]! + Math.abs(a.charCodeAt(i) - b.charCodeAt(i));
  }
  return sums.map(sum => sum / 104);
}

function navigationTarget(controls: VisibleControl[] | undefined, x: number, y: number) {
  return controls?.find(c => Math.abs(x - c.x) < 0.02 && Math.abs(y - c.y) < 0.02 &&
    /^(?:close|dismiss|back|resume(?: game)?|start(?: game| run)?|play again|next level|main menu)$/i.test(c.label.trim()))?.label;
}

function movementKeys(bindings: AttemptRecord['observedBindings']) {
  return new Set(bindings?.filter(b => /\b(?:move|movement|steer|walk|run|strafe|turn|direction|navigate|drive|fly|swim)\b/i.test(b.text) &&
    !/\b(?:menu|cursor|select|selection|tile|piece|camera|inventory)\b/i.test(b.text)).map(b => b.key));
}

export function alternateMovement(key: string, recent: ActionEvent[], bindings: AttemptRecord['observedBindings']) {
  const known = movementKeys(bindings);
  if (!known.has(key)) return;
  const tried = recent.slice(-8).flatMap(e => e.result === 'applied' && e.playState === 'gameplay' &&
    e.action.type === 'key' && known.has(e.action.key) ? [e.action.key] : []);
  if (tried.at(-1) !== key || tried.filter(k => k === key).length < 2) return;
  return [...known].filter(k => k !== key).sort((a, b) => tried.lastIndexOf(a) - tried.lastIndexOf(b))[0];
}

function scripted(screen: Screen) {
  return screen.visibleText?.some(line =>
    /^(?:paused|loading|one moment|please wait|waiting for (?:opponent|player)|cutscene|(?:press|tap|click) .{0,24}(?:to continue|next dialogue))\b/i.test(line.trim()));
}

interface Episode {
  kind: StallEvidence['kind'];
  anchor: string;
  first: number;
  last: number;
  ids: EventId[];
  keys: Set<string>;
}

/** A conservative local lead, never a verdict. Movement needs prior camera motion
 * under an advertised travel input. Fixed-camera puzzles can't establish that baseline. */
export class StallWatch {
  private moved = false;
  private episode?: Episode;

  observe(event: ActionEvent, before: Screen, after: Screen, bindings: AttemptRecord['observedBindings']): StallEvidence | undefined {
    const a = decode(before.sceneSample), b = decode(after.sceneSample);
    if (!a || !b || !event.afterObservationId || event.result !== 'applied' ||
        before.observation.result || after.observation.result || before.observation.visibleFailure || after.observation.visibleFailure) {
      this.episode = undefined;
      return;
    }
    const action = event.action;
    let kind: StallEvidence['kind'];
    let key: string;
    if (action.type === 'click') {
      const target = navigationTarget(before.visibleControls, action.x, action.y);
      if (!target || target !== navigationTarget(after.visibleControls, action.x, action.y) || action.button && action.button !== 'left') {
        this.episode = undefined;
        this.moved = false;
        return;
      }
      kind = 'control'; key = target;
    } else {
      if (event.playState !== 'gameplay' || action.type === 'wait' || scripted(before) || scripted(after)) {
        this.episode = undefined;
        this.moved = false;
        return;
      }
      const advertised = movementKeys(bindings);
      if (action.type !== 'key' || !advertised.has(action.key)) {
        if (this.episode && !this.stable(this.episode.anchor, b)) this.episode = undefined;
        return;
      }
      kind = 'movement'; key = action.key;
      // Require an approach that visibly moved the scene on at least three sides.
      if (zones(a, b).filter(x => x > 16).length >= 3) this.moved = true;
      if (!this.moved) return;
    }
    if (!this.stable(a, b)) {
      // A brief sidestep that returns to the original spot need not end the episode.
      if (kind === 'control' || !this.episode || event.videoOffsetMs - this.episode.last > 12_000) this.episode = undefined;
      return;
    }
    let ep = this.episode;
    if (!ep || ep.kind !== kind || kind === 'control' && !ep.keys.has(key) ||
        event.videoOffsetMs - ep.last > 22_000 || !this.stable(ep.anchor, a) || !this.stable(ep.anchor, b)) {
      ep = { kind, first: event.videoOffsetMs, last: event.videoOffsetMs, anchor: a, ids: [], keys: new Set() };
      this.episode = ep;
    }
    ep.last = event.videoOffsetMs;
    ep.ids.push(event.id);
    ep.keys.add(key);
    const spanMs = ep.last - ep.first;
    if (kind === 'movement' ? spanMs < 40_000 || ep.ids.length < 7 || ep.keys.size < 2 :
      spanMs < 12_000 || ep.ids.length < 3) return;
    const count = Math.min(4, ep.ids.length);
    const ids = ep.ids;
    const eventIds = Array.from({ length: count }, (_, i) => ids[Math.round(i * (ids.length - 1) / (count - 1))]!);
    return { kind, keys: [...ep.keys], inputCount: ep.ids.length, spanMs, eventIds };
  }

  private stable(a: string, b: string) {
    const [left, right, lowerLeft, lowerRight] = zones(a, b);
    return left! < 10 && right! < 10 && Math.min(lowerLeft!, lowerRight!) < 17 && Math.max(lowerLeft!, lowerRight!) < 32;
  }
}

export function describeStall(stall: StallEvidence) {
  const input = stall.kind === 'movement' ? 'movement inputs (' + stall.keys.join(', ') + ')' : 'clicks on “' + stall.keys[0] + '”';
  return `${stall.inputCount} ${input} over ${Math.round(stall.spanMs / 1000)} seconds left the visible playfield nearly unchanged.`;
}
