import { afterAll, beforeAll, expect, it } from 'vitest';
import type { WebServer } from '../../src/web/server.js';
import { REPRESENTATIVE_DEVICES } from './devices.js';
import { closeAllBrowsers, createDeviceContext } from './helpers/browser.js';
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

it.each(['chromium', 'webkit'] as const)(
  'keeps mobile dictation across reconnect, an offline stop and reload (%s)',
  async (engine) => {
    const context = await createDeviceContext(REPRESENTATIVE_DEVICES['standard-phone'], engine);
    let sessionId: string | undefined;
    try {
      const result = await context.request.post(`${baseUrl}/api/sessions`, {
        data: { mode: 'claude', name: 'Offline dictation test' },
      });
      const session = await result.json();
      expect(session.success).toBe(true);
      sessionId = session.data.session.id;

      await context.addInitScript((id) => {
        localStorage.setItem('codeman-active-session', id!);
        localStorage.setItem('codeman-app-settings-mobile', JSON.stringify({ skin: 'claude-like-dark' }));
        localStorage.setItem('codeman-voice-settings', JSON.stringify({ provider: 'auto', silenceTimeout: 0 }));
        Object.defineProperty(navigator.mediaDevices, 'getUserMedia', {
          value: async () => {
            // Use the browser's real MediaRecorder with synthetic audio and no permission prompt.
            const audio = new AudioContext();
            const source = audio.createOscillator();
            const output = audio.createMediaStreamDestination();
            source.connect(output);
            source.start();
            await audio.resume();
            const [track] = output.stream.getAudioTracks();
            const stop = track.stop.bind(track);
            track.stop = () => {
              stop();
              if (audio.state !== 'closed') void audio.close();
            };
            return output.stream;
          },
        });
      }, sessionId);

      const transcript = 'The complete offline recording.';
      let available = false;
      const uploads: Buffer[] = [];
      await context.route('**/sw.js*', (route) => route.abort());
      await context.route('**/api/voice/groq/status', (route) =>
        route.fulfill({ json: { success: true, data: { available: true } } })
      );
      await context.route('**/api/voice/groq/transcribe?*', (route) => {
        uploads.push(route.request().postDataBuffer()!);
        return available
          ? route.fulfill({ json: { success: true, data: { text: transcript } } })
          : route.abort('internetdisconnected');
      });
      const page = await context.newPage();
      await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
      const mic = page.locator('#readingPaneMic');
      const composer = page.locator('#readingPaneInput');
      const queueNotice = page.getByText('Voice recording queued. Transcription will retry automatically.');
      const generation = () =>
        page.evaluate(() => (window as Window & { app: { _initGeneration: number } }).app._initGeneration);
      await mic.waitFor();
      await page.waitForFunction(() => window.eval("VoiceInput._resolveProvider() === 'groq'"));
      await mic.tap();
      await page.locator('#readingPaneMic.recording').waitFor();

      const before = await generation();
      await context.setOffline(true);
      await page.locator('#offlineBanner').waitFor();
      expect(await page.locator('#readingPaneMic.recording').isVisible()).toBe(true);
      await context.setOffline(false);
      await expect.poll(generation).toBeGreaterThan(before);
      expect(await page.locator('#readingPaneMic.recording').isVisible()).toBe(true);

      await context.setOffline(true);
      await page.locator('#offlineBanner').waitFor();
      await mic.tap();
      await queueNotice.waitFor();
      await expect.poll(() => uploads.length).toBeGreaterThan(0);
      expect(uploads[0].length).toBeGreaterThan(1000);
      expect(await composer.inputValue()).toBe('');

      // Reload with the page reachable but transcription still unavailable.
      await context.setOffline(false);
      await page.reload({ waitUntil: 'domcontentloaded' });
      await queueNotice.waitFor();
      expect(await composer.inputValue()).toBe('');

      available = true;
      await context.setOffline(true);
      await context.setOffline(false);
      await expect.poll(() => composer.inputValue()).toBe(transcript);
      expect(uploads.at(-1)).toEqual(uploads[0]);
      await queueNotice.waitFor({ state: 'hidden' });
      expect(await composer.inputValue()).toBe(transcript);
    } finally {
      await context.setOffline(false);
      if (sessionId) await context.request.delete(`${baseUrl}/api/sessions/${sessionId}`);
      await context.close();
    }
  }
);
