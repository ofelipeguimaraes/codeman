import type { BrowserContext } from 'playwright';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { WebServer } from '../../src/web/server.js';
import { REPRESENTATIVE_DEVICES } from './devices.js';
import { closeAllBrowsers, createDeviceContext, getBrowser } from './helpers/browser.js';
import { createTestServer, stopTestServer } from './helpers/server.js';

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

async function openConversation(context: BrowserContext, provider: 'edge' | 'browser', skin = 'claude-like-dark') {
  const response = await context.request.post(`${baseUrl}/api/sessions`, {
    data: { mode: 'claude', name: 'Audio player test' },
  });
  const result = await response.json();
  expect(result.success).toBe(true);
  const id = result.data.session.id;
  // The single-user profile is shared by every browser context in this suite.
  const preferences = await context.request.put(`${baseUrl}/api/settings/preferences`, {
    data: {
      settings: { skin, language: 'en' },
      activeSessionId: id,
      readAloudSettings: { provider, language: 'en-US', voice: '' },
    },
  });
  expect(preferences.ok()).toBe(true);
  await context.route('**/sw.js*', (route) => route.abort());
  await context.route('**/api/sessions/*/interactive', (route) => route.fulfill({ json: { success: true } }));
  await context.route((url) => url.pathname === `/api/sessions/${id}/last-response`, (route) =>
    route.fulfill({
      json: {
        success: true,
        data: { messages: [{ role: 'assistant', text: 'A complete sentence for reading aloud. '.repeat(27) }] },
      },
    })
  );
  const page = await context.newPage();
  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  return { page, id };
}

function silentWav(seconds: number) {
  const samples = 8_000 * seconds;
  const audio = Buffer.alloc(44 + samples, 128);
  audio.write('RIFF', 0);
  audio.writeUInt32LE(audio.length - 8, 4);
  audio.write('WAVEfmt ', 8);
  audio.writeUInt32LE(16, 16);
  audio.writeUInt16LE(1, 20);
  audio.writeUInt16LE(1, 22);
  audio.writeUInt32LE(8_000, 24);
  audio.writeUInt32LE(8_000, 28);
  audio.writeUInt16LE(1, 32);
  audio.writeUInt16LE(8, 34);
  audio.write('data', 36);
  audio.writeUInt32LE(samples, 40);
  return audio;
}

