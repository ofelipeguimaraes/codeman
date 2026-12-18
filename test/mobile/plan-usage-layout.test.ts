import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Page } from 'playwright';
import type { WebServer } from '../../src/web/server.js';
import { REPRESENTATIVE_DEVICES } from './devices.js';
import { closeAllBrowsers, createDeviceContext, getBrowser } from './helpers/browser.js';
import { createTestServer, stopTestServer } from './helpers/server.js';

let server: WebServer;
let url: string;

const usage = {
  sevenDay: { usedPercentage: 45 },
  fableWeekly: { usedPercentage: 25 },
  codex: { sevenDay: { usedPercentage: 34 } },
  antigravity: {
    gemini: { fiveHour: { usedPercentage: 2 }, sevenDay: { usedPercentage: 1 } },
    thirdParty: { fiveHour: { usedPercentage: 0, resetAt: 0, resetScheduled: false }, sevenDay: { usedPercentage: 0 } },
  },
};

beforeAll(async () => {
  server = await createTestServer();
  url = `http://localhost:${server.boundPort}`;
});

afterAll(async () => {
  await closeAllBrowsers();
  await stopTestServer(server);
});

async function open(page: Page) {
  await page.route('**/sw.js*', (route) => route.abort());
  await page.addInitScript((data) => {
    const now = Date.now();
    const snapshot = {
      ...data,
      sevenDay: { ...data.sevenDay, resetAt: now + 53.5 * 3_600_000 },
      antigravity: {
        ...data.antigravity,
        thirdParty: {
          ...data.antigravity.thirdParty,
          sevenDay: { ...data.antigravity.thirdParty.sevenDay, resetAt: now - 3_600_000 },
        },
      },
    };
    localStorage.setItem('codeman:planUsage', JSON.stringify({ t: now, data: snapshot }));
  }, usage);
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.locator('body.app-loaded').waitFor();
}

async function saveLayout(page: Page, layout: string, selected: string[]) {
  await page.evaluate('app.openAppSettings()');
  await page.evaluate(({ layout, selected }) => {
    const select = document.getElementById('appSettingsDesktopPlanUsageLayout') as HTMLSelectElement;
    select.value = layout;
    for (const input of document.querySelectorAll<HTMLInputElement>('input[name="desktopPlanUsageProvider"]')) {
      input.checked = selected.includes(input.value);
    }
  }, { layout, selected });
  await page.evaluate('app.saveAppSettings()');
}

async function saveSkin(page: Page, skin: string) {
  await page.evaluate('app.openAppSettings()');
  await page.locator('#appSettingsSkin').evaluate((select: HTMLSelectElement, value) => { select.value = value; }, skin);
  await page.evaluate('app.saveAppSettings()');
}

it('shows a subscription upgrade in desktop and phone readings, including quota outages', async () => {
  for (const viewport of [
    { width: 1440, height: 900 },
    { width: 390, height: 844 },
  ]) {
    const context = await (await getBrowser()).newContext({
      viewport,
      isMobile: viewport.width < 1000,
      hasTouch: viewport.width < 1000,
    });
    try {
      const page = await context.newPage();
      await open(page);
      for (const planName of ['Max 5x', 'Max 20x', 'Ultra']) {
        await page.evaluate((planName) => {
          (window as any).app.updatePlanUsageChip({
            planName,
            sevenDay: { usedPercentage: 20, resetAt: Date.now() + 3600_000 },
          });
        }, planName);
        const chip = page.locator('#planUsageChip');
        const panel = page.locator('#mobilePlanUsageRows');
        expect(await chip.locator('.pu-plan').textContent()).toBe(` (${planName})`);
        expect(await panel.locator('.pu-plan').textContent()).toBe(` (${planName})`);
        expect(await chip.getAttribute('title')).toContain(`Claude (${planName}) plan usage`);
        if (viewport.width > 1000) expect(await chip.locator('.pu-plan').isVisible()).toBe(true);
        else {
          await page.locator('.btn-mobile-plan-usage').tap();
          expect(await panel.locator('.pu-plan').isVisible()).toBe(true);
          await page.keyboard.press('Escape');
        }
      }
      await page.evaluate(() => (window as any).app.updatePlanUsageChip({ planName: 'Max 20x' }));
      expect(await page.locator('#mobilePlanUsageRows .pu-plan').textContent()).toBe(' (Max 20x)');
      expect(await page.locator('#mobilePlanUsageRows .pu-val').count()).toBe(0);
    } finally {
      await context.close();
    }
  }
});

