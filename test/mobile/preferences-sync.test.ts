import { afterAll, beforeAll, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WebServer } from '../../src/web/server.js';
import { REPRESENTATIVE_DEVICES } from './devices.js';
import { closeAllBrowsers, createDeviceContext, getBrowser } from './helpers/browser.js';
import { createTestServer, stopTestServer } from './helpers/server.js';

let server: WebServer;
let url: string;
let workDir: string;

beforeAll(async () => {
  workDir = await mkdtemp(join(tmpdir(), 'codeman-preferences-'));
  server = await createTestServer();
  url = `http://localhost:${server.boundPort}`;
});

afterAll(async () => {
  await closeAllBrowsers();
  await stopTestServer(server);
  await rm(workDir, { recursive: true, force: true });
});

it('hides the session options gear by default and syncs the switch across devices', async () => {
  const desktop = await (await getBrowser()).newContext();
  const phone = await createDeviceContext(REPRESENTATIVE_DEVICES['standard-phone'], 'chromium');
  let sessionId: string | undefined;
  try {
    const created = await desktop.request.post(`${url}/api/sessions`, {
      data: { mode: 'shell', name: 'Session options sync', workingDir: workDir },
    });
    expect(created.ok()).toBe(true);
    sessionId = (await created.json()).data.session.id;
    const sessionUrl = `${url}/#session=${sessionId}`;
    const gear = `.session-tab.active[data-id="${sessionId}"] .tab-gear`;
    const first = await desktop.newPage();
    const second = await phone.newPage();
    for (const page of [first, second]) {
      await page.route('**/sw.js*', (route) => route.abort());
      await page.route('**/api/sessions/*/shell', (route) => route.fulfill({ json: { success: true } }));
    }
    await first.goto(sessionUrl, { waitUntil: 'domcontentloaded' });
    await first.locator(`.session-tab.active[data-id="${sessionId}"]`).waitFor();
    expect(await first.locator(gear).count()).toBe(1);
    expect(await first.locator(gear).isVisible()).toBe(false);

    await first.evaluate('app.openAppSettings()');
    const checkbox = first.locator('#appSettingsShowSessionTabSettingsButton');
    expect(await checkbox.isChecked()).toBe(false);
    await checkbox.evaluate((input: HTMLInputElement) => { input.checked = true; });
    const saved = first.waitForResponse((response) =>
      response.url().endsWith('/api/settings') && response.request().postDataJSON()?.showSessionTabSettingsButton === true
    );
    await first.evaluate('app.saveAppSettings()');
    expect((await saved).ok()).toBe(true);
    expect(await first.locator(gear).isVisible()).toBe(true);
    await first.locator(gear).click();
    expect(await first.locator('#sessionOptionsModal.active').isVisible()).toBe(true);

    await second.goto(sessionUrl, { waitUntil: 'domcontentloaded' });
    await second.locator(gear).waitFor();
    await second.evaluate('app.openAppSettings()');
    const secondCheckbox = second.locator('#appSettingsShowSessionTabSettingsButton');
    expect(await secondCheckbox.isChecked()).toBe(true);
    await secondCheckbox.evaluate((input: HTMLInputElement) => { input.checked = false; });
    await second.evaluate('app.saveAppSettings()');
    expect(await second.locator(gear).isVisible()).toBe(false);
    await first.reload({ waitUntil: 'domcontentloaded' });
    await first.locator(`.session-tab.active[data-id="${sessionId}"]`).waitFor();
    expect(await first.locator(gear).isVisible()).toBe(false);
  } finally {
    if (sessionId) await desktop.request.delete(`${url}/api/sessions/${sessionId}`);
    await desktop.close();
    await phone.close();
  }
});

