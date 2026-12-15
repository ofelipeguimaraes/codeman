import { stat } from 'node:fs/promises';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { dataPath } from '../../src/config/instance.js';
import { registerXaiReadAloudRoutes } from '../../src/web/routes/xai-read-aloud-routes.js';
import { isSensitivePath } from '../../src/web/sensitive-path.js';

const PATH = '/api/voice/read-aloud/xai';
const KEY = 'test-xai-key';
const upstream = vi.fn<typeof fetch>();
let app: FastifyInstance;

function catalog() {
  return Response.json({ voices: [{ voice_id: 'eve', name: 'Eve', language: 'multilingual' }] });
}

function save(apiKey: string | null, username = 'felipe') {
  return app.inject({ method: 'PUT', url: `${PATH}/key`, headers: { 'test-owner': username }, payload: { apiKey } });
}

beforeEach(() => {
  vi.stubEnv('CODEMAN_MULTIUSER', 'true');
  vi.stubGlobal('fetch', upstream.mockReset());
  app = Fastify();
  app.addHook('onRequest', async (req) => {
    req.authUser = { username: String(req.headers['test-owner'] ?? 'felipe'), role: 'user' };
  });
  registerXaiReadAloudRoutes(app);
});

afterEach(async () => {
  await app.close();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it('saves a validated key for its owner, keeps it private and supports removal', async () => {
  upstream.mockImplementation(async () => catalog());
  const saved = await save(KEY);
  expect(saved.statusCode).toBe(200);
  expect(saved.body).not.toContain(KEY);
  expect(saved.headers['cache-control']).toBe('no-store');
  expect(saved.json().data.languages).toContain('pt-BR');
  const url = `${PATH}/voices`;
  expect((await app.inject({ url })).json().data).toMatchObject({ configured: true, voices: [{ id: 'eve', name: 'Eve' }] });
  expect((await app.inject({ url, headers: { 'test-owner': 'other' } })).json().data.configured).toBe(false);
  expect(await stat(dataPath('xai-tts-credentials')).then((info) => info.mode & 0o777)).toBe(0o700);
  expect(isSensitivePath(dataPath('xai-tts-credentials', 'single-user.key'))).toBe(true);

  upstream.mockResolvedValueOnce(new Response('upstream rejected input', { status: 401 }));
  expect((await save('invalid-new-key')).statusCode).toBe(422);
  await app.inject({ url });
  expect(upstream.mock.lastCall?.[1]?.headers).toMatchObject({ Authorization: `Bearer ${KEY}` });

  expect((await save(null)).statusCode).toBe(200);
  expect((await app.inject({ url })).json().data.configured).toBe(false);
});

it('generates MP3 using the saved key and a supported locale', async () => {
  upstream.mockResolvedValueOnce(catalog());
  expect((await save(KEY)).statusCode).toBe(200);
  upstream.mockResolvedValueOnce(new Response(Uint8Array.of(1, 2, 3)));
  const url = `${PATH}/synthesize`;
  const payload = { text: 'Olá, Codeman!', language: 'pt-br', voice: 'eve' };
  const res = await app.inject({ method: 'POST', url, payload });
  expect(res.statusCode).toBe(200);
  expect(res.headers['content-type']).toBe('audio/mpeg');
  expect(res.rawPayload).toEqual(Buffer.from([1, 2, 3]));
  const [target, init] = upstream.mock.lastCall!;
  expect(target).toBe('https://api.x.ai/v1/tts');
  expect(init?.headers).toMatchObject({ Authorization: `Bearer ${KEY}` });
  expect(JSON.parse(String(init?.body))).toEqual({ text: payload.text, language: 'pt-BR', voice_id: 'eve' });

  const missing = await app.inject({ method: 'POST', url, payload, headers: { 'test-owner': 'other' } });
  expect(missing.statusCode).toBe(409);
  expect(upstream).toHaveBeenCalledTimes(2);
});
