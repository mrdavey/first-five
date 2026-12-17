import { isAbsolute } from 'node:path';
import type { BrowserContext, ElementHandle, Frame, Page } from 'playwright';

/** Trusted launcher extensions. Never take switches or routes from game inputs. */
export interface GamePolicy {
  args?: readonly string[];
  /** Absolute path to a trusted local Chrome executable or wrapper. */
  executablePath?: string;
  install(context: BrowserContext, gameUrl: string): Promise<void>;
  /** Trusted automatic attempts only. Prepare a full-viewport game before recording. */
  prepareFrame?(page: Page, gameUrl: string): Promise<Frame>;
}

export function gameExecutable(policy?: GamePolicy) {
  const path = policy?.executablePath;
  if (path === undefined) return { channel: 'chrome' };
  if (!isAbsolute(path)) throw Error('The game browser executable must have an absolute path.');
  return { executablePath: path };
}

export const gameViewport = { width: 960, height: 640 };

type Point = { x: number; y: number };

// Run in each embedding document. Match the actual frame element, not its name,
// selector or URL, and test the exact dispatch point in addition to the viewport.
function coversViewport(node: Element, { width, height, point }: typeof gameViewport & { point?: Point }) {
  if (!(node instanceof HTMLIFrameElement) || !node.isConnected || !node.checkVisibility({ visibilityProperty: true }) ||
      document.activeElement !== node || Math.abs(innerWidth - width) > 1 || Math.abs(innerHeight - height) > 1) return false;
  const rect = node.getBoundingClientRect();
  if (Math.abs(rect.left) > 1 || Math.abs(rect.top) > 1 || Math.abs(rect.right - width) > 1 ||
      Math.abs(rect.bottom - height) > 1 || Math.abs(node.clientWidth - width) > 1 || Math.abs(node.clientHeight - height) > 1 ||
      node.offsetWidth !== node.clientWidth || node.offsetHeight !== node.clientHeight) return false;
  for (let element: Element | null = node; element; element = element.parentElement) {
    const style = getComputedStyle(element);
    if (style.opacity !== '1' || style.rotate !== 'none' || style.scale !== 'none' || style.clipPath !== 'none') return false;
    if (style.transform !== 'none') {
      const matrix = new DOMMatrixReadOnly(style.transform);
      if (!matrix.is2D || matrix.a !== 1 || matrix.d !== 1 || matrix.b !== 0 || matrix.c !== 0) return false;
    }
  }
  const hit = (x: number, y: number) => document.elementFromPoint(x, y) === node;
  if (point && !hit(point.x, point.y)) return false;
  // Allow one pixel of rounding at the margins, never at a requested input point.
  for (const x of [1, width / 2, width - 2]) for (const y of [1, height / 2, height - 2]) {
    if (!hit(x, y)) return false;
  }
  // Ordinary host content sits behind a fullscreen surface, even if its CSS
  // visibility is unchanged. Other top-layer elements can still cover the game.
  const fullscreen = document.fullscreenElement;
  if (fullscreen && (!fullscreen.contains(node) || document.querySelector('dialog[open], :popover-open'))) return false;
  for (const other of (fullscreen ?? document.body).querySelectorAll('*')) {
    if (other.contains(node)) continue;
    const box = other.getBoundingClientRect();
    const left = Math.max(box.left, 0), top = Math.max(box.top, 0);
    const right = Math.min(box.right, width), bottom = Math.min(box.bottom, height);
    if (left >= right || top >= bottom) continue;
    if (!hit((left + right) / 2, (top + bottom) / 2)) return false;
    // Click-through overlays can cover pixels while elementFromPoint still hits the frame.
    // Reject visible host content with uncertain stacking rather than capture host pixels.
    if (getComputedStyle(other).pointerEvents === 'none' &&
        other.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return false;
  }
  return true;
}

/** A child can be cross-origin. Pin every frame and origin in its embedding chain.
 * All coordinates remain page coordinates, so scaled and partial embeds are refused. */
export async function gameSurface(page: Page, frame: Frame, viewport: typeof gameViewport, onLost: () => void) {
  if (frame.page() !== page || frame === page.mainFrame()) throw Error('Expected a child game frame on this page.');
  const layers: Array<{ child: Frame; origin: string; owner: ElementHandle }> = [];
  for (let child: Frame | null = frame; child && child !== page.mainFrame(); child = child.parentFrame()) {
    const url = URL.parse(child.url());
    if (child.isDetached() || !child.parentFrame() || !url || !/^https?:$/.test(url.protocol)) {
      throw Error('Expected an attached HTTP game frame.');
    }
    layers.unshift({ child, origin: url.origin, owner: await child.frameElement() });
  }
  const original = () => layers.every(({ child, origin }) => !child.isDetached() && URL.parse(child.url())?.origin === origin);
  const contains = (candidate: Frame) => layers.some(({ child }) => child === candidate);
  page.on('framedetached', child => { if (contains(child)) onLost(); });
  page.on('framenavigated', child => { if (contains(child) && !original()) onLost(); });
  async function verify(point?: Point) {
    const visible = original() && await Promise.all([
      ...layers.map(({ owner }) => owner.evaluate(coversViewport, { ...viewport, point })),
      frame.evaluate(({ width, height }) => Math.abs(innerWidth - width) <= 1 &&
        Math.abs(innerHeight - height) <= 1 && document.hasFocus(), viewport),
    ]).then(checks => checks.every(Boolean), () => false);
    if (!visible || !original()) {
      onLost();
      throw Error('The game frame must remain focused, unobscured and fill the viewport.');
    }
  }
  for (const { owner } of layers) {
    await owner.evaluate(element => (element as HTMLElement).focus({ preventScroll: true }));
  }
  // Chrome can focus the embedding element before its child document gets focus.
  await frame.evaluate(() => { if (!document.hasFocus()) window.focus(); });
  await verify();
  return { frame, verify, contains };
}

export type GameSurface = Awaited<ReturnType<typeof gameSurface>>;

export async function restrictGamePage(page: Page, origin: string, leaveGame: () => void) {
  page.context().on('page', popup => { if (popup !== page) void popup.close().catch(() => {}); });
  await page.route('**/*', async route => {
    const request = route.request();
    if (request.isNavigationRequest() && request.frame() === page.mainFrame() &&
        URL.parse(request.url())?.origin !== origin) {
      leaveGame();
      await route.abort().catch(() => {});
    } else {
      // Context policies must see requests that pass the main-frame check.
      await route.fallback().catch(() => {});
    }
  });
  // Redirects and non-network navigations can commit without a route callback.
  page.on('framenavigated', frame => {
    if (frame === page.mainFrame() && URL.parse(frame.url())?.origin !== origin) leaveGame();
  });
}
