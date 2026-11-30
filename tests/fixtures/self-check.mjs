#!/usr/bin/env node
// Self-check for the game fixtures. Requires Playwright (a project devDependency).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createFixtureServer } from './server.mjs';

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));

function loadPlaywright() {
  try {
    return require('playwright');
  } catch {
    if (process.env.PLAYWRIGHT_PATH) return require(process.env.PLAYWRIGHT_PATH);
    throw new Error('Playwright not found: install it as a devDependency or set PLAYWRIGHT_PATH to an installed playwright package.');
  }
}

const results = [];
async function check(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`PASS  ${name}`);
  } catch (err) {
    results.push({ name, ok: false, err });
    console.log(`FAIL  ${name}\n      ${err.message}`);
  }
}

async function assertNoPlayerLeaks(page) {
  const text = (await page.locator('body').innerText()).toLowerCase();
  for (const word of ['defect', 'broken', 'bug', 'planted', 'fixture', 'expected', 'test-only']) {
    assert.equal(text.includes(word), false, `player-facing text must not contain "${word}"`);
  }
}

async function main() {
  const { chromium } = loadPlaywright();
  const server = createFixtureServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  let browser;

  try {
    try {
      browser = await chromium.launch({ channel: 'chrome', headless: true });
    } catch {
      browser = await chromium.launch({ headless: true });
    }

    await check('the two mouse fixtures differ only in the close-behavior flag', async () => {
      const a = fs.readFileSync(path.join(HERE, 'mouse-working', 'index.html'), 'utf8');
      const b = fs.readFileSync(path.join(HERE, 'mouse-broken', 'index.html'), 'utf8');
      assert.notEqual(a, b);
      assert.equal(b.replace('HELP_CLOSE_WORKS = false;', 'HELP_CLOSE_WORKS = true;'), a);
    });

    await check('keyboard: arrow keys move the token and consume a move', async () => {
      const ctx = await browser.newContext();
      const page = await ctx.newPage();
      await page.goto(`${base}/keyboard?seed=1`);
      const cells = () => page.locator('#grid .cell').allTextContents();
      const moves = async () => Number(await page.locator('#moves').innerText());
      const c0 = await cells();
      assert.equal(c0.length, 25, 'grid has 25 cells');
      const p0 = c0.indexOf('P');
      assert.ok(c0.indexOf('G') >= 0, 'goal is visible');
      assert.equal(await moves(), 12);
      await page.keyboard.press('ArrowRight');
      assert.equal((await cells()).indexOf('P'), p0 + 1, 'right moves one cell');
      assert.equal(await moves(), 11);
      await page.keyboard.press('ArrowDown');
      assert.equal((await cells()).indexOf('P'), p0 + 6, 'down moves one row');
      assert.equal(await moves(), 10);
      assert.match(await page.locator('#session').innerText(), /^[0-9a-f]{6}$/);
      await assertNoPlayerLeaks(page);
      await ctx.close();
    });

    await check('keyboard: reset changes round and goal; ordinary loss is reachable', async () => {
      const ctx = await browser.newContext();
      const page = await ctx.newPage();
      await page.goto(`${base}/keyboard?seed=1`);
      const goal0 = (await page.locator('#grid .cell').allTextContents()).indexOf('G');
      await page.locator('#reset').click();
      assert.equal(await page.locator('#round').innerText(), '2');
      const goal1 = (await page.locator('#grid .cell').allTextContents()).indexOf('G');
      assert.notEqual(goal1, goal0, 'reset reshuffles the goal');
      assert.equal(await page.locator('#moves').innerText(), '12');
      for (let i = 0; i < 12; i++) await page.keyboard.press('ArrowLeft');
      assert.match(await page.locator('#banner').innerText(), /Game over — no moves left/);
      assert.equal(await page.locator('#round').innerText(), '2');
      await ctx.close();
    });

    await check('keyboard: fresh contexts and reloads get different session ids', async () => {
      const a = await browser.newContext();
      const b = await browser.newContext();
      const pa = await a.newPage();
      const pb = await b.newPage();
      await pa.goto(`${base}/keyboard`);
      await pb.goto(`${base}/keyboard`);
      const sa = await pa.locator('#session').innerText();
      const sb = await pb.locator('#session').innerText();
      assert.notEqual(sa, sb, 'distinct fresh contexts differ');
      await pa.reload();
      assert.notEqual(await pa.locator('#session').innerText(), sa, 'reload differs');
      await a.close();
      await b.close();
    });

    await check('mouse A: Help close works; clicks reveal tiles; win and loss reachable', async () => {
      const ctx = await browser.newContext();
      const page = await ctx.newPage();
      await page.goto(`${base}/tap-a?seed=1`);
      assert.equal(await page.locator('#overlay').isVisible(), true, 'Help overlay covers the game on load');
      await page.getByRole('button', { name: 'Close help' }).click();
      assert.equal(await page.locator('#overlay').isVisible(), false, 'close reveals the game');
      await page.locator('[data-tile="0"]').click();
      assert.equal(await page.locator('[data-tile="0"]').innerText(), '\u00b7', 'tile flips');
      assert.equal(await page.locator('#moves').innerText(), '7');
      await page.locator('[data-tile="1"]').click();
      assert.match(await page.locator('#banner').innerText(), /You found the star!/);
      await assertNoPlayerLeaks(page);

      const page2 = await ctx.newPage();
      await page2.goto(`${base}/tap-a?seed=1`);
      await page2.getByRole('button', { name: 'Close help' }).click();
      for (const i of [0, 2, 3, 4, 5, 6, 7, 8]) await page2.locator(`[data-tile="${i}"]`).click();
      assert.match(await page2.locator('#banner').innerText(), /Game over — no turns left/);
      await ctx.close();
    });

    await check('mouse B: identical game but clicking Help close leaves it open', async () => {
      const ctx = await browser.newContext();
      const page = await ctx.newPage();
      await page.goto(`${base}/tap-b?seed=1`);
      assert.equal(await page.locator('#overlay').isVisible(), true);
      await page.getByRole('button', { name: 'Close help' }).click();
      assert.equal(await page.locator('#overlay').isVisible(), true, 'planted defect signature');
      await assertNoPlayerLeaks(page);
      await ctx.close();
    });

    await check('mouse B: reset-sensitive session state is visible while blocked', async () => {
      const ctx = await browser.newContext();
      const page = await ctx.newPage();
      await page.goto(`${base}/tap-b`);
      assert.match(await page.locator('#session').innerText(), /^[0-9a-f]{6}$/);
      assert.equal(await page.locator('#round').innerText(), '1');
      assert.equal(await page.locator('#moves').innerText(), '8');
      await ctx.close();
    });
  } finally {
    if (browser) await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} fixture checks passed against real Chrome/Chromium.`);
  if (failed.length) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