it('migrates the saved session switch icon and shares later changes across devices', async () => {
  const desktop = await (await getBrowser()).newContext();
  const phone = await createDeviceContext(REPRESENTATIVE_DEVICES['standard-phone'], 'chromium');
  try {
    const first = await desktop.newPage();
    await first.route('**/sw.js*', (route) => route.abort());
    await first.addInitScript(() => localStorage.setItem('codeman:switchLoader', 'code'));
    const seed = first.waitForResponse((response) =>
      response.url().endsWith('/api/settings/preferences') &&
      response.request().postDataJSON()?.animations?.switchLoader === 'code'
    );
    await first.goto(url, { waitUntil: 'domcontentloaded' });
    expect((await seed).ok()).toBe(true);

    const second = await phone.newPage();
    await second.route('**/sw.js*', (route) => route.abort());
    await second.addInitScript(() => localStorage.setItem('codeman:switchLoader', 'classic'));
    await second.goto(url, { waitUntil: 'domcontentloaded' });
    expect(await second.evaluate('app._switchLoaderKind()')).toBe('code');

    await second.evaluate('app.openAppSettings()');
    const picker = second.locator('#appSettingsSwitchLoader');
    expect(await picker.locator('[aria-checked="true"]').getAttribute('data-kind')).toBe('code');
    const saved = second.waitForResponse((response) =>
      response.url().endsWith('/api/settings/preferences') &&
      response.request().postDataJSON()?.animations?.switchLoader === 'eyes'
    );
    const eyes = picker.locator('button[data-kind="eyes"]');
    await eyes.evaluate((button: HTMLButtonElement) => button.click());
    expect((await saved).ok()).toBe(true);

    await first.reload({ waitUntil: 'domcontentloaded' });
    expect(await first.evaluate('app._switchLoaderKind()')).toBe('eyes');
  } finally {
    await desktop.close();
    await phone.close();
  }
});

