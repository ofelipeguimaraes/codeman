import fastifyCookie from '@fastify/cookie';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerAuthMiddleware, registerHostGuard } from '../../src/web/middleware/auth.js';
import { registerGroqVoiceRoutes } from '../../src/web/routes/groq-voice-routes.js';

const TEST_KEY = 'test-groq-credential';
const PASSWORD = 'test-codeman-password';
const AUTH = 'Basic ' + Buffer.from(`admin:${PASSWORD}`).toString('base64');
const STATUS = '/api/voice/groq/status';
const TRANSCRIBE = '/api/voice/groq/transcribe';
const AUDIO = Buffer.from('sample audio bytes');
const AUDIO_HEADERS = { authorization: AUTH, 'content-type': 'audio/webm;codecs=opus' };

let app: FastifyInstance;
const upstream = vi.fn<typeof fetch>();

beforeEach(async () => {
  vi.stubEnv('CODEMAN_USERNAME', 'admin');
  vi.stubEnv('CODEMAN_PASSWORD', PASSWORD);
  vi.stubEnv('CODEMAN_MULTIUSER', undefined);
  vi.stubEnv('CODEMAN_GROQ_API_KEY_FILE', undefined);
  vi.stubEnv('GROQ_API_KEY', TEST_KEY);
  upstream.mockReset();
  vi.stubGlobal('fetch', upstream);
  app = Fastify();
  await app.register(fastifyCookie);
  registerHostGuard(app, () => ({ bindHost: '127.0.0.1', allowedHosts: [] }));
  registerAuthMiddleware(app, false);
  app.addHook('onRequest', async (req) => {
    req.authUser = { username: 'member', role: 'user' };
  });
  registerGroqVoiceRoutes(app);
  await app.ready();
});

afterEach(async () => {
  await app.close();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('Groq voice', () => {
  it('reports availability without exposing the key', async () => {
    const res = await app.inject({ url: STATUS, headers: { authorization: AUTH } });
    expect(res.json()).toEqual({ success: true, data: { available: true } });
    expect(res.headers['cache-control']).toBe('no-store');
    vi.stubEnv('GROQ_API_KEY', undefined);
    const missing = await app.inject({ url: STATUS, headers: { authorization: AUTH } });
    expect(missing.json()).toEqual({ success: true, data: { available: false } });
    const upload = await app.inject({ method: 'POST', url: TRANSCRIBE, headers: AUDIO_HEADERS, payload: AUDIO });
    expect(upload.statusCode).toBe(503);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('forwards one completed upload and returns only the final text', async () => {
    upstream.mockResolvedValue(Response.json({ text: '  Hello, Codeman.  ' }));
    const res = await app.inject({
      method: 'POST',
      url: TRANSCRIBE + '?language=pt&keyterms=Codeman',
      headers: AUDIO_HEADERS,
      payload: AUDIO,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ success: true, data: { text: 'Hello, Codeman.' } });
    expect(upstream).toHaveBeenCalledOnce();
    const [url, init] = upstream.mock.calls[0];
    expect(url).toBe('https://api.groq.com/openai/v1/audio/transcriptions');
    expect(init?.headers).toEqual({ Authorization: 'Bearer ' + TEST_KEY });
    const form = init?.body as FormData;
    expect(form.get('model')).toBe('whisper-large-v3-turbo');
    expect(form.get('language')).toBe('pt');
    expect(form.get('prompt')).toBe('Codeman');
    const file = form.get('file') as File;
    expect(file.name).toBe('dictation.webm');
    expect(Buffer.from(await file.arrayBuffer())).toEqual(AUDIO);
  });

  it('blocks unauthenticated, cross-site, non-admin and oversized uploads before contacting Groq', async () => {
    const send = (headers: Record<string, string>, payload = AUDIO) =>
      app.inject({ method: 'POST', url: TRANSCRIBE, headers, payload });
    expect((await send({ 'content-type': 'audio/webm' })).statusCode).toBe(401);
    expect((await send({ ...AUDIO_HEADERS, origin: 'https://unrelated.example' })).statusCode).toBe(403);
    expect((await send(AUDIO_HEADERS, Buffer.alloc(8 * 1024 * 1024 + 1))).statusCode).toBe(413);
    vi.stubEnv('CODEMAN_MULTIUSER', '1');
    expect((await send(AUDIO_HEADERS)).statusCode).toBe(403);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('accepts a five-minute recording at a higher browser-selected bitrate', async () => {
    upstream.mockResolvedValue(Response.json({ text: 'Complete dictation.' }));
    const audio = Buffer.alloc((5 * 60 * 128_000) / 8);
    const res = await app.inject({
      method: 'POST',
      url: TRANSCRIBE,
      headers: { ...AUDIO_HEADERS, 'content-type': 'audio/mp4' },
      payload: audio,
    });
    expect(res.statusCode).toBe(200);
    const form = upstream.mock.calls[0][1]?.body as FormData;
    expect((form.get('file') as File).size).toBe(audio.length);
  });

  it('does not pass through the upstream error body', async () => {
    upstream.mockResolvedValue(Response.json({ error: TEST_KEY }, { status: 401 }));
    const res = await app.inject({ method: 'POST', url: TRANSCRIBE, headers: AUDIO_HEADERS, payload: AUDIO });
    expect(res.statusCode).toBe(502);
    expect(res.body).not.toContain(TEST_KEY);
    expect(res.body).toContain('rejected the API key');
  });
});