it('saves desktop layouts and provider selection while keeping the phone popover intact', async () => {
  const desktop = await (await getBrowser()).newContext({ viewport: { width: 1440, height: 900 } });
  const phone = await createDeviceContext(REPRESENTATIVE_DEVICES['standard-phone'], 'webkit');
  try {
    const profile = await desktop.request.put(`${url}/api/settings/preferences`, {
      data: { settings: { skin: 'chatgpt-like', headerStatsStyle: 'compact', showSystemStats: false } },
    });
    expect(profile.ok()).toBe(true);
    const page = await desktop.newPage();
    await page.route('**/api/system/stats*', (route) =>
      route.fulfill({
        json: { success: true, data: { cpu: 55, memory: { percent: 84, usedMB: 4200, totalMB: 5000 } } },
      })
    );
    await open(page);
    const chip = page.locator('#planUsageChip');
    const button = page.locator('#desktopPlanUsageBtn');
    const selected = ['claude', 'antigravityGemini'];
    const labels = () => chip.locator('.pu-provider').allTextContents();
    expect(await chip.isVisible()).toBe(true);
    expect(await button.isVisible()).toBe(false);
    expect(await labels()).toEqual(['Claude', 'Codex', 'Antigravity', 'AG Claude/GPT']);
    expect(await chip.locator('.pu-ring').first().isVisible()).toBe(true);
    const countdown = chip.getByText('↻ 2d 5h', { exact: true });
    expect(await countdown.isVisible()).toBe(true);
    expect(await countdown.getAttribute('title')).toMatch(/^Resets in 2d 5h · /);

    await saveLayout(page, 'inline', selected);
    expect(await labels()).toEqual(['Claude', 'Antigravity']);
    expect(await chip.locator('.pu-ring').first().isVisible()).toBe(false);
    expect(await chip.locator('.pu-meter').first().isVisible()).toBe(false);
    const y = await chip.locator('.pu-row').evaluateAll((rows) => rows.map((row) => row.getBoundingClientRect().y));
    expect(y[0]).toBe(y[1]);

    await saveLayout(page, 'hidden', selected);
    expect(await chip.isVisible()).toBe(false);
    expect(await button.isVisible()).toBe(false);

    await saveLayout(page, 'popover', selected);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await button.waitFor();
    expect(await chip.isVisible()).toBe(false);
    const indicator = button.locator('#connectionIndicator');
    await indicator.waitFor({ state: 'attached' });
    expect(await button.evaluate((element) => element.parentElement?.querySelector('button') === element)).toBe(true);
    const settingsButton = (await page.locator('#headerRight > .btn-settings').boundingBox())!;
    expect((await button.boundingBox())!.x).toBeLessThan(settingsButton.x);
    await page.evaluate(`(() => {
      const session = app.activeSessionId;
      app.activeSessionId = 'layout-test';
      app._wsState = 'connected';
      app._updateConnectionIndicator();
      app.activeSessionId = session;
    })()`);
    const dot = indicator.locator('.connection-dot.connected');
    expect(await dot.isVisible()).toBe(true);
    expect(await indicator.locator('.connection-text').isVisible()).toBe(false);
    const badge = (await dot.boundingBox())!;
    const gauge = (await button.boundingBox())!;
    expect(badge.width).toBe(14);
    expect(badge.height).toBe(14);
    expect(badge.x).toBeGreaterThan(gauge.x + gauge.width / 2);
    expect(badge.x + badge.width).toBeGreaterThan(gauge.x + gauge.width);
    expect(badge.y).toBeLessThan(gauge.y);
    expect(badge.y + badge.height).toBeGreaterThan(gauge.y);
    await button.click();
    const panel = page.locator('#mobilePlanUsage');
    expect(await page.locator('#headerSystemStats').isVisible()).toBe(false);
    const system = panel.locator('#mobileSystemStats');
    expect(await system.isVisible()).toBe(true);
    await system.getByText('55%', { exact: true }).waitFor();
    await system.getByText('84%', { exact: true }).waitFor();
    await expect.poll(() => system.locator('#mobileNetworkText').textContent()).toBe('Connected');
    expect(await panel.locator('#mobilePlanUsageRows .pu-provider').allTextContents()).toEqual([
      'Claude',
      'Antigravity · Gemini',
    ]);
    expect(await panel.getByText('Resets in 2d 5h', { exact: true }).isVisible()).toBe(true);
    expect(await panel.getByText('Reset time unavailable', { exact: true }).first().isVisible()).toBe(true);
    await page.keyboard.press('Escape');
    await panel.waitFor({ state: 'hidden' });

    await saveSkin(page, 'daylight-blue');
    expect(await button.isVisible()).toBe(false);
    expect(await indicator.count()).toBe(0);
    expect(await chip.isVisible()).toBe(true);
    expect(await labels()).toEqual(['Claude', 'Codex', 'Antigravity', 'AG Claude/GPT']);
    const settingsRow = page.locator('#appSettingsDesktopPlanUsageLayout').locator('..');
    expect(await settingsRow.evaluate((element) => getComputedStyle(element).display)).toBe('none');

    await saveSkin(page, 'claude-like');
    await button.waitFor();
    expect(await settingsRow.evaluate((element) => getComputedStyle(element).display)).toBe('flex');
    expect(await chip.isVisible()).toBe(false);
    await button.click();
    expect(await panel.locator('#mobilePlanUsageRows .pu-provider').allTextContents()).toEqual([
      'Claude',
      'Antigravity · Gemini',
    ]);
    await page.keyboard.press('Escape');
    await panel.waitFor({ state: 'hidden' });

    await page.setViewportSize({ width: 768, height: 844 });
    expect(await button.isVisible()).toBe(true);
    expect(await page.locator('.btn-mobile-plan-usage').isVisible()).toBe(false);
    await indicator.waitFor({ state: 'attached' });
    await page.setViewportSize({ width: 390, height: 844 });
    await indicator.waitFor({ state: 'detached' });
    expect(await page.locator('#headerRight > #connectionIndicator').count()).toBe(1);
    await page.locator('.btn-mobile-plan-usage').click();
    expect(await panel.locator('#mobilePlanUsageRows .pu-provider').allTextContents()).toEqual([
      'Claude',
      'Codex',
      'Antigravity · Gemini',
      'Antigravity · Claude/GPT',
    ]);

    const mobile = await phone.newPage();
    await open(mobile);
    expect(await mobile.locator('#desktopPlanUsageBtn').isVisible()).toBe(false);
    await mobile.locator('.btn-mobile-plan-usage').tap();
    const phonePanel = mobile.locator('#mobilePlanUsage');
    expect(await phonePanel.locator('#mobilePlanUsageRows .pu-provider').allTextContents()).toEqual([
      'Claude',
      'Codex',
      'Antigravity · Gemini',
      'Antigravity · Claude/GPT',
    ]);
    expect(await phonePanel.getByText('Resets in 2d 5h', { exact: true }).isVisible()).toBe(true);
    expect(await phonePanel.getByText('Reset time passed', { exact: true }).isVisible()).toBe(true);
    const unscheduled = phonePanel.getByText('Quota full', { exact: true });
    expect(await unscheduled.isVisible()).toBe(true);
    expect(await unscheduled.getAttribute('title')).toBe('No reset scheduled');
    expect(await phonePanel.locator('#mobileSystemStats').isVisible()).toBe(true);
    expect(await phonePanel.locator('.pu-ring').first().evaluate((node) => getComputedStyle(node).width)).toBe('26px');
    const size = await phonePanel.evaluate((node) => ({ content: node.scrollHeight, height: node.clientHeight }));
    expect(size.content).toBeLessThanOrEqual(size.height + 1);
  } finally {
    await desktop.close();
    await phone.close();
  }
}, 90_000);