it('restores a saved session, appearance and Git settings on another device', async () => {
  const desktop = await (await getBrowser()).newContext({ colorScheme: 'dark' });
  const phone = await createDeviceContext(REPRESENTATIVE_DEVICES['standard-phone'], 'chromium');
  try {
    const response = await desktop.request.post(`${url}/api/sessions`, {
      data: { mode: 'claude', name: 'Shared preferences test', workingDir: workDir },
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
    await first.locator('#appSettingsShowRunMenuWeb').evaluate((checkbox: HTMLInputElement) => { checkbox.checked = false; });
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
      showRunMenuWeb: false,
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
    const mobileRunMenu = second.locator('#mobileOverview [data-mo-action="run-menu"]');
    await mobileRunMenu.click();
    await second.locator('#mobileOverview [data-mo-action="run-mode"]').first().waitFor();
    expect(await second.locator('#mobileOverview .run-mode-web-part').count()).toBeGreaterThan(0);
    expect(await second.locator('#mobileOverview .run-mode-web-part:visible').count()).toBe(0);
    await mobileRunMenu.click();
    const row = second.locator('#mobileOverview [data-mo-action="session"]').filter({ hasText: 'Shared preferences test' });
    await row.waitFor();
    await row.click();
    await expect.poll(() => second.evaluate('app.activeSessionId')).toBe(id);
  } finally {
    await desktop.close();
    await phone.close();
  }
}, 60_000);

it('saves the Gemini appearance and follows light and dark mode across devices', async () => {
  const browser = await getBrowser();
  const desktop = await browser.newContext({ colorScheme: 'light', serviceWorkers: 'block' });
  const phone = await createDeviceContext(REPRESENTATIVE_DEVICES['standard-phone'], 'webkit');
  try {
    const page = await desktop.newPage();
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await page.locator('body.app-loaded').waitFor();
    await page.evaluate('app.openAppSettings()');
    const picker = page.locator('#appSettingsSkin');
    expect(await picker.locator('optgroup[label="Inspired by"] option[value="gemini-like"]').textContent()).toBe('Gemini');
    await picker.evaluate((select: HTMLSelectElement) => (select.value = 'gemini-like'));
    const saved = page.waitForResponse((response) =>
      response.url().endsWith('/api/settings/preferences') &&
      response.request().postDataJSON()?.settings?.skin === 'gemini-like'
    );
    await page.evaluate('app.saveAppSettings()');
    expect((await saved).ok()).toBe(true);
    const skin = (target: typeof page) => target.locator('html').getAttribute('data-skin');
    expect(await skin(page)).toBe('gemini-like-light');
    await page.emulateMedia({ colorScheme: 'dark' });
    await expect.poll(() => skin(page)).toBe('gemini-like-dark');

    const mobile = await phone.newPage();
    await mobile.emulateMedia({ colorScheme: 'light' });
    await mobile.route('**/sw.js*', (route) => route.abort());
    await mobile.goto(url, { waitUntil: 'domcontentloaded' });
    await mobile.locator('body.app-loaded').waitFor();
    expect(await skin(mobile)).toBe('gemini-like-light');
    expect(await mobile.evaluate('app.loadAppSettingsFromStorage().skin')).toBe('gemini-like');
  } finally {
    await desktop.close();
    await phone.close();
  }
});

it('groups dashboard cards without changing the header and restores the view in a fresh browser', async () => {
  const browser = await getBrowser();
  const first = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
  const second = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
  const phone = await createDeviceContext(REPRESENTATIVE_DEVICES['standard-phone'], 'chromium');
  try {
    const createSession = async (name: string) => {
      const response = await first.request.post(`${url}/api/sessions`, { data: { mode: 'shell', name, workingDir: workDir } });
      expect(response.ok()).toBe(true);
      return (await response.json()).data.session.id as string;
    };
    const grouped = await createSession('Grouped dashboard tab');
    const ungrouped = await createSession('Ungrouped dashboard tab');
    const other = await createSession('Other group tab');
    const { data: { layout } } = await (await first.request.get(`${url}/api/tab-layout`)).json();
    const updated = await first.request.put(`${url}/api/tab-layout`, {
      data: {
        baseVersion: layout.version,
        layout: {
          ...layout,
          groups: [{ id: 'core', name: 'Core', refs: [{ kind: 'session', id: grouped }] }, { id: 'other', name: 'Other', refs: [{ kind: 'session', id: other }] }],
          ungrouped: layout.ungrouped.filter((ref: { id: string }) => ref.id !== grouped && ref.id !== other),
        },
      },
    });
    expect(updated.ok()).toBe(true);

    const page = await first.newPage();
    await page.route('**/api/sessions/*/interactive', (route) => route.fulfill({ json: { success: true } }));
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await page.locator('[data-tab-group-header="core"]').waitFor();
    await page.evaluate('app.goHome()');
    const view = page.locator('#welcomeTabView');
    for (const showSlogan of [false, true]) {
      const gaps = await view.evaluate((controls, showSlogan) => {
        const slogan = document.querySelector<HTMLElement>('#welcomeSlogan')!;
        const wasHidden = slogan.hidden;
        slogan.hidden = !showSlogan;
        const heading = showSlogan ? slogan : document.querySelector('.welcome-title')!;
        const launch = document.querySelector('#welcomeLocalModelBtn:not([hidden]), .welcome-primary')!;
        const bounds = controls.getBoundingClientRect();
        const gaps = [bounds.top - heading.getBoundingClientRect().bottom, launch.getBoundingClientRect().top - bounds.bottom];
        slogan.hidden = wasHidden;
        return gaps;
      }, showSlogan);
      expect(gaps[0]).toBeGreaterThan(0);
      expect(gaps[1]).toBeCloseTo(gaps[0], 1);
    }
    const groupMode = page.locator('[data-home-tab-view="groups"]');
    const sessionMode = page.locator('[data-home-tab-view="sessions"]');
    expect(await sessionMode.getAttribute('aria-pressed')).toBe('true');
    expect(await page.locator('#homeSessions .home-sessions-group').count()).toBe(0);
    const groupBadge = page.locator(`[data-hs-session="${grouped}"] .home-sessions-group-badge`);
    expect(await groupBadge.textContent()).toBe('Core');
    expect(await page.locator(`[data-hs-session="${ungrouped}"] .home-sessions-group-badge`).count()).toBe(0);

    const saved = page.waitForResponse((response) =>
      response.url().endsWith('/api/settings/preferences') &&
      response.request().postDataJSON()?.settings?.homeSessionView === 'groups'
    );
    await groupMode.click();
    expect((await saved).ok()).toBe(true);
    expect(await page.locator(`.home-sessions-group [data-hs-session="${grouped}"]`).count()).toBe(1);
    expect(await page.locator(`.home-sessions-group [data-hs-session="${ungrouped}"]`).count()).toBe(0);
    const header = page.locator('[data-tab-group-header="core"]');
    const otherHeader = page.locator('[data-tab-group-header="other"]');
    const card = page.locator('#homeSessions .home-sessions-group').filter({ hasText: 'Core' });
    const colorOf = (element: typeof header) => element.evaluate((el) => getComputedStyle(el).getPropertyValue('--tab-group-color').trim());
    expect(await colorOf(header)).toMatch(/^#[a-f0-9]{6}$/);
    expect(await colorOf(header)).toBe(await colorOf(card));
    expect(await colorOf(header)).not.toBe(await colorOf(otherHeader));
    expect(await header.evaluate((el) => getComputedStyle(el).backgroundColor))
      .not.toBe(await otherHeader.evaluate((el) => getComputedStyle(el).backgroundColor));

    const dialog = page.locator('#tabGroupColorDialog');
    const selectColor = async (color: string) => {
      await dialog.locator('input[type="color"]').fill(color);
      const savedColor = page.waitForResponse((response) =>
        response.url().endsWith('/api/tab-layout') && response.request().method() === 'PUT'
      );
      await dialog.locator('button[type="submit"]').click();
      expect((await savedColor).ok()).toBe(true);
      await expect.poll(() => colorOf(card)).toBe(color);
      expect(await colorOf(header)).toBe(color);
    };
    await card.locator('.home-sessions-group-color').click();
    await selectColor('#d14396');
    await header.click();
    await page.locator('.tab-header-group-menu').getByRole('menuitem', { name: /Change group color|Alterar cor do grupo/ }).click();
    await selectColor('#5879a2');

    const fresh = await second.newPage();
    await fresh.goto(url, { waitUntil: 'domcontentloaded' });
    await fresh.locator('.home-sessions-group-title').getByText('Core', { exact: true }).waitFor();
    expect(await fresh.locator('[data-home-tab-view="groups"]').getAttribute('aria-pressed')).toBe('true');
    expect(await colorOf(fresh.locator('#homeSessions .home-sessions-group').filter({ hasText: 'Core' }))).toBe('#5879a2');
    const mobile = await phone.newPage();
    await mobile.route('**/sw.js*', (route) => route.abort());
    await mobile.goto(url, { waitUntil: 'domcontentloaded' });
    const overview = mobile.locator('#mobileOverview');
    const groupedRow = overview.locator(`.home-sessions-group [data-mo-session="${grouped}"]`);
    await groupedRow.waitFor();
    const groupBounds = await groupedRow.evaluate((row) => {
      const group = row.closest('.home-sessions-group')!;
      const watching = document.createElement('span');
      watching.className = 'mobile-overview-pill mobile-overview-pill--watching';
      watching.textContent = 'acompanhando';
      row.lastElementChild!.before(watching);
      const pill = row.querySelector('.mobile-overview-pill')!;
      const status = pill.textContent;
      pill.textContent = 'trabalhando · 27m';
      const bounds = { group: group.getBoundingClientRect().right, row: row.getBoundingClientRect().right };
      pill.textContent = status;
      watching.remove();
      return bounds;
    });
    expect(groupBounds.row).toBeLessThan(groupBounds.group);
    expect(await overview.locator('.home-sessions-group-title').first().textContent()).toBe('Core');
    expect(await overview.locator(`.home-sessions-group [data-mo-session="${ungrouped}"]`).count()).toBe(0);
    expect(await overview.locator(`.mobile-overview-section > [data-mo-session="${ungrouped}"]`).count()).toBe(1);
    const mobileView = overview.locator('.mobile-overview-section-header');
    expect(await mobileView.locator('[data-home-tab-view="groups"]').getAttribute('aria-pressed')).toBe('true');
    const restored = mobile.waitForResponse((response) =>
      response.url().endsWith('/api/settings/preferences') &&
      response.request().postDataJSON()?.settings?.homeSessionView === 'sessions'
    );
    await mobileView.locator('[data-home-tab-view="sessions"]').click();
    expect((await restored).ok()).toBe(true);
    expect(await groupedRow.count()).toBe(0);
    expect(await overview.locator(`.mobile-overview-section > [data-mo-session="${grouped}"]`).count()).toBe(1);
    await fresh.reload({ waitUntil: 'domcontentloaded' });
    await fresh.locator('[data-home-tab-view="sessions"][aria-pressed="true"]').waitFor();
    expect(await fresh.locator('.home-sessions-group').count()).toBe(0);
    expect(await fresh.locator('[data-tab-group-header="core"]').count()).toBe(1);
  } finally {
    await first.close();
    await second.close();
    await phone.close();
  }
}, 60_000);
