import { INPUT_LIMITS } from '../contracts/index.ts';
import { chromium } from 'playwright';
import type { Page } from 'playwright';
import type { DemoCapture, DemoInput, DemoRunner, GameAction, ModelImage } from '../contracts/index.ts';

import { chromeLaunchEnv } from './chrome-args.ts';
import { gameExecutable, gameViewport as viewport, restrictGamePage, type GamePolicy } from './game-page.ts';
const jpeg = (base64: string): ModelImage => ({ mimeType: 'image/jpeg', base64 });

async function openGame(gameUrl: string, sound = true, env?: NodeJS.ProcessEnv, policy?: GamePolicy) {
  const browser = await chromium.launch({
    ...gameExecutable(policy), headless: true, chromiumSandbox: true, env: chromeLaunchEnv(env),
    // The player hears the game directly through the local Chrome audio output.
    ignoreDefaultArgs: sound ? ['--mute-audio'] : [],
    args: [...(policy?.args ?? [])],
  });
  try {
    const context = await browser.newContext({ viewport, acceptDownloads: false, serviceWorkers: policy ? 'block' : undefined });
    if (policy) await policy.install(context, gameUrl);
    const page = await context.newPage();
    const state = new Recording(page);
    await restrictGamePage(page, new URL(gameUrl).origin, () => { void page.close().catch(() => {}); });
    page.on('framenavigated', frame => {
      if (frame === page.mainFrame()) void state.input({ type: 'release' }).catch(() => {});
    });
    await page.goto(gameUrl, { waitUntil: 'domcontentloaded' });
    await page.screencast.start({ size: viewport, fps: 24, quality: 75, onFrame: ({ data }) => {
      state.receiveFrame(data.toString('base64'));
    } });
    state.frame = (await page.screenshot({ type: 'jpeg', quality: 75, timeout: 10000 })).toString('base64');
    state.sequence++;
    return { browser, state };
  } catch (error) {
    await browser.close();
    throw error;
  }
}

type Point = { x: number; y: number };
type Path = { start: Point; end: Point; before: string; at: number; samples: number };
type Button = 'left' | 'middle' | 'right';

class Recording {
  page: Page;
  frame = '';
  sequence = 0;
  held = new Map<string, { at: number; action: Extract<GameAction, { type: 'key' }> }>();
  buttons = new Map<Button, Path>();
  hover?: Path;
  actions = new Map<string, GameAction>();
  examples: DemoCapture['examples'] = [];
  pending?: { action: GameAction; before: string; at: number; after?: string };
  constructor(page: Page) { this.page = page; }

  receiveFrame(frame: string) {
    this.frame = frame;
    this.sequence++;
    if (!this.pending) return;
    const elapsed = performance.now() - this.pending.at;
    if (frame !== this.pending.before) this.pending.after = frame;
    // Capture the response while it is visible, even if the player waits before pressing Done.
    if (elapsed >= 180) this.sample(frame);
  }

  sample(fallback: string) {
    if (!this.pending) return;
    const { action, before, after = fallback } = this.pending;
    this.pending = undefined;
    const example = { action, before: jpeg(before), after: jpeg(after) };
    const match = this.examples.findIndex(item => action.type === 'key' && item.action.type === 'key' &&
      item.action.key === action.key && item.action.withKey === action.withKey && Boolean(item.action.holdMs) === Boolean(action.holdMs));
    if (match >= 0) this.examples.splice(match, 1);
    // Keep the opening and recent distinct interactions without growing with play duration.
    if (this.examples.length === 8) this.examples.splice(1, 1);
    this.examples.push(example);
  }

  remember(action: GameAction, before: string) {
    const signature = action.type === 'key' ? [action.key, action.withKey].join('+') : JSON.stringify(action);
    this.actions.delete(signature);
    this.actions.set(signature, action);
    // Bound coordinate-heavy games while retaining the most recent distinct inputs.
    if (this.actions.size > 64) this.actions.delete(this.actions.keys().next().value!);
    this.sample(before);
    this.pending = { action, before, at: performance.now() };
  }

  async releaseKey(key: string) {
    const held = this.held.get(key);
    if (!held) return;
    await this.page.keyboard.up(key);
    this.held.delete(key);
    const ms = Math.min(INPUT_LIMITS.holdMs, Math.max(1, Math.round(performance.now() - held.at)));
    if (ms >= 100 || held.action.withKey) held.action.holdMs = ms;
  }