it.each(['chromium', 'webkit'] as const)('controls and seeks decoded audio on a phone in %s', async (engine) => {
  const context = await createDeviceContext(REPRESENTATIVE_DEVICES['standard-phone'], engine);
  const audio = silentWav(24);
  let requests = 0;
  let sessionId: string | undefined;
  try {
    await context.route('**/api/voice/read-aloud/voices', (route) =>
      route.fulfill({ json: { success: true, data: [{ id: 'en-US-AvaNeural', language: 'en-US', name: 'Ava' }] } })
    );
    await context.route('**/api/voice/read-aloud/synthesize', (route) => {
      requests++;
      return route.fulfill({ body: audio, contentType: 'audio/wav' });
    });
    await context.addInitScript(() => {
      const start = AudioBufferSourceNode.prototype.start;
      const sources: AudioBufferSourceNode[] = [];
      Object.defineProperty(window, 'testReadAloudSources', { value: sources });
      AudioBufferSourceNode.prototype.start = function (...args) {
        sources.push(this);
        start.apply(this, args);
      };
    });
    const { page, id } = await openConversation(context, 'edge');
    sessionId = id;
    const read = page.locator('[data-read-aloud]');
    const player = page.getByRole('group', { name: 'Read-aloud player' });
    const timer = player.getByRole('timer');
    await expect.poll(() => player.isVisible()).toBe(false);
    await read.tap();
    await player.getByRole('button', { name: 'Pause reading' }).waitFor();
    expect(await player.evaluate((el) => el.getBoundingClientRect().bottom)).toBeLessThanOrEqual(
      await page.locator('#readingPaneBody').evaluate((el) => el.getBoundingClientRect().top)
    );
    expect(await player.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await expect.poll(() => timer.textContent(), { timeout: 5_000 }).not.toBe('00:00');
    await player.getByRole('button', { name: 'Pause reading' }).tap();
    const seconds = async () => Number((await timer.textContent())?.split(':').at(-1));
    const pausedAt = await seconds();
    expect(await read.getAttribute('data-read-aloud-state')).toBe('paused');
    const forward = player.getByRole('button', { name: 'Forward 15 seconds' });
    await forward.tap();
    await forward.tap();
    await expect.poll(() => requests).toBe(2);
    expect(await seconds()).toBe(pausedAt + 30);
    await player.getByRole('button', { name: 'Back 15 seconds' }).tap();
    expect(await seconds()).toBe(pausedAt + 15);
    await player.getByRole('button', { name: 'Playback speed 1×' }).tap();
    await player.getByRole('button', { name: 'Playback speed 1.25×' }).waitFor();
    const rate = () => page.evaluate(() =>
      (window as unknown as { testReadAloudSources: AudioBufferSourceNode[] })
        .testReadAloudSources.at(-1)?.playbackRate.value
    );
    await expect.poll(rate).toBe(1.25);
    await read.tap();
    await player.getByRole('button', { name: 'Pause reading' }).waitFor();
    await expect.poll(seconds).toBeGreaterThan(pausedAt + 15);
    await player.getByRole('button', { name: 'Close audio player' }).tap();
    await player.waitFor({ state: 'hidden' });
    expect(await read.getAttribute('data-read-aloud-state')).toBe('idle');
  } finally {
    if (sessionId) await context.request.delete(`${baseUrl}/api/sessions/${sessionId}`);
    await context.close();
  }
});

it.each(['claude', 'chatgpt', 'gemini'])('configures and plays an xAI voice in the %s theme', async (theme) => {
  const context = await createDeviceContext(REPRESENTATIVE_DEVICES['standard-phone'], 'chromium');
  const path = '**/api/voice/read-aloud/xai';
  const languages = ['en', 'pt-BR', 'pt-PT'];
  const voices = [{ id: 'eve', name: 'Eve' }];
  let sessionId: string | undefined;
  try {
    await context.route(`${path}/voices`, (route) =>
      route.fulfill({ json: { success: true, data: { configured: false, languages, voices: [] } } })
    );
    await context.route(`${path}/key`, (route) => {
      expect(route.request().postDataJSON()).toEqual({ apiKey: 'private-test-key' });
      return route.fulfill({ json: { success: true, data: { configured: true, languages, voices } } });
    });
    await context.route(`${path}/synthesize`, (route) =>
      route.fulfill({ body: silentWav(4), contentType: 'audio/wav' })
    );
    const { page, id } = await openConversation(context, 'browser', `${theme}-like-dark`);
    sessionId = id;
    page.setDefaultTimeout(7_000);
    await page.evaluate(() => {
      const { app } = window as unknown as { app: { openAppSettings(): void; switchSettingsTab(id: string): void } };
      app.openAppSettings();
      app.switchSettingsTab('settings-voice');
    });
    await page.locator('#readAloudProvider').selectOption('xai');
    const field = page.locator('#readAloudXaiKey');
    await expect.poll(() => field.getAttribute('type')).toBe('password');
    await field.fill('private-test-key');
    await page.locator('#readAloudXaiSaveKey').click();
    await expect.poll(() => field.inputValue()).toBe('');
    await page.locator('#readAloudLanguage').selectOption('pt-BR');
    await page.locator('#readAloudVoice').selectOption('eve');
    await page.locator('#appSettingsModal button[onclick="app.saveAppSettings()"]:visible').first().click();
    await page.locator('#appSettingsModal').waitFor({ state: 'hidden' });
    const synthesis = page.waitForRequest((request) => request.url().endsWith('/xai/synthesize'));
    await page.locator('[data-read-aloud]').click();
    expect((await synthesis).postDataJSON()).toMatchObject({ language: 'pt-BR', voice: 'eve' });
    await page.getByRole('group', { name: 'Read-aloud player' }).getByRole('button', { name: 'Pause reading' }).waitFor();
    expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain('private-test-key');
  } finally {
    if (sessionId) await context.request.delete(`${baseUrl}/api/sessions/${sessionId}`);
    await context.close();
  }
});

it('opens Settings with a saved xAI provider without saving or closing the form', async () => {
  const browser = await getBrowser();
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    const preferences = await context.request.put(`${baseUrl}/api/settings/preferences`, {
      data: {
        settings: { skin: 'chatgpt-like', language: 'pt-BR' },
        readAloudSettings: { provider: 'xai', language: 'pt-BR', voice: 'eve' },
      },
    });
    expect(preferences.ok()).toBe(true);
    await context.route('**/api/voice/read-aloud/xai/voices', (route) =>
      route.fulfill({
        json: {
          success: true,
          data: { configured: true, languages: ['pt-BR'], voices: [{ id: 'eve', name: 'Eve' }] },
        },
      })
    );
    const page = await context.newPage();
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await page.locator('body.app-loaded').waitFor();
    const writes: string[] = [];
    page.on('request', (request) => {
      const { pathname } = new URL(request.url());
      if (request.method() === 'PUT' && /^\/api\/(?:settings|voice\/read-aloud\/xai\/key)/.test(pathname)) {
        writes.push(pathname);
      }
    });
    await page.locator('.btn-settings').click();
    await expect.poll(() => page.locator('#readAloudXaiKeyStatus').textContent()).toBe('Chave da API salva');
    expect(await page.locator('#appSettingsModal').isVisible()).toBe(true);
    expect(await page.locator('#readAloudVoice').inputValue()).toBe('eve');
    expect(writes).toEqual([]);
  } finally {
    await context.close();
  }
});

