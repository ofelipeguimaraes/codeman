import type { FastifyInstance } from 'fastify';
import { EdgeTTS } from 'node-edge-tts';
import { TRUSTED_CLIENT_TOKEN } from 'node-edge-tts/dist/drm.js';
import { ApiErrorCode, createErrorResponse } from '../../types.js';

const MAX_CHUNK_LENGTH = 4_000;
const MAX_ACTIVE_REQUESTS = 4;
const VOICE_ID_PATTERN = '^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})+-[A-Za-z0-9]+Neural$';
const VOICE_CATALOG_URL = 'https://speech.platform.bing.com/consumer/speech/synthesize/readaloud/voices/list';

interface EdgeVoice {
  ShortName: string;
  Locale: string;
}

async function fetchEdgeVoices() {
  const url = new URL(VOICE_CATALOG_URL);
  // Reuse the Edge client's shared public identifier from the synthesis library.
  url.searchParams.set('trustedclienttoken', TRUSTED_CLIENT_TOKEN);
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(8_000) });
  if (!response.ok) throw new Error('Edge voice catalog unavailable');
  const voices = (await response.json()) as EdgeVoice[];
  return voices.map(({ ShortName: id, Locale: language }) => ({
    id,
    language,
    name: id
      .slice(language.length + 1)
      .replace(/MultilingualNeural$/, ' (Multilingual)')
      .replace(/Neural$/, ''),
  }));
}

export function registerReadAloudRoutes(app: FastifyInstance): void {
  let catalog: ReturnType<typeof fetchEdgeVoices> | undefined;
  let catalogExpires = 0;
  let activeRequests = 0;

  app.get('/api/voice/read-aloud/voices', async (_req, reply) => {
    try {
      if (Date.now() >= catalogExpires) catalog = undefined;
      if (!catalog) {
        catalogExpires = Date.now() + 60 * 60 * 1000;
        catalog = fetchEdgeVoices().catch((error) => {
          catalog = undefined;
          throw error;
        });
      }
      return { success: true, data: await catalog };
    } catch {
      return reply
        .code(502)
        .send(createErrorResponse(ApiErrorCode.OPERATION_FAILED, 'Microsoft Edge voices are unavailable.'));
    }
  });

  app.post<{ Body: { text: string; voice: string } }>(
    '/api/voice/read-aloud/synthesize',
    {
      bodyLimit: 32 * 1024,
      schema: {
        body: {
          type: 'object',
          required: ['text', 'voice'],
          properties: {
            text: { type: 'string', minLength: 1, maxLength: MAX_CHUNK_LENGTH, pattern: '\\S' },
            voice: { type: 'string', pattern: VOICE_ID_PATTERN, maxLength: 85 },
          },
        },
      },
    },
    async (req, reply) => {
      reply.header('Cache-Control', 'no-store');
      if (activeRequests >= MAX_ACTIVE_REQUESTS) {
        return reply.code(429).send(createErrorResponse(ApiErrorCode.RATE_LIMITED, 'Too many readings in progress.'));
      }

      activeRequests++;
      const { text, voice } = req.body;
      const lang = voice.slice(0, voice.lastIndexOf('-'));
      const tts = new EdgeTTS({ voice, lang, timeout: 25_000 });
      try {
        const chunks: Buffer[] = [];
        // Breaking the iteration closes the upstream connection. When no data arrives,
        // the library's total deadline also covers connection and synthesis.
        for await (const chunk of tts.streamAudio(text)) {
          if (reply.raw.destroyed) return;
          if (Buffer.isBuffer(chunk)) chunks.push(chunk);
        }
        if (!chunks.length) throw new Error('Edge returned no audio');
        return reply.type('audio/mpeg').send(Buffer.concat(chunks));
      } catch {
        if (reply.raw.destroyed) return;
        return reply
          .code(502)
          .send(createErrorResponse(ApiErrorCode.OPERATION_FAILED, 'Microsoft Edge could not generate the audio.'));
      } finally {
        activeRequests--;
      }
    }
  );
}
