/** Case Git previews stay pinned on both mouse and touch. Uses an ephemeral test server. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { WebServer } from '../../src/web/server.js';
import { REPRESENTATIVE_DEVICES } from './devices.js';
import { closeAllBrowsers, createDeviceContext, getBrowser } from './helpers/browser.js';
import { createTestServer, stopTestServer } from './helpers/server.js';

describe('Case Git previews', () => {
  let server: WebServer;

  beforeAll(async () => {
    server = await createTestServer();
  });

  afterAll(async () => {
    await closeAllBrowsers();
    await stopTestServer(server);
  });

  it.each([
    ['desktop', 'chatgpt-like', 'light'],
    ['phone', 'chatgpt-like', 'light'],
    ['desktop', 'gemini-like', 'light'],
    ['phone', 'gemini-like', 'dark'],
  ] as const)('previews and pins repository summaries on %s with %s (%s)', async (device, skin, colorScheme) => {
    const phone = device === 'phone';
    const context = phone
      ? await createDeviceContext(REPRESENTATIVE_DEVICES['standard-phone'], 'chromium')
      : await (await getBrowser()).newContext({ viewport: { width: 1440, height: 900 } });
    try {
      const page = await context.newPage();
      await page.emulateMedia({ colorScheme });
      const summary = {
        repo: true,
        branch: 'main',
        upstream: 'origin/main',
        changes: 6,
        ahead: 1,
        behind: 1,
        worktrees: 1,
      };
      await page.route('**/api/cases/preview-fixture/git-summary', (route) =>
        route.fulfill({ json: { success: true, data: summary } })
      );
      await page.route('**/api/cases/preview-fixture/git-info', (route) =>
        route.fulfill({
          json: {
            success: true,
            data: {
              ...summary,
              changedFiles: ['src/example.ts', 'second.ts', 'third.ts', 'fourth.ts'],
              outgoingCommits: [{ subject: 'Local commit', hash: 'abc1234' }],
              incomingCommits: [{ subject: 'Remote commit', hash: 'def5678' }],
              worktreeList: [{ branch: 'feature/demo', path: '/Users/test/demo' }],
              activity: Array.from({ length: 6 }, (_, i) => ({
                t: Math.floor(Date.now() / 1000),
                a: 'Ada',
                s: `Activity ${i + 1}`,
              })),
            },
          },
        })
      );
      await page.goto(`http://localhost:${server.boundPort}`, { waitUntil: 'domcontentloaded' });
      await page.locator('body.app-loaded').waitFor();
      await page.evaluate(`(async () => {
        app.saveAppSettingsToStorage({ ...app.loadAppSettingsFromStorage(), skin: ${JSON.stringify(skin)}, language: 'en', showCaseGit: true });
        app.applySkin();
        app.applyLocalization();
        app.cases = [{ name: 'preview-fixture' }];
        const picker = document.getElementById('quickStartCase');
        picker.append(new Option('preview-fixture', 'preview-fixture', true, true));
        await app.refreshCaseGitChip();
      })()`);
      expect(await page.locator('html').getAttribute('data-skin')).toBe(`${skin}-${colorScheme}`);
      const chip = page.locator(phone ? '#caseGitChipMobile' : '#caseGitChip');
      expect(await chip.isVisible()).toBe(true);
      expect(await chip.getAttribute('aria-label')).toContain('Git: main, 6 not committed');
      if (phone) {
        const count = chip.locator('.case-git-count');
        expect(await count.textContent()).toBe('1');
        expect(await count.isVisible()).toBe(true);
        if (skin === 'gemini-like') {
          expect(await count.evaluate((badge) => getComputedStyle(badge).color)).toBe('rgb(24, 33, 58)');
        }
      } else {
        expect(await chip.locator('.case-git-branch').isVisible()).toBe(true);
        expect(await chip.locator('.case-git-branch').textContent()).toBe('main');
      }
      await chip.click();
      const tip = page.locator('#caseGitPreview');
      const title = page.locator('#caseGitModalTitle');
      const activity = page.locator('.cg-heat-cell.is-today');
      if (!phone) {
        await activity.hover();
        await tip.getByText('Activity 1', { exact: true }).waitFor();
        await title.hover();
        expect(await tip.isVisible()).toBe(false);
      }
      await (phone ? activity.tap() : activity.click());
      expect(await tip.getByText('+2 more', { exact: true }).isVisible()).toBe(true);
      if (!phone) {
        await title.hover();
        expect(await tip.getByText('Activity 1', { exact: true }).isVisible()).toBe(true);
      }
      await (phone ? title.tap() : title.click());
      expect(await tip.isVisible()).toBe(false);

      for (const [selector, text] of [
        ['.cg-stat--dirty', 'example.ts'],
        ['.cg-stat--ahead', 'Local commit'],
        ['.cg-stat--behind', 'Remote commit'],
        ['.cg-stat--tree', 'feature/demo'],
        ['.cg-alert--dirty', 'example.ts'],
        ['.cg-alert--ahead', 'Local commit'],
        ['.cg-alert--behind', 'Remote commit'],
      ]) {
        const trigger = page.locator(selector);
        if (!phone) {
          await trigger.hover();
          await tip.getByText(text, { exact: true }).waitFor();
          expect(await tip.evaluate((node) => node.classList.contains('is-pinned'))).toBe(false);
        }
        await (phone ? trigger.tap() : trigger.click());
        await tip.getByText(text, { exact: true }).waitFor();
        expect(await tip.evaluate((node) => node.classList.contains('is-pinned'))).toBe(true);
        const frame = await page.locator('.case-git-modal').boundingBox();
        const bounds = await tip.boundingBox();
        expect(bounds!.x).toBeGreaterThanOrEqual(frame!.x);
        expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(frame!.x + frame!.width);
        await (phone ? title.tap() : title.click());
        expect(await tip.isVisible()).toBe(false);
      }
    } finally {
      await context.close();
    }
  });
});
