import { afterAll, beforeAll, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WebServer } from '../../src/web/server.js';
import { REPRESENTATIVE_DEVICES } from './devices.js';
import { closeAllBrowsers, createDeviceContext } from './helpers/browser.js';
import { createTestServer, stopTestServer } from './helpers/server.js';

declare const VoiceInput: { _groqAvailable: boolean; _groqDraftOwner(): string | null };

const audioMode = () => (navigator as Navigator & { audioSession: { type: string } }).audioSession.type;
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

it.each(['chromium', 'webkit'] as const)('hands response playback over to Groq dictation on %s', async (engine) => {
  const context = await createDeviceContext(REPRESENTATIVE_DEVICES['standard-phone'], engine);
  const workDir = await mkdtemp(join(tmpdir(), 'codeman-voice-draft-'));
  let sessionId: string | undefined;
  let releaseSynthesis = () => {};
  const pendingSynthesis = new Promise<void>((resolve) => { releaseSynthesis = resolve; });
  try {
    const response = await context.request.post(`${baseUrl}/api/sessions`, {
      data: { mode: 'claude', name: 'Audio session test', workingDir: workDir },
    });
    const result = await response.json();
    expect(result.success).toBe(true);
    sessionId = result.data.session.id;
    const settings = await context.request.put(`${baseUrl}/api/settings/preferences`, {
      data: { settings: { skin: 'claude-like-dark', language: 'en' } },
    });
    expect(settings.ok()).toBe(true);

    await context.addInitScript((id) => {
      localStorage.setItem('codeman-active-session', id!);
      localStorage.setItem('codeman-app-settings-mobile', JSON.stringify({ skin: 'claude-like-dark' }));
      localStorage.setItem('codeman-voice-settings', JSON.stringify({ provider: 'groq', silenceTimeout: 0 }));
      localStorage.setItem('codeman:readAloud', JSON.stringify({ provider: 'edge', language: 'en-US', voice: '' }));
      const audioSession = { type: 'auto' };
      Object.defineProperty(navigator, 'audioSession', { configurable: true, value: audioSession });
      Object.defineProperty(navigator, 'mediaDevices', {
        configurable: true,
        value: {
          async getUserMedia() {
            // Model WebKit's capture guard and give the real MediaRecorder a synthetic mic.
            if (!['auto', 'play-and-record'].includes(audioSession.type)) {
              throw new DOMException('AudioSession category is not compatible with audio capture.', 'InvalidStateError');
            }
            const audio = new AudioContext();
            const oscillator = audio.createOscillator();
            const destination = audio.createMediaStreamDestination();
            oscillator.connect(destination);
            oscillator.start();
            await audio.resume();
            const [track] = destination.stream.getAudioTracks();
            const stop = track.stop.bind(track);
            track.stop = () => {
              stop();
              if (audio.state !== 'closed') void audio.close();
            };
            return destination.stream;
          },
        },
      });
    }, sessionId);

    const transcript = 'Dictation arrived after playback.';
    await context.route('**/sw.js*', (route) => route.abort());
    await context.route('**/api/sessions/*/interactive', (route) => route.fulfill({ json: { success: true } }));
    await context.route((url) => url.pathname.endsWith('/last-response'), (route) =>
      route.fulfill({ json: { success: true, data: { messages: [{ role: 'assistant', text: 'Play this reply.' }] } } })
    );
    await context.route('**/api/voice/read-aloud/voices', (route) =>
      route.fulfill({ json: { success: true, data: [{ id: 'en-US-AvaNeural', language: 'en-US', name: 'Ava' }] } })
    );
    await context.route('**/api/voice/read-aloud/synthesize', async (route) => {
      await pendingSynthesis;
      await route.abort().catch(() => {});
    });
    await context.route('**/api/voice/groq/status', (route) =>
      route.fulfill({ json: { success: true, data: { available: true } } })
    );
    await context.route('**/api/voice/groq/transcribe?*', (route) =>
      route.fulfill({ json: { success: true, data: { text: transcript } } })
    );
    await context.route('**/api/sessions/*/input', (route) =>
      route.fulfill({ json: { success: true } })
    );

    const page = await context.newPage();
    await page.goto(`${baseUrl}/#session=${sessionId}`, { waitUntil: 'domcontentloaded' });
    const mic = page.locator('#readingPaneMic');
    const send = page.locator('#readingPaneSend');
    const play = page.locator('[data-read-aloud]');
    await page.waitForFunction(() => VoiceInput._groqAvailable && !!VoiceInput._groqDraftOwner());
    const micBounds = (await mic.boundingBox())!;
    const sendBounds = (await send.boundingBox())!;
    expect(micBounds.width).toBe(36);
    expect(micBounds.height).toBe(36);
    expect(sendBounds.x - (micBounds.x + micBounds.width)).toBeGreaterThanOrEqual(6);
    await play.tap();
    expect(await play.getAttribute('aria-busy')).toBe('true');
    expect(await play.evaluate((button) => getComputedStyle(button, '::after').animationName)).toBe('voice-ring-turn');
    expect(await page.evaluate(audioMode)).toBe('playback');

    await mic.tap();
    await page.locator('#readingPaneMic.recording').waitFor({ timeout: 5000 });
    await expect.poll(async () => (await mic.boundingBox())!.width).toBe(64);
    expect(await page.evaluate(audioMode)).toBe('play-and-record');
    expect(await play.getAttribute('aria-busy')).toBeNull();
    expect(await play.getAttribute('data-read-aloud-state')).toBe('idle');
    releaseSynthesis();

    await play.tap();
    await page.getByText('Finish dictating before playing a response.').waitFor();
    expect(await page.evaluate(audioMode)).toBe('play-and-record');
    await mic.tap();
    const input = page.locator('#readingPaneInput');
    const preview = page.locator('#readingPaneDraftPreview');
    await expect.poll(() => preview.inputValue()).toBe(transcript);
    expect(await input.isVisible()).toBe(false);
    expect(await input.inputValue()).toBe(transcript);
    expect(await page.evaluate(audioMode)).toBe('auto');
    const sent = page.waitForRequest((request) =>
      request.method() === 'POST' && request.url().endsWith(`/api/sessions/${sessionId}/input`)
    );
    await send.tap();
    expect((await sent).postDataJSON().input).toBe(`${transcript}\r`);
    expect(await preview.inputValue()).toBe('');
    expect(await input.isVisible()).toBe(false);
  } finally {
    releaseSynthesis();
    if (sessionId) await context.request.delete(`${baseUrl}/api/sessions/${sessionId}`);
    await context.close();
    await rm(workDir, { recursive: true, force: true });
  }
});
