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

// Keep only textured patches: a blank sky or flat wall cannot anchor the player's position.
function sameLandmarks(anchor: string, current: string) {
  const regions = new Set<number>();
  for (let y = 4; y <= 16; y += 4) for (let x = 4; x <= 24; x += 4) {
    let low = 255, high = 0, stable = 0;
    for (let dy = 0; dy < 4; dy++) for (let dx = 0; dx < 4; dx++) {
      const i = (y + dy) * GRID_WIDTH + x + dx;
      const value = anchor.charCodeAt(i);
      low = Math.min(low, value);
      high = Math.max(high, value);
      if (Math.abs(value - current.charCodeAt(i)) <= 10) stable++;
    }
    if (high - low >= 30 && stable >= 14) regions.add((y >= 12 ? 2 : 0) + (x >= 16 ? 1 : 0));
  }
  return regions.size >= 3;
}

function navigationTarget(controls: VisibleControl[] | undefined, x: number, y: number) {
  return controls?.find(c => Math.abs(x - c.x) < 0.02 && Math.abs(y - c.y) < 0.02 &&
    /^(?:close|dismiss|back|resume(?: game)?|start(?: game| run)?|play again|next level|main menu)$/i.test(c.label.trim()))?.label;
}

export function movementKeys(bindings: AttemptRecord['observedBindings']) {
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
  private landmarkEpisode?: Episode;
  /** A request for visual interpretation; static landmarks alone never establish an obstruction. */
  reviewCandidate?: StallEvidence;

  private compareLandmarks(a: string, b: string, event: ActionEvent, key: string) {
    if (!sameLandmarks(a, b)) { this.landmarkEpisode = undefined; return; }
    let ep = this.landmarkEpisode;
    if (!ep || event.videoOffsetMs - ep.last > 12_000 || !sameLandmarks(ep.anchor, b)) {
      ep = { kind: 'movement', anchor: a, first: event.videoOffsetMs, last: event.videoOffsetMs, ids: [], keys: new Set() };
      this.landmarkEpisode = ep;
    }
    ep.ids.push(event.id);
    ep.keys.add(key);
    ep.last = event.videoOffsetMs;
    const spanMs = ep.last - ep.first;
    if (spanMs < 16_000 || ep.ids.length < 4) return;
    this.reviewCandidate = { kind: 'movement', landmarkCandidate: true, spanMs, inputCount: ep.ids.length, keys: [...ep.keys],
      eventIds: Array.from({ length: 4 }, (_, i) => ep.ids[Math.round(i * (ep.ids.length - 1) / 3)]!) };
  }


  observe(event: ActionEvent, before: Screen, after: Screen, bindings: AttemptRecord['observedBindings']): StallEvidence | undefined {
    this.reviewCandidate = undefined;
    const a = decode(before.sceneSample), b = decode(after.sceneSample);
    if (!a || !b || !event.afterObservationId || event.result !== 'applied' ||
        before.observation.result || after.observation.result || before.observation.visibleFailure || after.observation.visibleFailure) {
      this.episode = undefined;
      this.landmarkEpisode = undefined;
      return;
    }
    const action = event.action;
    let kind: StallEvidence['kind'];
    let key: string;
    if (action.type === 'click') {
      this.landmarkEpisode = undefined;
      const target = navigationTarget(before.visibleControls, action.x, action.y);
      if (!target || target !== navigationTarget(after.visibleControls, action.x, action.y) || action.button && action.button !== 'left') {
        this.episode = undefined;
        this.moved = false;
        return;
      }
      kind = 'control'; key = target;
    } else {
      if (event.playState !== 'gameplay' || action.type === 'wait' || scripted(before) || scripted(after)) {
        this.landmarkEpisode = undefined;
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
      this.compareLandmarks(a, b, event, key);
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

/** A review of an earlier window must not dismiss a later obstruction in the same game. */
export function reviewForStall(attempt: AttemptRecord) {
  const review = attempt.progressReview, episode = attempt.stallEvidence;
  if (!review?.eventIds || !episode) return review; // Older checkpoints reviewed the saved episode after play ended.
  const offsets = new Map(attempt.events.map(e => [e.id, e.videoOffsetMs]));
  const times = (ids: EventId[]) => ids.flatMap(id => offsets.has(id) ? [offsets.get(id)!] : []);
  const reviewed = times(review.eventIds), observed = times(episode.eventIds);
  if (!reviewed.length || !observed.length) return;
  if (Math.max(...reviewed) < Math.min(...observed) || Math.min(...reviewed) > Math.max(...observed)) return;
  if (review.state !== 'stalled' && Math.max(...observed) - Math.max(...reviewed) > 16_000) return;
  return review;
}

export function describeStall(stall: StallEvidence) {
  if (stall.landmarkCandidate) return `${stall.inputCount} travel inputs (${stall.keys.join(', ')}) over ${Math.round(stall.spanMs / 1000)} seconds kept several visible landmarks in place.`;
  const input = stall.kind === 'movement' ? 'movement inputs (' + stall.keys.join(', ') + ')' : 'clicks on “' + stall.keys[0] + '”';
  return `${stall.inputCount} ${input} over ${Math.round(stall.spanMs / 1000)} seconds left the visible playfield nearly unchanged.`;
}

/** Quicker recovery than a stall finding. A changing margin or counter cannot
 * show that a travel input worked. Motion anywhere substantial cancels the hint. */
export function stationaryTravel(event: ActionEvent, before: Screen, after: Screen, bindings: AttemptRecord['observedBindings']) {
  if (event.result !== 'applied' || !event.afterObservationId || event.playState !== 'gameplay' ||
      event.action.type !== 'key' || event.action.withKey || !movementKeys(bindings).has(event.action.key) ||
      scripted(before) || scripted(after) || after.observation.result || after.observation.visibleFailure) return;
  const a = decode(before.sceneSample), b = decode(after.sceneSample);
  if (!a || !b || zones(a, b).some(delta => delta > 0.5)) return;
  return event.action.key;
}

/** Confirm the moving marker against a travel input before using relative
 * position. A scrolling camera or moving target invalidates the estimate. */
type MarkerScreen = Screen & Pick<CapturedObservation, 'markers'>;
const direction = (x: number, y: number) => Math.abs(x) > Math.abs(y) ? x > 0 ? 'Right' : 'Left' : y > 0 ? 'Down' : 'Up';
const wasd = { Up: 'w', Down: 's', Left: 'a', Right: 'd' };

function toward(marker: NonNullable<MarkerScreen['markers']>, keys: Set<string>) {
  const dx = marker.goalX - marker.x, dy = marker.goalY - marker.y;
  if (Math.hypot(dx, dy) <= marker.tolerance) return;
  const axis = direction(dx, dy);
  return ['Arrow' + axis, wasd[axis]].find(key => keys.has(key));
}

/** An opening candidate needs visual approval. It never authorizes a local input. */
export function openingMovement(frame: MarkerScreen, bindings: AttemptRecord['observedBindings']) {
  const marker = frame.markers;
  if (!marker || scripted(frame)) return;
  const keys = movementKeys(bindings);
  if (bindings?.some(binding => !keys.has(binding.key))) return;
  const key = toward(marker, keys);
  if (!key) return;
  return { label: key, action: { type: 'key' as const, key },
    expectedChange: 'Move the ' + marker.color + ' marker toward the visible ' + marker.goal + ' target.' };
}

export function directionToGoal(before: MarkerScreen, after: MarkerScreen, event: ActionEvent,
  bindings: AttemptRecord['observedBindings']) {
  const a = before.markers, b = after.markers;
  if (!a || !b || a.color !== b.color || a.goal !== b.goal || scripted(before) || scripted(after) ||
      event.playState !== 'gameplay' || event.result !== 'applied' || event.action.type !== 'key' || event.action.withKey ||
      Math.hypot(b.goalX - a.goalX, b.goalY - a.goalY) > b.tolerance) return;
  const keys = movementKeys(bindings);
  if (!keys.has(event.action.key)) return;
  const traveled = direction(b.x - a.x, b.y - a.y);
  if (Math.hypot(b.x - a.x, b.y - a.y) <= b.tolerance ||
      !['Arrow' + traveled, wasd[traveled]].includes(event.action.key)) return;
  return toward(b, keys);
}
