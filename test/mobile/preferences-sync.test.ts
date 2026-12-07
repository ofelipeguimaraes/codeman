import { afterAll, beforeAll, expect, it } from 'vitest';
import type { WebServer } from '../../src/web/server.js';
import { REPRESENTATIVE_DEVICES } from './devices.js';
import { closeAllBrowsers, createDeviceContext, getBrowser } from './helpers/browser.js';
import { createTestServer, stopTestServer } from './helpers/server.js';

let server: WebServer;
let url: string;

beforeAll(async () => {
  server = await createTestServer();
  url = `http://localhost:${server.boundPort}`;
});

afterAll(async () => {
  await closeAllBrowsers();
  await stopTestServer(server);
});

it('restores a saved session, appearance and Git settings on another device', async () => {
  const desktop = await (await getBrowser()).newContext({ colorScheme: 'dark' });
  const phone = await createDeviceContext(REPRESENTATIVE_DEVICES['standard-phone'], 'chromium');
  try {
    const response = await desktop.request.post(`${url}/api/sessions`, {
      data: { mode: 'claude', name: 'Shared preferences test' },
    });
    const { data } = await response.json();
    const id = data.session.id as string;

    const first = await desktop.newPage();
    await first.route('**/sw.js*', (route) => route.abort());
    await first.route('**/api/sessions/*/interactive', (route) => route.fulfill({ json: { success: true } }));
    await first.goto(url, { waitUntil: 'domcontentloaded' });
    await first.locator('.session-tab').filter({ hasText: 'Shared preferences test' }).waitFor();
    const selection = first.waitForResponse((response) =>
      response.url().endsWith('/api/settings/preferences') && response.request().postDataJSON().activeSessionId === id
    );
    await first.evaluate(`void app.selectSession(${JSON.stringify(id)})`);
    expect((await selection).ok()).toBe(true);

    await first.evaluate('app.openAppSettings()');
    const slogan = first.locator('#appSettingsShowWelcomeSlogan');
    expect(await slogan.isChecked()).toBe(true);
    await slogan.evaluate((checkbox: HTMLInputElement) => { checkbox.checked = false; });
    const phoneOverview = first.locator('#appSettingsMobileOverview');
    expect(await phoneOverview.isChecked()).toBe(true);
    // Hidden form controls must not overwrite preferences on the other device.
    await phoneOverview.evaluate((checkbox: HTMLInputElement) => { checkbox.checked = false; });
    await first.evaluate(() => {
      for (const [id, value] of Object.entries({
        appSettingsSkin: 'chatgpt-like',
        appSettingsLanguage: 'pt-BR',
        appSettingsHeaderBrand: 'favicon',
        appSettingsGitStatusMaxRepos: '17',
      })) {
        (document.getElementById(id) as HTMLInputElement | HTMLSelectElement).value = value;
      }
      for (const id of ['appSettingsShowCaseGit', 'appSettingsShowGitStatus']) {
        (document.getElementById(id) as HTMLInputElement).checked = true;
      }
      (document.getElementById('appSettingsGitStatusTree') as HTMLInputElement).checked = false;
    });
    const saved = first.waitForResponse((response) =>
      response.url().endsWith('/api/settings/preferences') &&
      response.request().postDataJSON().settings?.skin === 'chatgpt-like'
    );
    await first.evaluate('app.saveAppSettings()');
    const savedResponse = await saved;
    expect(savedResponse.ok()).toBe(true);
    expect(savedResponse.request().postDataJSON().settings).not.toHaveProperty('mobileOverviewEnabled');
    await first.close();

    const second = await phone.newPage();
    await second.emulateMedia({ colorScheme: 'dark' });
    await second.route('**/sw.js*', (route) => route.abort());
    await second.route('**/api/sessions/*/interactive', (route) => route.fulfill({ json: { success: true } }));
    // A previous visit on this phone had different preferences.
    await second.addInitScript(() => {
      localStorage.setItem('codeman:skin', 'paper-gray');
      localStorage.setItem('codeman-app-settings-mobile', JSON.stringify({ skin: 'paper-gray', language: 'en' }));
    });
    await second.goto(url, { waitUntil: 'domcontentloaded' });
    await expect.poll(() => second.evaluate('app.activeSessionId')).toBe(id);
    expect(await second.locator('html').getAttribute('lang')).toBe('pt-BR');
    expect(await second.locator('html').getAttribute('data-skin')).toBe('chatgpt-like-dark');
    expect(await second.locator('html').getAttribute('data-header-brand')).toBe('favicon');
    expect(await second.evaluate('app.loadAppSettingsFromStorage()')).toMatchObject({
      showWelcomeSlogan: false,
      showCaseGit: true,
      showGitStatus: true,
      gitStatusTree: false,
      gitStatusMaxRepos: 17,
    });
    expect(await second.locator('#appSettingsHeaderBrand option[value="favicon"]').textContent()).toBe('Ícone');
    expect(await second.locator('#welcomeSlogan').getAttribute('hidden')).toBe('');
    expect(await second.locator('#caseGitChipMobile').evaluate((chip) => {
      chip.hidden = false;
      const badge = document.createElement('span');
      badge.className = 'case-git-count';
      badge.textContent = '2';
      chip.append(badge);
      const { color, backgroundColor } = getComputedStyle(badge);
      return { color, backgroundColor };
    })).toEqual({ color: 'rgb(13, 13, 13)', backgroundColor: 'rgb(236, 236, 236)' });

    await second.evaluate('app.goHome()');
    const row = second.locator('#mobileOverview [data-mo-action="session"]').filter({ hasText: 'Shared preferences test' });
    await row.waitFor();
    await row.click();
    await expect.poll(() => second.evaluate('app.activeSessionId')).toBe(id);
  } finally {
    await desktop.close();
    await phone.close();
  }
}, 60_000);
