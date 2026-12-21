/**
 * @fileoverview Folding or unfolding a phone on the home screen swaps the home
 * surface in place, whichever width the page loaded at (#702).
 *
 * Both breakpoint listeners (the phone overview's `(max-width: 599px)` and the
 * home list's, then `(min-width: 1180px)`, now the 1024px sidebar dock
 * breakpoint since #888) used to be wired from the first show of their own
 * surface. A page that loaded wide never showed the phone overview, so folding
 * it to phone width left the welcome screen up until something called
 * `showWelcome()` again. They are now installed once at startup.
 *
 * Real server, real Chromium, one page per direction, resized across 599/600
 * and 767/768 in both directions with no navigation, plus a height-only resize
 * (the on-screen keyboard) that must not re-decide the surface. Since #888 the
 * home list stays on screen from 600px up, so the walk also passes through its
 * three layouts (absolute rail, two columns, stacked) and checks at each stop
 * that the list does not overlap the welcome content.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { WebServer } from '../src/web/server.js';

type Surface = { welcome: boolean; overview: boolean; rail: boolean };

describe('home surface follows a fold or unfold without a reload', () => {
  let server: WebServer;
  let browser: Browser;
  let workDir: string;

  beforeAll(async () => {
    server = new WebServer(0, false, true);
    await server.start();
    // One session, so the desktop rail has a row to show (it hides when empty).
    workDir = mkdtempSync(join(tmpdir(), 'home-breakpoint-'));
    const res = await fetch(`http://localhost:${server.boundPort}/api/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workingDir: workDir }),
    });
    expect(res.ok).toBe(true);
    browser = await chromium.launch({ headless: true });
  }, 90000);

  afterAll(async () => {
    if (browser) await browser.close();
    if (server) await server.stop();
    if (workDir) rmSync(workDir, { recursive: true, force: true });
  }, 60000);

  async function open(width: number, height: number): Promise<[BrowserContext, Page]> {
    const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 });
    const page = await context.newPage();
    await page.route('**/api/sessions/*/interactive', (route) => route.fulfill({ json: { success: true } }));
    await page.goto(`http://localhost:${server.boundPort}`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => (window as any).app?.terminal, null, { timeout: 30000 });
    // The load selects the one session; Home is where a fold has to swap surfaces.
    await page.waitForFunction(() => (window as any).app?.sessions?.size > 0, null, { timeout: 30000 });
    await page.evaluate(() => (window as any).app.goHome());
    await page.waitForFunction(
      () =>
        document.getElementById('welcomeOverlay')?.classList.contains('visible') ||
        document.getElementById('mobileOverview')?.classList.contains('visible'),
      null,
      { timeout: 30000 }
    );
    return [context, page];
  }

  const surface = (page: Page): Promise<Surface> =>
    page.evaluate(() => {
      const overview = document.getElementById('mobileOverview')!;
      const rail = document.getElementById('homeSessions')!;
      return {
        welcome: document.getElementById('welcomeOverlay')!.classList.contains('visible'),
        overview: !overview.hidden && overview.classList.contains('visible'),
        rail: !rail.hidden,
      };
    });

  /** Resize, then wait until the surface settles on what that width should show. */
  async function resizeTo(page: Page, width: number, height: number, expected: Surface) {
    await page.setViewportSize({ width, height });
    await expect
      .poll(() => surface(page), { timeout: 5000, message: `surface at ${width}x${height}` })
      .toEqual(expected);
  }

  const PHONE: Surface = { welcome: false, overview: true, rail: false };
  // Unfolded foldables / tablets (600-1179px) show the welcome screen WITH the
  // responsive Open Tabs list (stacked <=859px, 2-column 860-1179px) so live
  // sessions never vanish across a fold/unfold.
  const WIDE: Surface = { welcome: true, overview: false, rail: true };

  it('keeps the home row and tab animated until background work really finishes', async () => {
    const [context, page] = await open(1440, 900);
    try {
      const id = await page.evaluate(() => {
        const app = (window as any).app;
        const session = app.sessions.values().next().value;
        session.status = 'idle';
        session.watching = '1 background terminal';
        session.taskStats = { running: 1, total: 1 };
        app.pendingHooks.set(session.id, new Set(['idle_prompt']));
        app.renderSessionTabs({ immediate: true });
        app.renderHomeSessions();
        return session.id;
      });
      const tab = page.locator(`.session-tab[data-id="${id}"]`);
      expect(await tab.evaluate((el) => el.classList.contains('tab-working'))).toBe(true);
      expect(await tab.evaluate((el) => getComputedStyle(el).animationName)).toBe('tab-working-pulse');
      expect(await page.locator('.home-sessions-row--working').count()).toBe(1);
      // Other state consumers and the stored backend state keep their existing behavior.
      expect(await page.evaluate((id) => {
        const app = (window as any).app;
        return [app.sessions.get(id).status, app._mobileOverviewState(app.sessions.get(id), app.pendingHooks.get(id))];
      }, id)).toEqual(['idle', 'waiting']);
      await page.evaluate((id) => {
        const app = (window as any).app;
        const session = app.sessions.get(id);
        session.watching = '';
        session.taskStats.running = 0;
        app.pendingHooks.delete(id);
        app.renderSessionTabs({ immediate: true });
        app.renderHomeSessions();
      }, id);
      expect(await tab.evaluate((el) => el.classList.contains('tab-working'))).toBe(false);
      expect(await tab.evaluate((el) => getComputedStyle(el).animationName)).not.toContain('tab-working-pulse');
      expect(await page.locator('.home-sessions-row--idle').count()).toBe(1);
      // A new activity also reaches the existing tab without rebuilding the strip.
      await page.evaluate((id) => {
        const app = (window as any).app;
        app.handleBashToolsUpdate(id, [{ id: 'fixture-test', status: 'running' }]);
        app.renderSessionTabs({ immediate: true });
        app.renderHomeSessions();
      }, id);
      expect(await tab.evaluate((el) => el.classList.contains('tab-working'))).toBe(true);
      expect(await page.locator('.home-sessions-row--working').count()).toBe(1);
      await page.emulateMedia({ reducedMotion: 'reduce' });
      expect(await tab.evaluate((el) => getComputedStyle(el).animationName)).toBe('none');
    } finally { await context.close(); }
  });

  /** Verify #homeSessions is rendered with non-zero size and does not overlap .welcome-content. */
  async function assertHomeSessionsNoOverlap(page: Page, label: string) {
    const boxes = await page.evaluate(() => {
      const rail = document.querySelector('#homeSessions .home-sessions-list--left')!.getBoundingClientRect();
      const content = document.querySelector('#welcomeOverlay .welcome-content')!.getBoundingClientRect();
      return {
        rail: { left: rail.left, right: rail.right, top: rail.top, bottom: rail.bottom, w: rail.width, h: rail.height },
        content: {
          left: content.left,
          right: content.right,
          top: content.top,
          bottom: content.bottom,
          w: content.width,
          h: content.height,
        },
      };
    });
    expect(boxes.rail.w, `${label}: rail width`).toBeGreaterThan(200);
    expect(boxes.rail.h, `${label}: rail height`).toBeGreaterThan(40);
    const overlapsX = boxes.rail.left < boxes.content.right - 1 && boxes.rail.right > boxes.content.left + 1;
    const overlapsY = boxes.rail.top < boxes.content.bottom - 1 && boxes.rail.bottom > boxes.content.top + 1;
    expect(overlapsX && overlapsY, `${label}: rail overlaps welcome-content ${JSON.stringify(boxes)}`).toBe(false);
  }

  it('loaded wide: folding to phone width shows the phone overview, unfolding keeps live sessions visible at every width', async () => {
    const [context, page] = await open(1440, 900);
    try {
      expect(await surface(page)).toEqual(WIDE);
      await assertHomeSessionsNoOverlap(page, '1440px');
      await resizeTo(page, 1124, 900, WIDE);
      await assertHomeSessionsNoOverlap(page, '1124px (Find N5 unfolded)');
      await resizeTo(page, 860, 900, WIDE);
      await assertHomeSessionsNoOverlap(page, '860px (2-col floor)');
      await resizeTo(page, 768, 900, WIDE);
      await assertHomeSessionsNoOverlap(page, '768px (tablet stacked)');
      await resizeTo(page, 626, 900, WIDE);
      await assertHomeSessionsNoOverlap(page, '626px (Duo unfolded)');
      await resizeTo(page, 600, 900, WIDE);
      await assertHomeSessionsNoOverlap(page, '600px (stacked floor)');
      await resizeTo(page, 599, 900, PHONE);
      await resizeTo(page, 390, 844, PHONE);
      await resizeTo(page, 600, 900, WIDE);
      await resizeTo(page, 767, 900, WIDE);
      await resizeTo(page, 768, 900, WIDE);
      await resizeTo(page, 1124, 900, WIDE);
      await resizeTo(page, 1440, 900, WIDE);
      // A straight fold, the way a real device changes posture, in one step.
      await resizeTo(page, 390, 844, PHONE);
    } finally {
      await context.close();
    }
  }, 60000);

  it('loaded narrow: unfolding keeps live sessions visible from 600px to desktop, folding brings the overview back', async () => {
    const [context, page] = await open(390, 844);
    try {
      expect(await surface(page)).toEqual(PHONE);
      await resizeTo(page, 599, 844, PHONE);
      await resizeTo(page, 600, 844, WIDE);
      await assertHomeSessionsNoOverlap(page, 'narrow->600px');
      await resizeTo(page, 767, 844, WIDE);
      await resizeTo(page, 768, 844, WIDE);
      await resizeTo(page, 1124, 900, WIDE);
      await assertHomeSessionsNoOverlap(page, 'narrow->1124px');
      await resizeTo(page, 1440, 900, WIDE);
      await resizeTo(page, 768, 900, WIDE);
      await resizeTo(page, 767, 900, WIDE);
      await resizeTo(page, 600, 900, WIDE);
      await resizeTo(page, 599, 900, PHONE);
    } finally {
      await context.close();
    }
  }, 60000);

  it('a height-only resize (the on-screen keyboard) does not re-decide the home surface', async () => {
    const [context, page] = await open(1440, 900);
    try {
      await resizeTo(page, 390, 844, PHONE);
      await page.evaluate(() => {
        const app = (window as any).app;
        app.__showWelcomeCalls = 0;
        const original = app.showWelcome;
        app.showWelcome = function (...args: unknown[]) {
          app.__showWelcomeCalls++;
          return original.apply(this, args);
        };
      });
      await page.setViewportSize({ width: 390, height: 480 });
      await page.waitForTimeout(400);
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(400);
      expect(await surface(page)).toEqual(PHONE);
      expect(await page.evaluate(() => (window as any).app.__showWelcomeCalls)).toBe(0);
    } finally {
      await context.close();
    }
  }, 60000);

  it('fills the left rail before using the right gutter and returns to one list on narrow screens', async () => {
    const baseUrl = `http://localhost:${server.boundPort}`;
    for (let index = 1; index <= 7; index++) {
      const response = await fetch(`${baseUrl}/api/sessions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          workingDir: workDir,
          name: index % 3 ? `Agent ${index}` : `Agent ${index} with a long name that wraps on a small tablet`,
        }),
      });
      expect(response.ok).toBe(true);
    }

    const [context, page] = await open(1440, 1120);
    try {
      const left = page.locator('.home-sessions-list--left');
      const right = page.locator('.home-sessions-list--right');
      const cards = page.locator('#homeSessions [data-hs-session]');
      await expect.poll(() => cards.count()).toBe(8);
      const labels = () => cards.evaluateAll((rows) => rows.map((row) => ({
        id: (row as HTMLElement).dataset.hsSession,
        number: row.querySelector('.home-sessions-number')?.textContent,
      })));
      const original = await labels();
      expect(await right.isVisible()).toBe(false);

      for (const width of [1440, 1280]) {
        await page.setViewportSize({ width, height: 520 });
        await right.waitFor({ state: 'visible' });
        await expect.poll(() => left.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1);
        const geometry = await page.evaluate(() => {
          const left = document.querySelector<HTMLElement>('.home-sessions-list--left')!;
          const right = document.querySelector<HTMLElement>('.home-sessions-list--right')!;
          const content = document.querySelector('.welcome-content')!.getBoundingClientRect();
          const first = right.firstElementChild!.getBoundingClientRect();
          const last = left.lastElementChild!.getBoundingClientRect();
          const leftRect = left.getBoundingClientRect();
          const { paddingBottom, rowGap, scrollbarWidth } = getComputedStyle(left);
          return {
            unusedHeight: leftRect.bottom - parseFloat(paddingBottom) - last.bottom,
            nextHeight: first.height + parseFloat(rowGap),
            contentInGutter: leftRect.right > content.left + 1 || right.getBoundingClientRect().left < content.right - 1,
            scrollbarWidth,
            leftRight: leftRect.right,
            rightLeft: right.getBoundingClientRect().left,
            contentLeft: content.left,
            contentRight: content.right,
          };
        });
        expect(geometry.unusedHeight).toBeLessThan(geometry.nextHeight);
        expect(geometry.contentInGutter, JSON.stringify(geometry)).toBe(false);
        expect(geometry.scrollbarWidth).toBe('none');
        expect(await labels()).toEqual(original);
      }

      await page.setViewportSize({ width: 1440, height: 290 });
      await expect.poll(() => right.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(1);
      expect(await right.evaluate((el) => getComputedStyle(el).scrollbarWidth)).toBe('none');
      await expect.poll(async () => {
        await right.hover();
        await page.mouse.wheel(0, 300);
        return right.evaluate((el) => el.scrollTop);
      }, { timeout: 5000 }).toBeGreaterThan(0);

      for (const width of [1124, 768, 600]) {
        await resizeTo(page, width, 520, WIDE);
        await expect.poll(() => left.locator('[data-hs-session]').count()).toBe(8);
        expect(await right.isVisible()).toBe(false);
        expect(await labels()).toEqual(original);
        await assertHomeSessionsNoOverlap(page, `${width}px with eight sessions`);
      }

      await page.setViewportSize({ width: 1440, height: 1120 });
      await right.waitFor({ state: 'hidden', timeout: 5000 });
      expect(await left.locator('[data-hs-session]').count()).toBe(8);

      await resizeTo(page, 390, 844, PHONE);
      const phoneRows = page.locator('#mobileOverview [data-mo-session]');
      await expect.poll(() => phoneRows.count()).toBe(8);
      const rects = await phoneRows.evaluateAll((rows) => rows.map((row) => {
        const { x, top } = row.getBoundingClientRect();
        return { x, top };
      }));
      expect(new Set(rects.map(({ x }) => x)).size).toBe(1);
      expect(rects.map(({ top }) => top)).toEqual(rects.map(({ top }) => top).sort((a, b) => a - b));

      await resizeTo(page, 1440, 520, WIDE);
      const overflowCard = right.locator('[data-hs-session]').first();
      const selected = await overflowCard.getAttribute('data-hs-session');
      await overflowCard.click();
      await expect.poll(() => page.evaluate(() => (window as any).app.activeSessionId)).toBe(selected);
    } finally {
      await context.close();
    }
  });
});
