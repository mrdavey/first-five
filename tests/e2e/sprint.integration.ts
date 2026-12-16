import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium } from 'playwright';
// @ts-expect-error The fixture server also runs standalone without TypeScript.
import { createFixtureServer } from '../fixtures/server.mjs';

test('sprint needs overlapping key holds and stops moving after release', async t => {
  const server = createFixtureServer();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => server.close(resolve)));
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto('http://127.0.0.1:' + server.address().port + '/track-a');
  const status = page.locator('output');
  await page.keyboard.down('ArrowRight');
  await page.waitForTimeout(160);
  assert.equal(await status.textContent(), 'Starting line');
  await page.keyboard.down('Shift');
  await page.waitForFunction(() => document.querySelector('output')?.textContent === 'Fast pace sustained');
  await page.keyboard.up('Shift');
  await page.keyboard.up('ArrowRight');
  const stopped = await page.locator('#player').getAttribute('style');
  await page.waitForTimeout(120);
  assert.equal(await page.locator('#player').getAttribute('style'), stopped);
});
