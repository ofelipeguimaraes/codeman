import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { dataPath } from '../../config/instance.js';
import { ApiErrorCode, createErrorResponse } from '../../types.js';
import { ownerFor } from '../route-helpers.js';

const PATH = '/api/voice/read-aloud/xai';
const XAI_TTS_URL = 'https://api.x.ai/v1/tts';
const LANGUAGES = [
  'ar-EG',
  'ar-SA',
  'ar-AE',
  'bn',
  'de',
  'en',
  'es-MX',
  'es-ES',
  'fr',
  'hi',
  'id',
  'it',
  'ja',
  'ko',
  'pt-BR',
  'pt-PT',
  'ru',
  'tr',
  'vi',
  'zh',
];
const catalogSchema = z.object({ voices: z.array(z.object({ voice_id: z.string(), name: z.string() })) });

function xaiLanguage(locale: string): string {
  const lower = locale.toLowerCase();
  const base = lower.split('-')[0];
  return (
    LANGUAGES.find((code) => code.toLowerCase() === lower) ??
    LANGUAGES.find((code) => code.toLowerCase().split('-')[0] === base) ??
    'auto'
  );
}

function keyPath(req: FastifyRequest): string {
  const owner = ownerFor(req);
  const name = owner === undefined ? 'single-user' : createHash('sha256').update(owner).digest('hex');
  return dataPath('xai-tts-credentials', `${name}.key`);
}

async function readKey(path: string): Promise<string> {
  try {
    return (await readFile(path, 'utf8')).trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw error;
  }
}

async function saveKey(path: string, key: string | null): Promise<void> {
  if (key === null) {
    await rm(path, { force: true });
    return;
  }
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, key, { mode: 0o600, flag: 'wx' });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true }).catch(() => {});
  }
}

function xaiRequest(url: string, key: string, signal: AbortSignal, body?: object): Promise<Response> {
  return fetch(url, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${key}`, ...(body && { 'Content-Type': 'application/json' }) },
    body: body && JSON.stringify(body),
    redirect: 'error',
    signal,
  });
}

function failure(reply: FastifyReply, status: number, message: string) {
  const code = status === 429 ? ApiErrorCode.RATE_LIMITED : ApiErrorCode.OPERATION_FAILED;
  return reply.code(status).send(createErrorResponse(code, message));
}

async function upstreamFailure(reply: FastifyReply, response: Response) {
  await response.body?.cancel();
  if (response.status === 401 || response.status === 403) return failure(reply, 422, 'xAI rejected the API key.');
  if (response.status === 429) return failure(reply, 429, 'xAI rate limit reached. Try again shortly.');
  return failure(reply, 502, 'xAI speech service is unavailable.');
}

async function fetchCatalog(key: string) {
  const response = await xaiRequest(`${XAI_TTS_URL}/voices`, key, AbortSignal.timeout(8_000));
  if (!response.ok) return { response };
  const { voices } = catalogSchema.parse(await response.json());
  return { voices: voices.map(({ voice_id: id, name }) => ({ id, name })) };
}

export function registerXaiReadAloudRoutes(app: FastifyInstance): void {
  let activeRequests = 0;

  app.get(`${PATH}/voices`, async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    try {
      const key = await readKey(keyPath(req));
      if (!key) return { success: true, data: { configured: false, languages: LANGUAGES, voices: [] } };
      const result = await fetchCatalog(key);
      if (result.response) return upstreamFailure(reply, result.response);
      return { success: true, data: { configured: true, languages: LANGUAGES, voices: result.voices } };
    } catch {
      return failure(reply, 502, 'xAI speech service is unavailable.');
    }
  });

  app.put<{ Body: { apiKey: string | null } }>(
    `${PATH}/key`,
    {
      bodyLimit: 2_048,
      schema: {
        body: {
          type: 'object',
          required: ['apiKey'],
          properties: { apiKey: { anyOf: [{ type: 'string', pattern: '^[!-~]{1,512}$' }, { type: 'null' }] } },
        },
      },
    },
    async (req, reply) => {
      reply.header('Cache-Control', 'no-store');
      const { apiKey } = req.body;
      let voices: Array<{ id: string; name: string }> = [];
      if (apiKey !== null) {
        try {
          const result = await fetchCatalog(apiKey);
          if (result.response) return upstreamFailure(reply, result.response);
          voices = result.voices;
        } catch {
          return failure(reply, 502, 'xAI speech service is unavailable.');
        }
      }
      try {
        await saveKey(keyPath(req), apiKey);
        return { success: true, data: { configured: apiKey !== null, languages: LANGUAGES, voices } };
      } catch {
        return failure(reply, 500, 'Could not save the xAI API key.');
      }
    }
  );

  app.post<{ Body: { text: string; language: string; voice?: string } }>(
    `${PATH}/synthesize`,
    {
      bodyLimit: 32 * 1024,
      schema: {
        body: {
          type: 'object',
          required: ['text', 'language'],
          properties: {
            text: { type: 'string', minLength: 1, maxLength: 4_000, pattern: '\\S' },
            language: { type: 'string', pattern: '^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})*$', maxLength: 35 },
            voice: { type: 'string', pattern: '^[a-zA-Z0-9_-]{1,200}$' },
          },
        },
      },
    },
    async (req, reply) => {
      reply.header('Cache-Control', 'no-store');
      if (activeRequests >= 4) return failure(reply, 429, 'Too many xAI readings in progress.');
      activeRequests++;
      const client = new AbortController();
      const abort = () => client.abort();
      reply.raw.once('close', abort);
      try {
        const key = await readKey(keyPath(req));
        if (!key) return failure(reply, 409, 'Add an xAI API key in Read aloud settings.');
        const { text, language, voice } = req.body;
        const signal = AbortSignal.any([client.signal, AbortSignal.timeout(25_000)]);
        const response = await xaiRequest(XAI_TTS_URL, key, signal, {
          text,
          language: xaiLanguage(language),
          voice_id: voice,
        });
        if (!response.ok) return upstreamFailure(reply, response);
        const audio = Buffer.from(await response.arrayBuffer());
        if (!audio.length) return failure(reply, 502, 'xAI speech service is unavailable.');
        return reply.type('audio/mpeg').send(audio);
      } catch {
        if (reply.raw.destroyed) return;
        return failure(reply, 502, 'xAI speech service is unavailable.');
      } finally {
        activeRequests--;
        reply.raw.off('close', abort);
      }
    }
  );
}
