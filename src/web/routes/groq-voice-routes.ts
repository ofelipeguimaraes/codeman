import { readFile } from 'node:fs/promises';
import type { FastifyInstance } from 'fastify';
import { MAX_CONCURRENT_STREAMS } from '../../config/voice.js';
import { ApiErrorCode, createErrorResponse } from '../../types.js';
import { isAdmin, requireAdmin } from '../route-helpers.js';

const GROQ_TRANSCRIPTIONS_URL = 'https://api.groq.com/openai/v1/audio/transcriptions';
// Five minutes at 128 kbps already exceed 4 MiB. MediaRecorder can choose
// a higher bitrate than requested, so allow room for those recordings too.
const MAX_AUDIO_BYTES = 8 * 1024 * 1024;
const TRANSCRIPTION_TIMEOUT_MS = 25_000;
const AUDIO_EXTENSIONS = new Map([
  ['audio/webm', 'webm'],
  ['audio/mp4', 'm4a'],
  ['audio/ogg', 'ogg'],
  ['audio/wav', 'wav'],
]);

async function readGroqKey(): Promise<string> {
  const keyFile = process.env.CODEMAN_GROQ_API_KEY_FILE;
  if (!keyFile) return process.env.GROQ_API_KEY?.trim() || '';
  try {
    return (await readFile(keyFile, 'utf8')).trim();
  } catch {
    return '';
  }
}

export function registerGroqVoiceRoutes(app: FastifyInstance): void {
  let activeTranscriptions = 0;

  // The installation key pays for every request. In multi-user mode only the
  // server's administrators may use this provider.
  app.get('/api/voice/groq/status', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    return { success: true, data: { available: isAdmin(req) && Boolean(await readGroqKey()) } };
  });

  // Scoped parser: audio uploads are only accepted by this route. It inherits
  // the global auth, Host and Origin hooks from the web server.
  app.register(async (routes) => {
    routes.addContentTypeParser(
      /^audio\/(?:webm|mp4|ogg|wav)(?:\s*;|$)/i,
      { parseAs: 'buffer' },
      (_req, body, done) => {
        done(null, body);
      }
    );

    routes.post<{ Body: Buffer; Querystring: { language?: string; keyterms?: string } }>(
      '/api/voice/groq/transcribe',
      {
        bodyLimit: MAX_AUDIO_BYTES,
        onRequest: async (req, reply) => {
          requireAdmin(req, reply);
        },
        schema: {
          querystring: {
            type: 'object',
            properties: {
              language: { type: 'string', pattern: '^[a-z]{2}$' },
              keyterms: { type: 'string', maxLength: 500 },
            },
          },
        },
      },
      async (req, reply) => {
        reply.header('Cache-Control', 'no-store');
        const mediaType = req.headers['content-type']?.split(';')[0].trim().toLowerCase() || '';
        const extension = AUDIO_EXTENSIONS.get(mediaType);
        if (!extension || !Buffer.isBuffer(req.body) || !req.body.length) {
          return reply
            .code(400)
            .send(createErrorResponse(ApiErrorCode.INVALID_INPUT, 'A supported audio recording is required.'));
        }
        if (activeTranscriptions >= MAX_CONCURRENT_STREAMS) {
          return reply
            .code(429)
            .send(createErrorResponse(ApiErrorCode.RATE_LIMITED, 'Too many Groq transcriptions in progress.'));
        }

        activeTranscriptions++;
        const client = new AbortController();
        const abort = () => client.abort();
        reply.raw.once('close', abort);
        try {
          const apiKey = await readGroqKey();
          if (!apiKey) {
            return reply
              .code(503)
              .send(createErrorResponse(ApiErrorCode.OPERATION_FAILED, 'No Groq API key configured on this server.'));
          }
          const form = new FormData();
          form.set('file', new Blob([Uint8Array.from(req.body)], { type: mediaType }), `dictation.${extension}`);
          form.set('model', 'whisper-large-v3-turbo');
          form.set('response_format', 'json');
          if (req.query.language) form.set('language', req.query.language);
          if (req.query.keyterms?.trim()) form.set('prompt', req.query.keyterms.trim());

          const response = await fetch(GROQ_TRANSCRIPTIONS_URL, {
            method: 'POST',
            headers: { Authorization: `Bearer ${apiKey}` },
            body: form,
            redirect: 'error',
            signal: AbortSignal.any([client.signal, AbortSignal.timeout(TRANSCRIPTION_TIMEOUT_MS)]),
          });
          if (!response.ok) {
            // Do not return an upstream payload or error, which could contain credentials.
            await response.body?.cancel();
            if (response.status === 429) {
              return reply
                .code(429)
                .send(createErrorResponse(ApiErrorCode.RATE_LIMITED, 'Groq rate limit reached. Try again shortly.'));
            }
            const message =
              response.status === 401 || response.status === 403
                ? 'Groq rejected the API key configured on this server.'
                : 'Groq could not transcribe this recording.';
            return reply.code(502).send(createErrorResponse(ApiErrorCode.OPERATION_FAILED, message));
          }
          const result = (await response.json()) as { text?: unknown } | null;
          if (typeof result?.text !== 'string') throw new Error('Invalid transcription response');
          return { success: true, data: { text: result.text.trim() } };
        } catch {
          return reply
            .code(502)
            .send(createErrorResponse(ApiErrorCode.OPERATION_FAILED, 'Could not get a transcription from Groq.'));
        } finally {
          reply.raw.removeListener('close', abort);
          activeTranscriptions--;
        }
      }
    );
  });
}