it('shows system metrics in the plan popover only when the header metrics are hidden', async () => {
  const context = await (await getBrowser()).newContext({ viewport: { width: 1440, height: 900 } });
  try {
    const profile = await context.request.put(`${url}/api/settings/preferences`, {
      data: { settings: { skin: 'chatgpt-like', desktopPlanUsageLayout: 'popover', showSystemStats: true } },
    });
    expect(profile.ok()).toBe(true);
    const page = await context.newPage();
    await open(page);
    const header = page.locator('#headerSystemStats');
    const panel = page.locator('#mobilePlanUsage');
    const system = panel.locator('#mobileSystemStats');
    await page.locator('#desktopPlanUsageBtn').click();
    expect(await header.isVisible()).toBe(true);
    expect(await system.isVisible()).toBe(false);
    await page.evaluate(`(() => {
      app.saveAppSettingsToStorage({ ...app.loadAppSettingsFromStorage(), showSystemStats: false });
      app.applyHeaderVisibilitySettings();
    })()`);
    expect(await header.isVisible()).toBe(false);
    expect(await system.isVisible()).toBe(true);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator('.btn-mobile-plan-usage').click();
    expect(await header.isVisible()).toBe(false);
    expect(await system.isVisible()).toBe(true);
    expect(await system.locator('#mobileNetworkStatus').isVisible()).toBe(true);
    expect(await system.locator('#mobileStatCpu').isVisible()).toBe(true);
    expect(await system.locator('#mobileStatMem').isVisible()).toBe(true);
  } finally {
    await context.close();
  }
});
