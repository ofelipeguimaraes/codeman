// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { transcribeRecording } from '../src/voice-transcription.js';

const rec = { data: new Uint8Array([1]), mimeType: 'audio/ogg', fileName: 'audio.ogg' };
const heard = (transcript: string) =>
  Response.json({ results: { channels: [{ alternatives: [{ transcript }] }] } });

beforeEach(() => {
  vi.stubEnv('CODEMAN_GROQ_API_KEY_FILE', '');
  vi.stubEnv('CODEMAN_DEEPGRAM_API_KEY_FILE', '');
  vi.stubEnv('GROQ_API_KEY', 'groq-key');
  vi.stubEnv('DEEPGRAM_API_KEY', 'deepgram-key');
});
afterEach(() => vi.unstubAllEnvs());

it('uses Groq and leaves Deepgram alone when it answers', async () => {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ text: ' olá ' }));
  expect(await transcribeRecording(rec, 'pt-BR', fetch)).toBe('olá');
  expect(fetch).toHaveBeenCalledOnce();
  expect((fetch.mock.calls[0][1].body as FormData).get('language')).toBe('pt');
});

it('falls back to Deepgram when Groq is rate limited or has no key', async () => {
  const fetch = vi.fn(async (url: string, _init: RequestInit) =>
    url.includes('groq') ? new Response('limit', { status: 429 }) : heard('olá')
  );
  expect(await transcribeRecording(rec, 'pt-BR', fetch)).toBe('olá');
  expect(fetch.mock.calls[1][0]).toContain('language=pt-BR');
  vi.stubEnv('GROQ_API_KEY', '');
  fetch.mockClear();
  expect(await transcribeRecording(rec, 'pt-BR', fetch)).toBe('olá');
  expect(fetch).toHaveBeenCalledOnce();
});

it('answers null when nobody could transcribe', async () => {
  const fetch = vi.fn(async () => Promise.reject(new Error('down')));
  expect(await transcribeRecording(rec, 'pt-BR', fetch)).toBeNull();
});
