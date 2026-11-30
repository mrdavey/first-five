import type { Page } from 'playwright';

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
      await route.continue().catch(() => {});
    }
  });
  // Redirects and non-network navigations can commit without a route callback.
  page.on('framenavigated', frame => {
    if (frame === page.mainFrame() && URL.parse(frame.url())?.origin !== origin) leaveGame();
  });
}
