import { fileURLToPath } from 'node:url';
import type { Browser, BrowserContext } from 'playwright';

interface TabControls {
  tabs: {
    create(options: { url: string; active: boolean }): Promise<{ id: number }>;
    update(id: number, options: { muted: boolean }): Promise<{ mutedInfo: { muted: boolean } }>;
  };
}

/** Chrome's tab mixer covers HTML media, Web Audio and child frames without stopping their clocks. */
export async function loadGameAudio(browser: Browser): Promise<string> {
  const session = await browser.newBrowserCDPSession();
  try {
    const { id } = await session.send('Extensions.loadUnpacked', {
      path: fileURLToPath(new URL('./game-audio-extension/', import.meta.url)), enableInIncognito: true,
    });
    return `chrome-extension://${id}/audio.html`;
  } finally { await session.detach(); }
}

export async function openGameAudioTab(context: BrowserContext, extensionUrl: string) {
  // A separate extension page in each private context can address only that context's tabs.
  // Game content cannot access its Chrome API. The extension requests no permissions.
  const control = await context.newPage();
  await control.goto(extensionUrl);
  const [page, tabId] = await Promise.all([
    context.waitForEvent('page', { timeout: 10_000 }),
    control.evaluate(async () => {
      const chrome = (window as unknown as { chrome: TabControls }).chrome;
      return (await chrome.tabs.create({ url: 'about:blank', active: true })).id;
    }),
  ]);

  let pending = Promise.resolve();
  function setMuted(muted: boolean) {
    // The opening preference and a simultaneous live toggle must reach Chrome in order.
    pending = pending.catch(() => {}).then(() => control.evaluate(async ({ id, muted }) => {
      const chrome = (window as unknown as { chrome: TabControls }).chrome;
      const updated = await chrome.tabs.update(id, { muted });
      if (updated.mutedInfo.muted !== muted) throw new Error('Chrome did not apply the game sound setting.');
    }, { id: tabId, muted }));
    return pending;
  }
  return { page, setMuted };
}
