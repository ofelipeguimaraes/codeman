import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { plainFrame } from './session-submit-verifier.js';
import type { WebhookFetch } from './webhook-notify.js';

interface TelegramConfig {
  enabled: boolean;
  token: string;
  chatId: string;
}

interface AlertSession {
  id: string;
  name: string;
  mode: string;
  lastSubmitAt: number;
}

type Failure = 'auth' | 'limit' | 'unavailable' | 'api' | 'session';
type Delivery = { ok: true } | { ok: false; error: string };

const DEFAULT_CONFIG: TelegramConfig = { enabled: false, token: '', chatId: '' };
const TOKEN = /^\d{1,20}:[A-Za-z0-9_-]{20,128}$/;
const CHAT_ID = /^-?[1-9]\d{0,15}$/;
const API_ERROR_HINT =
  /■|API\s*Error|usage limit|hit your limit|not logged in|invalid API key|unexpected status|\/login/i;
const FAILURE_TEXT: Record<Failure, string> = {
  auth: 'A API recusou a autenticação. Confira o login ou a chave de API.',
  limit: 'O limite de uso da API foi atingido.',
  unavailable: 'A API do modelo está indisponível ou a conexão foi interrompida.',
  api: 'A API do modelo retornou um erro e a solicitação não foi concluída.',
  session: 'A sessão encontrou um erro e não conseguiu continuar.',
};

function isSupported(mode: string): boolean {
  return mode === 'codex' || mode === 'claude';
}

function failureKind(message: string, fallback: Failure): Failure {
  if (
    /^(?:API Error:\s*)?(?:401|403)\b|(?:unexpected status|HTTP)\s+(?:401|403)\b|\b(?:unauthorized|forbidden|authentication[_ ](?:error|failed)|oauth_org_not_allowed|cloud_credential_error|invalid[_ ]api[_ ]key|not logged in|token expired|access token could not be refreshed)\b/i.test(
      message
    )
  ) {
    return 'auth';
  }
  if (
    /^(?:API Error:\s*)?429\b|(?:unexpected status|HTTP)\s+429\b|\b(?:rate[_ ]limit(?:[_ ]exceeded|_error)?|usage limit|usage_limit_reached|hit your limit|quota exceeded|insufficient_quota|max_output_tokens)\b/i.test(
      message
    )
  ) {
    return 'limit';
  }
  if (
    /^(?:API Error:\s*)?5\d\d\b|(?:unexpected status|HTTP)\s+5\d\d\b|\b(?:server_error|overloaded(?:_error)?|at capacity|unavailable|request timed out|stream disconnected|connection (?:refused|reset|error)|error sending request|unable to connect)\b/i.test(
      message
    )
  ) {
    return 'unavailable';
  }
  return fallback;
}