  rememberPath(path: Path, button?: Button) {
    const { start, end, before, samples, at } = path;
    const ms = Math.max(1, Math.round(performance.now() - at));
    if (Math.hypot(end.x - start.x, end.y - start.y) < 0.02) {
      if (button) this.remember({ type: 'click', ...start, button,
        ...(ms >= 220 && { holdMs: Math.min(ms, INPUT_LIMITS.holdMs) }) }, before);
      return;
    }
    const motion = { ...start, toX: end.x, toY: end.y, durationMs: Math.min(ms, INPUT_LIMITS.motionMs),
      samples: Math.min(INPUT_LIMITS.samples, Math.max(1, samples)) };
    this.remember(button ? { type: 'drag', ...motion, button } : { type: 'move', ...motion }, before);
  }

  async releaseButton(button: Button, completed = false) {
    const held = this.buttons.get(button);
    if (!held) return;
    this.buttons.delete(button);
    await this.page.mouse.up({ button });
    if (completed) this.rememberPath(held, button);
  }

  async releaseAll() {
    const results = await Promise.allSettled([
      ...[...this.held.keys()].map(key => this.releaseKey(key)),
      ...[...this.buttons.keys()].map(button => this.releaseButton(button)),
    ]);
    const error = results.find(result => result.status === 'rejected');
    if (error) throw error.reason;
  }

  async input(input: DemoInput) {
    const { keyboard, mouse } = this.page;
    if (this.hover && (input.type !== 'pointer' || input.phase !== 'move')) {
      this.rememberPath(this.hover);
      this.hover = undefined;
    }
    if (input.type === 'release') {
      await this.releaseAll();
    } else if (input.type === 'key') {
      if (input.down && !this.held.has(input.key)) {
        const partner = this.held.size === 1 ? this.held.keys().next().value : undefined;
        const action = { type: 'key', key: input.key, ...(partner && partner.toLowerCase() !== input.key.toLowerCase()
          ? { withKey: partner, holdMs: 1 } : {}) } as const;
        this.remember(action, this.frame);
        this.held.set(input.key, { at: performance.now(), action });
        await keyboard.down(input.key);
      } else if (!input.down) await this.releaseKey(input.key);
    } else {
      const point = { x: input.x, y: input.y };
      const path = () => ({ start: point, end: point, at: performance.now(), samples: 0, before: this.frame });
      if (!this.buttons.size && input.type === 'pointer' && input.phase === 'move') {
        const hover = this.hover ??= path();
        hover.end = point;
        hover.samples++;
      }
      for (const held of this.buttons.values()) {
        held.end = point;
        held.samples++;
      }
      await mouse.move(input.x * (viewport.width - 1), input.y * (viewport.height - 1));
      if (input.type === 'scroll') {
        this.remember(input, this.frame);
        await mouse.wheel(input.deltaX, input.deltaY);
      } else if (input.phase === 'down' && !this.buttons.has(input.button)) {
        this.buttons.set(input.button, path());
        await mouse.down({ button: input.button });
      } else if (input.phase === 'up') await this.releaseButton(input.button, true);
    }
  }
}

export function createDemoRunner(env?: NodeJS.ProcessEnv, policy?: GamePolicy): DemoRunner & { shutdown(): Promise<void> } {
  const sessions = new Map<string, ReturnType<typeof openGame>>();
  function session(id: string) {
    const result = sessions.get(id);
    if (!result) throw new Error('The demonstration has closed. Open the game again.');
    return result;
  }
  async function closeDemo(id: string) {
    const pending = sessions.get(id);
    sessions.delete(id);
    const game = await pending?.catch(() => undefined);
    if (game) {
      try { await game.state.releaseAll(); } finally { await game.browser.close(); }
    }
  }
  return {
    async openDemo(id, url, sound) {
      if (sessions.size) throw new Error('A demonstration is already open.');
      const opening = openGame(url, sound, env, policy);
      sessions.set(id, opening);
      try { await opening; } catch (error) { sessions.delete(id); throw error; }
    },
    async demoFrame(id, sequence) {
      const { state } = await session(id);
      if (state.page.isClosed()) throw new Error('The game window closed.');
      return sequence === state.sequence ? null : { sequence: state.sequence, jpeg: state.frame };
    },
    async demoInput(id, input) {
      const { state } = await session(id);
      try { await state.input(input); }
      catch (error) { await state.releaseAll().catch(() => {}); throw error; }
    },
    async finishDemo(id) {
      const { state } = await session(id);
      try {
        await state.input({ type: 'release' });
        const final = await state.page.screenshot({ type: 'jpeg', quality: 75, timeout: 10000 });
        state.sample(final.toString('base64'));
        return { actions: [...state.actions.values()], examples: state.examples };
      } finally { await closeDemo(id); }
    },
    closeDemo,
    async shutdown() { await Promise.all([...sessions.keys()].map(closeDemo)); },
  };
}
