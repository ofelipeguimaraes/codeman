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
    thirdParty: { fiveHour: { usedPercentage: 0 }, sevenDay: { usedPercentage: 0 } },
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
    localStorage.setItem('codeman:planUsage', JSON.stringify({ t: Date.now(), data }));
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

it('saves desktop layouts and provider selection while keeping the phone popover intact', async () => {
  const desktop = await (await getBrowser()).newContext({ viewport: { width: 1440, height: 900 } });
  const phone = await createDeviceContext(REPRESENTATIVE_DEVICES['standard-phone'], 'webkit');
  try {
    const page = await desktop.newPage();
    await open(page);
    const chip = page.locator('#planUsageChip');
    const button = page.locator('#desktopPlanUsageBtn');
    const selected = ['claude', 'antigravityGemini'];
    const labels = () => chip.locator('.pu-provider').allTextContents();
    expect(await chip.isVisible()).toBe(true);
    expect(await button.isVisible()).toBe(false);
    expect(await labels()).toEqual(['Claude', 'Codex', 'Antigravity', 'AG Claude/GPT']);

    await saveLayout(page, 'inline', selected);
    expect(await labels()).toEqual(['Claude', 'Antigravity']);
    const y = await chip.locator('.pu-row').evaluateAll((rows) => rows.map((row) => row.getBoundingClientRect().y));
    expect(y[0]).toBe(y[1]);

    await saveLayout(page, 'hidden', selected);
    expect(await chip.isVisible()).toBe(false);
    expect(await button.isVisible()).toBe(false);

    await saveLayout(page, 'popover', selected);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await button.waitFor();
    expect(await chip.isVisible()).toBe(false);
    await button.click();
    const panel = page.locator('#mobilePlanUsage');
    expect(await panel.locator('#mobilePlanUsageRows .pu-provider').allTextContents()).toEqual([
      'Claude',
      'Antigravity · Gemini',
    ]);
    await page.keyboard.press('Escape');
    await panel.waitFor({ state: 'hidden' });
    await page.setViewportSize({ width: 390, height: 844 });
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
    expect(await phonePanel.locator('#mobileSystemStats').isVisible()).toBe(true);
    const size = await phonePanel.evaluate((node) => ({ content: node.scrollHeight, height: node.clientHeight }));
    expect(size.content).toBeLessThanOrEqual(size.height + 1);
  } finally {
    await desktop.close();
    await phone.close();
  }
}, 90_000);
