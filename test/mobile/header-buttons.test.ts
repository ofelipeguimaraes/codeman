// Ephemeral port - Header button visibility (real-browser E2E).
//
// Companion to the CI static guard (test/mobile-header-buttons-policy.test.ts).
// Renders the real app and asserts ACTUAL computed visibility, catching CSS/layout
// regressions the static parser can't see. Two behaviours are covered:
//   1. The minimal phone header hides the settings gear + lifecycle log.
//   2. The attachments button (COD-39) is OPT-IN — default-hidden everywhere, shown
//      only when App Settings → Display → "Attachments Button" is enabled. It first
//      shipped always-visible (mobile, then desktop), which is the regression here.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { WebServer } from '../../src/web/server.js';
import { createTestServer, stopTestServer } from './helpers/server.js';
import { createDeviceContext, createDevicePage, closeAllBrowsers } from './helpers/browser.js';
import { assertHidden, assertVisible } from './helpers/assertions.js';
import { REPRESENTATIVE_DEVICES } from './devices.js';
import { WAIT } from './helpers/constants.js';

let baseUrl: string;

describe('Header button visibility (E2E)', () => {
  let server: WebServer;

  beforeAll(async () => {
    server = await createTestServer();
    baseUrl = `http://localhost:${server.boundPort}`;
  });

  afterAll(async () => {
    await closeAllBrowsers();
    await stopTestServer(server);
  });

  it('hides the settings gear + lifecycle log on a standard phone (iPhone 14 Pro)', async () => {
    const { page } = await createDevicePage(REPRESENTATIVE_DEVICES['standard-phone'], baseUrl);
    await page.waitForTimeout(WAIT.PAGE_SETTLE);
    await assertHidden(page, '.btn-icon-header.btn-settings');
    await assertHidden(page, '.btn-icon-header.btn-lifecycle-log');
  });

  it('keeps the opt-in attachments button HIDDEN by default on a desktop-class viewport', async () => {
    const { page } = await createDevicePage(REPRESENTATIVE_DEVICES['large-tablet'], baseUrl);
    await page.waitForTimeout(WAIT.PAGE_SETTLE);
    await assertHidden(page, '#attachmentsHistoryBtn');
  });

  it('shows the attachments button once the setting is enabled', async () => {
    const { page } = await createDevicePage(REPRESENTATIVE_DEVICES['large-tablet'], baseUrl);
    // Desktop-class devices use the non-mobile settings blob.
    await page.evaluate(() => {
      const cur = JSON.parse(localStorage.getItem('codeman-app-settings') || '{}');
      cur.showAttachmentsButton = true;
      localStorage.setItem('codeman-app-settings', JSON.stringify(cur));
    });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(WAIT.PAGE_SETTLE);
    await assertVisible(page, '#attachmentsHistoryBtn');
  });

  it.each(['claude-like-light', 'claude-like-dark', 'chatgpt-like-light', 'chatgpt-like-dark'])(
    'shows the plan usage counter in the phone header for %s',
    async (skin) => {
      const context = await createDeviceContext(REPRESENTATIVE_DEVICES['small-phone']);
      try {
        await context.addInitScript(
          ({ skin, data }) => {
            localStorage.setItem('codeman:skin', skin);
            localStorage.setItem('codeman-app-settings-mobile', JSON.stringify({ skin, planUsageMode: 'remaining' }));
            localStorage.setItem('codeman:planUsage', JSON.stringify({ t: Date.now(), data }));
          },
          {
            skin,
            data: {
              fiveHour: { usedPercentage: 97 },
              sevenDay: { usedPercentage: 40 },
              fableWeekly: { usedPercentage: 20 },
              codex: { sevenDay: { usedPercentage: 70 } },
              copilot: { monthly: { usedPercentage: 15 } },
            },
          }
        );
        const page = await context.newPage();
        await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => {
          const { app } = window as Window & { app?: { _initGeneration: number } };
          return (app?._initGeneration ?? 0) > 0;
        });
        const trigger = page.getByRole('button', { name: 'Plan Usage', exact: true });
        const panel = page.getByRole('region', { name: 'Plan Usage', exact: true });
        expect(await panel.isVisible()).toBe(false);

        await page.evaluate(() => window.dispatchEvent(new Event('offline')));
        const dot = page.locator('#connectionDot.offline');
        await dot.waitFor();
        await page.locator('#offlineBanner').waitFor();
        const badgeBounds = (await dot.boundingBox())!;
        const buttonBounds = (await trigger.boundingBox())!;
        expect(badgeBounds.width).toBe(16);
        expect(badgeBounds.x).toBeGreaterThan(buttonBounds.x + buttonBounds.width / 2);
        expect(badgeBounds.x + badgeBounds.width).toBeLessThanOrEqual(buttonBounds.x + buttonBounds.width);
        expect(badgeBounds.y).toBeGreaterThanOrEqual(buttonBounds.y);
        const badgeCenter = { x: badgeBounds.x + badgeBounds.width / 2, y: badgeBounds.y + badgeBounds.height / 2 };
        expect(badgeCenter.y).toBeLessThan(buttonBounds.y + buttonBounds.height / 2);
        const distanceToGauge = await trigger.locator('svg path').evaluate((element, center) => {
          const path = element as SVGPathElement;
          const transform = path.getScreenCTM()!;
          const step = path.getTotalLength() / 64;
          return Math.min(
            ...Array.from({ length: 65 }, (_, index) => {
              const point = path.getPointAtLength(index * step).matrixTransform(transform);
              return Math.hypot(point.x - center.x, point.y - center.y);
            })
          );
        }, badgeCenter);
        expect(distanceToGauge).toBeGreaterThan(4);
        expect(distanceToGauge).toBeLessThan(6);
        expect(await dot.evaluate((el) => getComputedStyle(el).animationName)).toBe('connection-pulse');

        const triggerAppearance = () =>
          trigger.evaluate(async (el) => {
            await Promise.allSettled(el.getAnimations().map((animation) => animation.finished));
            const { backgroundColor, color } = getComputedStyle(el);
            return { backgroundColor, color };
          });
        const closedAppearance = await triggerAppearance();
        await page.touchscreen.tap(badgeCenter.x, badgeCenter.y);
        await expect.poll(() => panel.isVisible()).toBe(true);
        expect(await triggerAppearance()).toEqual(closedAppearance);
        expect(await panel.locator('.pu-provider').allTextContents()).toEqual(['Claude', 'Codex', 'Copilot']);
        expect(await panel.locator('.pu-val').allTextContents()).toEqual(['3%', '60%', '80%', '30%', '85%']);
        expect(await panel.getByText('Remaining', { exact: true }).isVisible()).toBe(true);
        const networkStatus = panel.locator('#mobileSystemStats').getByRole('status');
        expect((await networkStatus.textContent())?.trim()).toBe('No network connection');
        expect(await page.locator('#planUsageChip').isVisible()).toBe(false);
        expect(await panel.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
        const bounds = await panel.boundingBox();
        expect(bounds!.x).toBeGreaterThanOrEqual(0);
        expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(page.viewportSize()!.width);

        await page.touchscreen.tap(1, bounds!.y + bounds!.height + 5);
        await expect.poll(() => panel.isVisible()).toBe(false);

        await page.emulateMedia({ reducedMotion: 'reduce' });
        expect(await dot.evaluate((el) => getComputedStyle(el).animationName)).toBe('none');
      } finally {
        await context.close();
      }
    }
  );

  it.each(['small-phone', 'standard-phone'] as const)(
    'fits Portuguese network statuses on one line on %s',
    async (size) => {
      const context = await createDeviceContext(REPRESENTATIVE_DEVICES[size]);
      try {
        await context.addInitScript(() => {
          localStorage.setItem(
            'codeman-app-settings-mobile',
            JSON.stringify({
              skin: 'claude-like-dark',
              language: 'pt-BR',
            })
          );
        });
        const page = await context.newPage();
        await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
        await page.locator('body.app-loaded').waitFor();
        await page.addStyleTag({ content: '.mss-network-status { font-size: 1rem; }' });
        await page.locator('.btn-mobile-plan-usage').tap();
        const status = page.locator('#mobileNetworkText');
        const checkStatus = async (label: string) => {
          await expect.poll(() => status.textContent()).toBe(label);
          const bounds = await status.evaluate((element) => {
            const range = document.createRange();
            range.selectNodeContents(element);
            const text = range.getBoundingClientRect();
            const cardRight = element.closest('.mss-network')!.getBoundingClientRect().right;
            const dotRight = element.previousElementSibling!.getBoundingClientRect().right;
            return {
              lines: range.getClientRects().length,
              inset: cardRight - text.right,
              gap: text.left - dotRight,
            };
          });
          expect(bounds.lines).toBe(1);
          expect(bounds.inset).toBeGreaterThanOrEqual(16);
          expect(bounds.gap).toBeCloseTo(6, 0);
        };

        await checkStatus('Conectado');
        await page.evaluate(() => {
          const { app } = window as Window & { app: { setConnectionStatus: (state: string) => void } };
          app.setConnectionStatus('reconnecting');
        });
        await checkStatus('Reconectando…');
        await page.evaluate(() => window.dispatchEvent(new Event('offline')));
        await checkStatus('Sem conexão de rede');
      } finally {
        await context.close();
      }
    }
  );

  it('updates the open plan usage panel when the first reading arrives', async () => {
    const context = await createDeviceContext(REPRESENTATIVE_DEVICES['standard-phone'], 'chromium');
    try {
      const prefs = await context.request.put(`${baseUrl}/api/settings/preferences`, {
        data: { settings: { language: 'en', planUsageMode: 'used' } },
      });
      expect(prefs.ok()).toBe(true);
      await context.addInitScript(() => {
        localStorage.setItem('codeman-app-settings-mobile', JSON.stringify({ skin: 'claude-like-dark' }));
      });
      const page = await context.newPage();
      await page.route('**/api/system/stats*', (route) =>
        route.fulfill({
          json: { success: true, data: { cpu: 55, memory: { percent: 84, usedMB: 4200, totalMB: 5000 } } },
        })
      );
      await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
      await page.locator('body.app-loaded').waitFor();
      await page.getByRole('button', { name: 'Plan Usage', exact: true }).tap();
      const panel = page.getByRole('region', { name: 'Plan Usage', exact: true });
      const emptyState = panel.getByText('No plan usage data available yet.');
      await expect.poll(() => emptyState.isVisible()).toBe(true);
      await expect.poll(() => panel.locator('#mobileNetworkText').textContent()).toBe('Connected');
      await panel.getByText('55%', { exact: true }).waitFor();
      await panel.getByText('84%', { exact: true }).waitFor();
      const readColors = () =>
        panel.evaluate((element) => {
          const color = (selector: string) => getComputedStyle(element.querySelector(selector)!).color;
          const probe = document.createElement('span');
          element.append(probe);
          const token = (name: string) => {
            probe.style.color = `var(--${name})`;
            return getComputedStyle(probe).color;
          };
          const actual = {
            cpu: ['#mobileStatCpu', '#mobileStatCpuRing', '#mobileStatCpuBar'].map(color),
            memory: ['#mobileStatMem', '#mobileStatMemRing', '#mobileStatMemBar'].map(color),
            network: color('#mobileNetworkStatus'),
          };
          const expected = { cpu: token('yellow'), memory: token('red'), network: token('green') };
          probe.remove();
          return { actual, expected };
        });
      const { actual, expected } = await readColors();
      expect(actual).toEqual({
        cpu: Array(3).fill(expected.cpu),
        memory: Array(3).fill(expected.memory),
        network: expected.network,
      });

      await page.evaluate(() => {
        const { app } = window as Window & {
          app?: {
            _onSessionStatusTelemetry: (data: { updatedAt: number; codex: { fiveHour: { usedPercentage: number } } }) => void;
          };
        };
        app!._onSessionStatusTelemetry({ updatedAt: Date.now() - 5 * 60_000, codex: { fiveHour: { usedPercentage: 68 } } });
      });
      expect(await panel.getByText('Codex', { exact: true }).isVisible()).toBe(true);
      expect(await panel.getByText('68%', { exact: true }).isVisible()).toBe(true);
      expect(await panel.getByText('Used', { exact: true }).isVisible()).toBe(true);
      expect(await panel.getByText('Last updated 5 minutes ago', { exact: true }).isVisible()).toBe(true);
      expect(await emptyState.isVisible()).toBe(false);

      await context.setOffline(true);
      await expect.poll(() => panel.locator('#mobileNetworkText').textContent()).toBe('No network connection');
      expect((await readColors()).actual.network).toBe(expected.memory);
      await context.setOffline(false);
      await expect.poll(() => panel.locator('#mobileNetworkText').textContent()).toBe('Connected');
    } finally {
      await context.close();
    }
  });

  it('holds the refresh check for a minute and resets it when the panel closes', async () => {
    const context = await createDeviceContext(REPRESENTATIVE_DEVICES['standard-phone'], 'chromium');
    let finishFirst!: () => void;
    const firstResponse = new Promise<void>((resolve) => { finishFirst = resolve; });
    try {
      const page = await context.newPage();
      await page.clock.install();
      let requests = 0;
      await page.route('**/api/system/plan-usage/refresh', async (route) => {
        if (++requests === 1) await firstResponse;
        const updatedAt = await page.evaluate(() => Date.now());
        await route.fulfill({ json: { success: true, data: {
          enabled: true, refreshed: true, planUsage: { updatedAt, codex: { sevenDay: { usedPercentage: 35 } } },
        } } });
      });
      await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
      await page.locator('body.app-loaded').waitFor();
      const trigger = page.getByRole('button', { name: 'Plan Usage', exact: true });
      const button = page.locator('#planUsageRefreshBtn');
      const check = button.locator('.plan-usage-refresh-check');
      const age = page.locator('#planUsageUpdated');
      await trigger.tap();
      await button.tap();
      expect(await button.getAttribute('data-refresh-state')).toBe('pending');
      expect(await button.isDisabled()).toBe(true);
      expect(await age.textContent()).toBe('');
      finishFirst();
      await check.waitFor();
      expect(await age.textContent()).toBe('Last updated just now');
      await page.keyboard.press('Escape');
      await trigger.tap();
      expect(await button.isEnabled()).toBe(true);
      expect(await check.isVisible()).toBe(false);
      expect(await age.textContent()).toBe('Last updated just now');

      await button.tap();
      await check.waitFor();
      expect(requests).toBe(2);
      await page.clock.fastForward(50_000);
      expect(await button.isDisabled()).toBe(true);
      await page.clock.fastForward(10_000);
      await expect.poll(() => button.isEnabled()).toBe(true);
      expect(await check.isVisible()).toBe(false);
      await page.clock.fastForward(15_000);
      expect(await age.textContent()).toBe('Last updated 1 minute ago');
    } finally {
      finishFirst();
      await context.close();
    }
  });

  it('shows the usage button on every phone skin and keeps it off desktop', async () => {
    const phone = REPRESENTATIVE_DEVICES['standard-phone'];
    const desktop = { ...phone, viewport: { width: 1440, height: 900 }, isMobile: false, hasTouch: false };
    for (const [device, skin] of [
      [phone, 'daylight-blue'],
      [desktop, 'chatgpt-like-dark'],
    ] as const) {
      const context = await createDeviceContext(device, 'chromium');
      try {
        await context.addInitScript(
          ({ skin, isMobile }) => {
            localStorage.setItem('codeman:skin', skin);
            localStorage.setItem(
              isMobile ? 'codeman-app-settings-mobile' : 'codeman-app-settings',
              JSON.stringify({ skin })
            );
          },
          { skin, isMobile: device.isMobile }
        );
        const page = await context.newPage();
        await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
        await page.locator('body.app-loaded').waitFor();
        expect(await page.locator('.btn-mobile-plan-usage').isVisible()).toBe(device.isMobile);
        expect(await page.locator('#planUsageChip').isVisible()).toBe(!device.isMobile);
        await page.evaluate(() => window.dispatchEvent(new Event('offline')));
        expect(await page.locator('#connectionIndicator').isVisible()).toBe(true);
      } finally {
        await context.close();
      }
    }
  });
});
