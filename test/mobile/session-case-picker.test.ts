import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getCasesDir } from '../../src/config/cases-dir.js';
import type { WebServer } from '../../src/web/server.js';
import { REPRESENTATIVE_DEVICES } from './devices.js';
import { closeAllBrowsers, createDeviceContext } from './helpers/browser.js';
import { createTestServer, stopTestServer } from './helpers/server.js';

describe('Session case picker on a phone', () => {
  let server: WebServer;

  beforeAll(async () => {
    for (const dir of ['alpha', 'beta/subfolder', 'gamma']) {
      await mkdir(join(getCasesDir(), dir), { recursive: true });
    }
    server = await createTestServer();
  });

  afterAll(async () => {
    await closeAllBrowsers();
    await stopTestServer(server);
  });

  it('follows the restored and selected sessions while allowing a case to be picked for a new launch', async () => {
    const url = `http://localhost:${server.boundPort}`;
    const context = await createDeviceContext(REPRESENTATIVE_DEVICES['standard-phone']);
    const sessionIds: string[] = [];
    const releaseCaseList = Promise.withResolvers<void>();
    try {
      for (const dir of ['alpha', 'beta/subfolder']) {
        const response = await context.request.post(`${url}/api/sessions`, {
          data: { mode: 'shell', name: `Notes ${sessionIds.length + 1}`, workingDir: join(getCasesDir(), dir) },
        });
        const data = await response.json();
        expect(data.success).toBe(true);
        sessionIds.push(data.data.session.id);
      }
      const settings = await context.request.put(`${url}/api/settings`, { data: { lastUsedCase: 'beta' } });
      expect(settings.ok()).toBe(true);
      const [alpha, beta] = sessionIds;
      const page = await context.newPage();
      await page.addInitScript((id) => localStorage.setItem('codeman-active-session', id), alpha);
      await page.route('**/sw.js*', (route) => route.abort());
      await page.route('**/api/sessions/*/shell', (route) => route.fulfill({ json: { success: true } }));
      await page.route(
        (requestUrl) => requestUrl.pathname === '/api/cases',
        async (route) => {
          await releaseCaseList.promise;
          await route.continue();
        }
      );
      const savedPicks: string[] = [];
      await page.route(
        (requestUrl) => requestUrl.pathname === '/api/settings',
        async (route) => {
          if (route.request().method() === 'PUT') {
            const picked = route.request().postDataJSON()?.lastUsedCase;
            if (typeof picked === 'string') savedPicks.push(picked);
          }
          await route.continue();
        }
      );

      await page.goto(url, { waitUntil: 'domcontentloaded' });
      const tab = (id: string) => page.locator(`#sessionTabs .session-tab[data-id="${id}"]`);
      const selectedCase = page.locator('#quickStartCase');
      const mobileLabel = page.locator('#mobileCaseName');
      await page.locator(`#sessionTabs .session-tab.active[data-id="${alpha}"]`).waitFor();
      releaseCaseList.resolve();
      await expect.poll(() => mobileLabel.innerText()).toBe('alpha');

      await page.locator('.btn-case-mobile').tap();
      await page.locator('#mobileCaseList .mobile-case-item').filter({ hasText: 'gamma' }).tap();
      expect(await selectedCase.inputValue()).toBe('gamma');
      expect(await tab(alpha).getAttribute('aria-selected')).toBe('true');
      await page.evaluate(() => {
        const { app } = window as Window & { app: { loadQuickStartCases: () => Promise<void> } };
        return app.loadQuickStartCases();
      });
      expect(await selectedCase.inputValue()).toBe('gamma');

      await tab(beta).tap();
      await expect.poll(() => mobileLabel.innerText()).toBe('beta');
      expect(await page.locator('#quickStartCaseSearch').inputValue()).toBe('beta');
      expect(await page.locator('#dirInput').inputValue()).toBe(join(getCasesDir(), 'beta'));

      await tab(alpha).tap();
      await expect.poll(() => mobileLabel.innerText()).toBe('alpha');
      expect(await selectedCase.inputValue()).toBe('alpha');
      await expect.poll(() => savedPicks).toEqual(['gamma']);
    } finally {
      releaseCaseList.resolve();
      await Promise.all(sessionIds.map((id) => context.request.delete(`${url}/api/sessions/${id}`)));
      await context.close();
    }
  });
});
