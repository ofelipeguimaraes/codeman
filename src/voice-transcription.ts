/**
 * @fileoverview Server-side transcription of a finished recording: Groq first, Deepgram when Groq
 * has no key, fails or is rate limited. Used by the Telegram topics bridge for voice messages.
 *
 * Keys come from a file named by `CODEMAN_GROQ_API_KEY_FILE` / `CODEMAN_DEEPGRAM_API_KEY_FILE`, else
 * from `GROQ_API_KEY` / `DEEPGRAM_API_KEY`. They are never returned, logged or put in an error, and
 * an upstream error body is dropped unread for the same reason.
 *
 * @module voice-transcription
 */
import { readFile } from 'node:fs/promises';

export const GROQ_TRANSCRIPTIONS_URL = 'https://api.groq.com/openai/v1/audio/transcriptions';
const DEEPGRAM_URL = 'https://api.deepgram.com/v1/listen';
const TIMEOUT_MS = 60_000;

async function readKey(fileVar: string, valueVar: string): Promise<string> {
  const file = process.env[fileVar];
  if (!file) return process.env[valueVar]?.trim() || '';
  try {
    return (await readFile(file, 'utf8')).trim();
  } catch {
    return '';
  }
}

export const readGroqKey = (): Promise<string> => readKey('CODEMAN_GROQ_API_KEY_FILE', 'GROQ_API_KEY');
export const readDeepgramKey = (): Promise<string> => readKey('CODEMAN_DEEPGRAM_API_KEY_FILE', 'DEEPGRAM_API_KEY');

export interface Recording {
  data: Uint8Array<ArrayBuffer>;
  mimeType: string;
  /** Groq picks the decoder from the file name's extension. */
  fileName: string;
}

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

async function groq(rec: Recording, language: string, key: string, fetchImpl: Fetch): Promise<string> {
  const form = new FormData();
  form.set('file', new Blob([rec.data], { type: rec.mimeType }), rec.fileName);
  form.set('model', 'whisper-large-v3-turbo');
  form.set('response_format', 'json');
  form.set('language', language.split('-')[0]);
  const res = await fetchImpl(GROQ_TRANSCRIPTIONS_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}` },
    body: form,
    redirect: 'error',
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`Groq HTTP ${res.status}`);
  }
  const body = (await res.json()) as { text?: unknown } | null;
  if (typeof body?.text !== 'string') throw new Error('Groq: unexpected response');
  return body.text.trim();
}

async function deepgram(rec: Recording, language: string, key: string, fetchImpl: Fetch): Promise<string> {
  const query = new URLSearchParams({ model: 'nova-3', language, smart_format: 'true' });
  const res = await fetchImpl(`${DEEPGRAM_URL}?${query}`, {
    method: 'POST',
    headers: { Authorization: `Token ${key}`, 'Content-Type': rec.mimeType },
    body: rec.data,
    redirect: 'error',
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`Deepgram HTTP ${res.status}`);
  }
  const body = (await res.json()) as {
    results?: { channels?: { alternatives?: { transcript?: unknown }[] }[] };
  } | null;
  const text = body?.results?.channels?.[0]?.alternatives?.[0]?.transcript;
  if (typeof text !== 'string') throw new Error('Deepgram: unexpected response');
  return text.trim();
}

/** The transcript ('' for silence), or null when no provider could answer. Never throws. */
export async function transcribeRecording(
  rec: Recording,
  language: string,
  fetchImpl: Fetch = fetch
): Promise<string | null> {
  for (const [readProviderKey, run] of [
    [readGroqKey, groq],
    [readDeepgramKey, deepgram],
  ] as const) {
    const key = await readProviderKey();
    if (!key) continue;
    try {
      return await run(rec, language, key, fetchImpl);
    } catch {
      // the next provider, if there is one
    }
  }
  return null;
}
