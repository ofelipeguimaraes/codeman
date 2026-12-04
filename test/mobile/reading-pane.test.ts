import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { WebServer } from '../../src/web/server.js';
import { REPRESENTATIVE_DEVICES } from './devices.js';
import { closeAllBrowsers, createDeviceContext } from './helpers/browser.js';
import { createTestServer, stopTestServer } from './helpers/server.js';

describe('Jump to the end of the phone conversation', () => {
  let server: WebServer;
  let baseUrl: string;

  beforeAll(async () => {
    server = await createTestServer();
    baseUrl = `http://localhost:${server.boundPort}`;
  });

  afterAll(async () => {
    await closeAllBrowsers();
    await stopTestServer(server);
  });

  it.each([
    ['claude-like-light', 'webkit'],
    ['chatgpt-like-dark', 'chromium'],
  ] as const)('shows a jump button above the reply box when scrolled up in %s', async (skin, engine) => {
    const context = await createDeviceContext(REPRESENTATIVE_DEVICES['standard-phone'], engine);
    let sessionId: string | undefined;
    try {
      const response = await context.request.post(`${baseUrl}/api/sessions`, {
        data: { mode: 'claude', name: 'Conversation scroll test' },
      });
      const result = await response.json();
      expect(result.success).toBe(true);
      sessionId = result.data.session.id;

      const page = await context.newPage();
      await page.addInitScript(
        ({ skin, sessionId }) => {
          localStorage.setItem('codeman-active-session', sessionId!);
          localStorage.setItem('codeman-app-settings-mobile', JSON.stringify({ skin, language: 'pt-BR' }));
        },
        { skin, sessionId }
      );
      const messages = Array.from({ length: 30 }, (_, index) => ({
        role: index % 2 === 0 ? 'user' : 'assistant',
        text: `Mensagem de teste número ${index + 1}`,
      }));
      await page.route(
        (url) => url.pathname === `/api/sessions/${sessionId}/last-response`,
        (route) => route.fulfill({ json: { success: true, data: { messages } } })
      );
      await page.route('**/api/sessions/*/interactive', (route) => route.fulfill({ json: { success: true } }));
      await page.route('**/sw.js*', (route) => route.abort());
      await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
      await page.locator('body.app-loaded').waitFor();

      const history = page.locator('#readingPaneBody');
      const jump = page.getByRole('button', { name: 'Ir para o fim da conversa' });
      const distanceFromEnd = () => history.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);

      await history.getByText('Mensagem de teste número 30', { exact: true }).waitFor();
      await expect.poll(distanceFromEnd).toBeLessThanOrEqual(1);
      await jump.waitFor({ state: 'hidden' });

      await history.evaluate((el) => (el.scrollTop = 0));
      await expect.poll(distanceFromEnd).toBeGreaterThan(50);
      await jump.waitFor();
      const buttonBounds = (await jump.boundingBox())!;
      const composerBounds = (await page.locator('.reading-pane-composer-box').boundingBox())!;
      expect(buttonBounds.y + buttonBounds.height).toBeLessThan(composerBounds.y);
      expect(buttonBounds.x + buttonBounds.width).toBeCloseTo(composerBounds.x + composerBounds.width, 0);

      await jump.tap();
      await expect.poll(distanceFromEnd).toBeLessThanOrEqual(1);
      await jump.waitFor({ state: 'hidden' });
      await history.evaluate((el) => (el.scrollTop = 0));
      await jump.waitFor();
    } finally {
      if (sessionId) await context.request.delete(`${baseUrl}/api/sessions/${sessionId}`);
      await context.close();
    }
  });
});
