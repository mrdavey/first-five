import { isAbsolute } from 'node:path';
import type { BrowserContext, Page } from 'playwright';

/** Trusted launcher extensions. Never take switches or routes from game inputs. */
export interface GamePolicy {
  args?: readonly string[];
  /** Absolute path to a trusted local Chrome executable or wrapper. */
  executablePath?: string;
  install(context: BrowserContext, gameUrl: string): Promise<void>;
}

export function gameExecutable(policy?: GamePolicy) {
  const path = policy?.executablePath;
  if (path === undefined) return { channel: 'chrome' };
  if (!isAbsolute(path)) throw Error('The game browser executable must have an absolute path.');
  return { executablePath: path };
}

export const gameViewport = { width: 960, height: 640 };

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