/** Scan the rendered lines near the CLI composer. Tool output and transient reconnect rows use different prefixes. */
export function providerFailure(mode: string, frame: string): Failure | null {
  if (!isSupported(mode)) return null;
  const lines = plainFrame(frame.slice(-8192))
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(-24);
  for (const line of lines.reverse()) {
    if (mode === 'codex' && /^(?:[•·]\s*)?Reconnecting(?:…|\.{3})/i.test(line)) return null;
    if (mode === 'codex' && line.startsWith('■')) {
      const message = line.slice(1).trim();
      const kind = failureKind(message, 'api');
      if (kind !== 'api' || /^(?:API Error:|unexpected status\s+\d{3}\b)/i.test(message)) return kind;
    }
    if (mode !== 'claude') continue;
    const message = line.replace(/^⎿\s*/, '');
    if (/^API Error:/i.test(message)) {
      // The CLI can show an API error together with its own live retry countdown.
      return /\bretrying\b/i.test(message) ? null : failureKind(message, 'api');
    }
    if (/^(?:Invalid API key\b|Not logged in\b|Please run \/login\b)/i.test(message)) return 'auth';
    if (/^(?:You(?:'|’)ve hit your limit\b|Claude (?:AI )?usage limit reached\b)/i.test(message)) return 'limit';
  }
  return null;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, 500);
}

export function telegramFailureText(session: Pick<AlertSession, 'name' | 'mode'>, host: string, kind: Failure): string {
  // The description is the same suffix the tab shows (see parseSessionPrefix in app.js).
  const description = /^(?:w|s)\d+-[a-zA-Z0-9_-]+: (.+)$/s.exec(session.name)?.[1]?.trim();
  const harness = session.mode === 'codex' ? 'Codex' : 'Claude Code';
  const marker = kind === 'limit' ? '🟠' : '🔴';
  return `${marker} Falha na sessão (${harness})\nComputador: ${oneLine(host)}\nSessão: ${oneLine(description || session.name)}\nErro: ${FAILURE_TEXT[kind]}`;
}

export class TelegramAlerts {
  private readonly path: string;
  private config = DEFAULT_CONFIG;
  private loading?: Promise<void>;
  private writes: Promise<unknown> = Promise.resolve();
  private lastResult: Delivery | null = null;
  private readonly pending = new Map<string, NodeJS.Timeout>();
  private readonly reported = new Map<string, Partial<Record<Failure, { turn: number; at: number }>>>();
  private deliveryQueue: Promise<unknown> = Promise.resolve();
  private stopped = false;

  constructor(
    configDir: string,
    private readonly fetchImpl: WebhookFetch,
    private readonly hostTitle: () => Promise<string>
  ) {
    this.path = join(configDir, 'telegram-alerts.json');
  }

  load(): Promise<void> {
    return (this.loading ??= (async () => {
      try {
        const raw = JSON.parse(await readFile(this.path, 'utf8')) as Partial<TelegramConfig> | null;
        const token = typeof raw?.token === 'string' && TOKEN.test(raw.token) ? raw.token : '';
        const chatId = typeof raw?.chatId === 'string' && CHAT_ID.test(raw.chatId) ? raw.chatId : '';
        this.config = { token, chatId, enabled: !!(token && chatId && raw?.enabled === true) };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    })());
  }

  async status() {
    await this.load();
    return {
      enabled: this.config.enabled,
      hasToken: !!this.config.token,
      chatId: this.config.chatId,
      lastResult: this.lastResult,
    };
  }

  update(patch: Partial<TelegramConfig>): Promise<string | undefined> {
    const write = this.writes.then(async () => {
      await this.load();
      const next = { ...this.config, ...patch };
      if (next.token && !TOKEN.test(next.token)) return 'O token do bot do Telegram é inválido.';
      if (next.chatId && (!CHAT_ID.test(next.chatId) || !Number.isSafeInteger(Number(next.chatId)))) {
        return 'Informe o ID numérico do chat do Telegram.';
      }
      if (next.enabled && (!next.token || !next.chatId)) {
        return 'Preencha o token do bot e o ID do chat antes de ativar os alertas.';
      }
      await mkdir(dirname(this.path), { recursive: true });
      const tmp = `${this.path}.${randomUUID()}.tmp`;
      try {
        await writeFile(tmp, JSON.stringify(next), { mode: 0o600, flag: 'wx' });
        await rename(tmp, this.path);
      } finally {
        await unlink(tmp).catch(() => undefined);
      }
      if (next.token !== this.config.token || next.chatId !== this.config.chatId) this.lastResult = null;
      this.config = next;
      return undefined;
    });
    this.writes = write.catch(() => undefined);
    return write;
  }

  observe(session: AlertSession, data: string, readPane: () => string | null): void {
    if (!this.config.enabled || !isSupported(session.mode) || !API_ERROR_HINT.test(data)) return;
    if (this.pending.has(session.id)) return;
    const timer = setTimeout(() => {
      this.pending.delete(session.id);
      try {
        const failure = providerFailure(session.mode, readPane() || data);
        if (failure) this.notify(session, failure);
      } catch {
        // The pane can disappear while a CLI exits or is detached.
      }
    }, 250);
    timer.unref();
    this.pending.set(session.id, timer);
  }

  notifySessionError(session: AlertSession, error: string): void {
    if (!this.config.enabled || !isSupported(session.mode)) return;
    this.notify(session, failureKind(error, 'session'));
  }

  notifyUsageLimit(session: AlertSession): void {
    this.notify(session, 'limit');
  }

  notifyClaudeApiError(session: AlertSession, code: string): void {
    if (session.mode === 'claude') this.notify(session, failureKind(code, 'api'));
  }

  forget(id: string): void {
    clearTimeout(this.pending.get(id));
    this.pending.delete(id);
    this.reported.delete(id);
  }

  stop(): void {
    this.stopped = true;
    for (const timer of this.pending.values()) clearTimeout(timer);
    this.pending.clear();
    this.reported.clear();
  }

  async test(): Promise<Delivery> {
    await this.load();
    const host = await this.hostTitle();
    if (!this.config.token || !this.config.chatId)
      return { ok: false, error: 'Salve o token do bot e o ID do chat primeiro.' };
    return this.send(`🟢 Teste de alertas do Codeman\nComputador: ${oneLine(host)}`);
  }

  private notify(session: AlertSession, kind: Failure): void {
    if (this.stopped || !this.config.enabled || !isSupported(session.mode)) return;
    const now = Date.now();
    const reports = this.reported.get(session.id) ?? {};
    const last = reports[kind];
    if (last && (last.turn === session.lastSubmitAt || now - last.at < 10_000)) return;
    reports[kind] = { turn: session.lastSubmitAt, at: now };
    this.reported.set(session.id, reports);
    const config = this.config;
    void this.hostTitle()
      .then((host) => {
        if (this.config === config) {
          return this.send(telegramFailureText(session, host, kind));
        }
        return undefined;
      })
      .catch(() => undefined);
  }

  private send(text: string): Promise<Delivery> {
    const target = this.config;
    const next = this.deliveryQueue.then(async () => {
      if (this.stopped || this.config !== target) {
        return { ok: false, error: 'O envio foi cancelado porque a configuração do Telegram mudou.' } as const;
      }
      return this.deliver(text, target);
    });
    this.deliveryQueue = next.catch(() => undefined);
    return next;
  }

  private async deliver(text: string, target: TelegramConfig): Promise<Delivery> {
    const { token, chatId } = target;
    const request = () =>
      this.fetchImpl(new URL(`https://api.telegram.org/bot${token}/sendMessage`), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: Number(chatId), text, link_preview_options: { is_disabled: true } }),
        signal: AbortSignal.timeout(5000),
        redirect: 'error',
      });
    const read = async (response: Response) =>
      (await response.json().catch(() => null)) as {
        ok?: boolean;
        parameters?: { retry_after?: number };
      } | null;
    let result: Delivery;
    try {
      let response = await request();
      let body = await read(response);
      const retry = body?.parameters?.retry_after;
      if (response.status === 429 && typeof retry === 'number' && retry > 0 && retry <= 30) {
        await delay(retry * 1000, undefined, { ref: false });
        if (!this.stopped && this.config === target) {
          response = await request();
          body = await read(response);
        }
      }
      result =
        response.ok && body?.ok === true
          ? { ok: true }
          : { ok: false, error: `O Telegram recusou o envio (HTTP ${response.status}). Confira o token e o chat.` };
    } catch {
      // Network errors may contain the URL, which carries the token.
      result = { ok: false, error: 'Não foi possível conectar à API do Telegram.' };
    }
    if (this.config.token === token && this.config.chatId === chatId) this.lastResult = result;
    return result;
  }
}