it('restarts browser speech at the chosen rate and stops when leaving the conversation', async () => {
  const browser = await getBrowser();
  const context = await browser.newContext({ viewport: { width: 1200, height: 800 } });
  let sessionId: string | undefined;
  try {
    await context.addInitScript(() => {
      Object.defineProperty(window, 'speechSynthesis', {
        value: {
          lastUtterance: null as SpeechSynthesisUtterance | null,
          getVoices: () => [],
          speak(utterance: SpeechSynthesisUtterance) {
            this.lastUtterance = utterance;
            queueMicrotask(() => utterance.onstart?.(new SpeechSynthesisEvent('start', { utterance })));
          },
          pause() {},
          resume() {},
          cancel() {
            this.lastUtterance = null;
          },
        },
      });
    });
    const { page, id } = await openConversation(context, 'browser');
    sessionId = id;
    await page.locator('[data-read-aloud]').click();
    const player = page.getByRole('group', { name: 'Read-aloud player' });
    await player.getByRole('button', { name: 'Pause reading' }).waitFor();
    await player.getByRole('button', { name: 'Playback speed 1×' }).click();
    const lastUtterance = () =>
      page.evaluate(() => (speechSynthesis as SpeechSynthesis & { lastUtterance: SpeechSynthesisUtterance | null }).lastUtterance?.rate);
    await expect.poll(lastUtterance).toBe(1.25);
    await player.getByRole('button', { name: 'Forward 15 seconds' }).click();
    await expect.poll(() => player.getByRole('timer').textContent()).toMatch(/^00:1[4-8]$/);
    await page.locator('#readingPaneTerminal').click();
    await player.waitFor({ state: 'hidden' });
    expect(await lastUtterance()).toBeUndefined();
  } finally {
    if (sessionId) await context.request.delete(`${baseUrl}/api/sessions/${sessionId}`);
    await context.close();
  }
});
