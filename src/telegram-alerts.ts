import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { plainFrame } from './session-submit-verifier.js';
import { TelegramApi, TelegramApiError, type TopicsConfig, type TelegramTopics } from './telegram-topics.js';
import type { WebhookFetch } from './webhook-notify.js';

export type AlertLanguage = 'pt-BR' | 'en' | 'zh-CN';

interface TelegramConfig {
  enabled: boolean;
  token: string;
  chatId: string;
  language: AlertLanguage;
  /** One topic per session, with replies typed back (telegram-topics.ts). */
  topics: boolean;
}

interface AlertSession {
  id: string;
  name: string;
  mode: string;
  lastSubmitAt: number;
  /** Last keystroke a person sent to the session, epoch ms. */
  lastHumanInputAt?: number;
}

interface SessionActivity {
  busy: boolean;
  blocked: boolean;
}

interface PendingAlert {
  session: AlertSession;
  turn: number;
  kind: Failure | 'complete';
  quietSince?: number;
  timer?: NodeJS.Timeout;
  /** When the alert was scheduled; a keystroke after it means the user is back. */
  since: number;
  /** When a completion was confirmed and its screen notice raised. */
  confirmedAt?: number;
  noticeId?: string;
}

type Failure = 'auth' | 'limit' | 'unavailable' | 'api' | 'session';
export interface SessionAttention {
  id: string;
  kind: Failure | 'complete';
  createdAt: number;
}
type Delivery = { ok: true } | { ok: false; error: string };

export const ALERT_LANGUAGES: readonly AlertLanguage[] = ['pt-BR', 'en', 'zh-CN'];
const DEFAULT_CONFIG: TelegramConfig = { enabled: false, token: '', chatId: '', language: 'pt-BR', topics: false };
const TOKEN = /^\d{1,20}:[A-Za-z0-9_-]{20,128}$/;
const CHAT_ID = /^-?[1-9]\d{0,15}$/;
const QUIET_MS = 30_000;
/** The same confirmation for someone waiting in Telegram for the answer. */
const ASKED_QUIET_MS = 10_000;
const RECHECK_MS = 5000;
/**
 * A confirmed completion reaches Telegram only if it stays unseen this long: opening the
 * session (the notice is acknowledged) or typing into it means the user is already there.
 * Failures are not held back.
 */
export const COMPLETE_UNSEEN_MS = 5 * 60_000;
const API_ERROR_HINT = /■|API\s*Error|usage limit|hit your|not logged in|invalid API key|unexpected status|\/login/i;
/** A few words each: an alert is a single line (emoji · what happened · session · host). */
const ALERT_TEXT: Record<AlertLanguage, Record<Failure | 'complete' | 'test', string>> = {
  'pt-BR': {
    complete: 'Concluído',
    auth: 'Falha de autenticação',
    limit: 'Limite atingido',
    unavailable: 'API indisponível',
    api: 'Erro na API',
    session: 'Erro na sessão',
    test: 'Teste do Telegram',
  },
  en: {
    complete: 'Completed',
    auth: 'Authentication failed',
    limit: 'Limit reached',
    unavailable: 'API unavailable',
    api: 'API error',
    session: 'Session error',
    test: 'Telegram test',
  },
  'zh-CN': {
    complete: '已完成',
    auth: '身份验证失败',
    limit: '已达上限',
    unavailable: 'API 不可用',
    api: 'API 出错',
    session: '会话出错',
    test: 'Telegram 测试',
  },
};

function isLanguage(value: unknown): value is AlertLanguage {
  return typeof value === 'string' && (ALERT_LANGUAGES as readonly string[]).includes(value);
}

export function isSupported(mode: string): boolean {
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
    /^(?:API Error:\s*)?429\b|(?:unexpected status|HTTP)\s+429\b|\b(?:rate[_ ]limit(?:[_ ]exceeded|_error)?|usage limit|usage_limit_reached|hit your (?:[\w-]+ )?limit|quota exceeded|insufficient_quota|max_output_tokens)\b/i.test(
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
    if (/^(?:You(?:'|’)ve hit your (?:[\w-]+ )?limit\b|Claude (?:AI )?usage limit reached\b)/i.test(message))
      return 'limit';
  }
  return null;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, 120);
}

function sessionLabel(session: Pick<AlertSession, 'name' | 'mode'>): string {
  // The description is the same suffix the tab shows (see parseSessionPrefix in app.js).
  const description = /^(?:w|s)\d+-[a-zA-Z0-9_-]+: (.+)$/s.exec(session.name)?.[1]?.trim();
  return oneLine(description || session.name);
}

function alertLine(marker: string, what: string, session: Pick<AlertSession, 'name' | 'mode'>, host: string): string {
  return `${marker} ${what} · ${sessionLabel(session)} · ${oneLine(host)}`;
}

export function telegramFailureText(
  session: Pick<AlertSession, 'name' | 'mode'>,
  host: string,
  kind: Failure,
  language: AlertLanguage = 'pt-BR'
): string {
  return alertLine(kind === 'limit' ? '🟠' : '🔴', ALERT_TEXT[language][kind], session, host);
}

export function telegramCompletionText(
  session: Pick<AlertSession, 'name' | 'mode'>,
  host: string,
  language: AlertLanguage = 'pt-BR'
): string {
  return alertLine('✅', ALERT_TEXT[language].complete, session, host);
}

export class TelegramAlerts {
  private readonly path: string;
  private config = DEFAULT_CONFIG;
  private loading?: Promise<void>;
  private writes: Promise<unknown> = Promise.resolve();
  private lastResult: Delivery | null = null;
  private readonly pending = new Map<string, PendingAlert>();
  private readonly panes = new Map<string, () => string | null>();
  private readonly worked = new Set<string>();
  private readonly reported = new Map<string, { turn: number; kind: Failure | 'complete' }>();
  private readonly attention = new Map<string, SessionAttention>();
  /**
   * Sessions that owe Telegram an answer, with the submit that asked. Kept until a completion is sent, never
   * compared for equality: Claude's own prompt hook stamps the same submit again a moment later.
   */
  private readonly asked = new Map<string, number>();
  private deliveryQueue: Promise<unknown> = Promise.resolve();
  private stopped = false;
  /** Set by the server: posts an alert into its session's topic, with the CLI's last message. */
  topics?: Pick<TelegramTopics, 'post' | 'reload' | 'state' | 'error'>;
  answerFor?: (sessionId: string) => Promise<string | undefined>;

  constructor(
    configDir: string,
    private readonly fetchImpl: WebhookFetch,
    private readonly hostTitle: () => Promise<string>,
    private readonly activity: (session: AlertSession) => SessionActivity = () => ({ busy: false, blocked: false }),
    private readonly attentionChanged?: (sessionId: string) => void
  ) {
    this.path = join(configDir, 'telegram-alerts.json');
  }

  load(): Promise<void> {
    return (this.loading ??= (async () => {
      try {
        const raw = JSON.parse(await readFile(this.path, 'utf8')) as Partial<TelegramConfig> | null;
        const token = typeof raw?.token === 'string' && TOKEN.test(raw.token) ? raw.token : '';
        const chatId = typeof raw?.chatId === 'string' && CHAT_ID.test(raw.chatId) ? raw.chatId : '';
        const language = isLanguage(raw?.language) ? raw.language : DEFAULT_CONFIG.language;
        const enabled = !!(token && chatId && raw?.enabled === true);
        this.config = { token, chatId, language, enabled, topics: raw?.topics === true };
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
      language: this.config.language,
      topics: this.config.topics,
      topicsState: this.topics?.state ?? 'off',
      topicsError: this.topics?.error ?? null,
      lastResult: this.lastResult,
    };
  }

  /** What the topics bridge runs on. A group chat never qualifies: its members could type into sessions. */
  topicsConfig(): TopicsConfig {
    const { enabled, topics, token, chatId, language } = this.config;
    return { active: enabled && topics && !chatId.startsWith('-'), token, chatId, language };
  }

  /** Why topics cannot be switched on with this bot, or undefined. */
  private async topicsProblem(next: TelegramConfig): Promise<string | undefined> {
    if (next.chatId.startsWith('-')) return 'Os tópicos funcionam só na conversa privada com o bot, não em grupos.';
    try {
      const me = await new TelegramApi(next.token, this.fetchImpl).call<{ has_topics_enabled?: boolean }>('getMe');
      if (me.has_topics_enabled === true) return undefined;
      return 'Este bot está sem o modo de tópicos. Ative-o nas configurações do bot no @BotFather.';
    } catch (error) {
      return error instanceof TelegramApiError && error.status
        ? `O Telegram recusou o bot (HTTP ${error.status}). Confira o token.`
        : 'Não foi possível conectar à API do Telegram para conferir os tópicos.';
    }
  }

  update(patch: Partial<TelegramConfig>): Promise<string | undefined> {
    const write = this.writes.then(async () => {
      await this.load();
      const next = { ...this.config, ...patch };
      if (!isLanguage(next.language)) return 'Idioma dos alertas inválido.';
      if (next.token && !TOKEN.test(next.token)) return 'O token do bot do Telegram é inválido.';
      if (next.chatId && (!CHAT_ID.test(next.chatId) || !Number.isSafeInteger(Number(next.chatId)))) {
        return 'Informe o ID numérico do chat do Telegram.';
      }
      if (next.enabled && (!next.token || !next.chatId)) {
        return 'Preencha o token do bot e o ID do chat antes de ativar os alertas.';
      }
      const was = this.config;
      const topicsChanged = !was.enabled || !was.topics || next.token !== was.token || next.chatId !== was.chatId;
      if (next.enabled && next.topics && topicsChanged) {
        const problem = await this.topicsProblem(next);
        if (problem) return problem;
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
      await this.topics?.reload();
      return undefined;
    });
    this.writes = write.catch(() => undefined);
    return write;
  }

  observe(session: AlertSession, data: string, readPane: () => string | null): void {
    if (!this.monitoring || !isSupported(session.mode)) return;
    this.panes.set(session.id, readPane);
    // A redraw or script output is activity even when the CLI's work detector lags.
    const pending = this.pending.get(session.id);
    if (pending && data) pending.quietSince = Date.now();
    if (!API_ERROR_HINT.test(data)) return;
    try {
      const failure = providerFailure(session.mode, readPane() || '');
      if (failure) this.schedule(session, failure);
    } catch {
      // The pane can disappear while a CLI exits or is detached.
    }
  }

  working(session: AlertSession): void {
    this.cancel(session.id);
    if (!this.monitoring || !isSupported(session.mode)) return;
    this.worked.add(session.id);
  }

  idle(session: AlertSession): void {
    if (!this.worked.has(session.id) || !session.lastSubmitAt || this.pending.has(session.id)) return;
    this.schedule(session, 'complete');
  }

  notifySessionError(session: AlertSession, error: string): void {
    if (!this.monitoring || !isSupported(session.mode)) return;
    const kind = failureKind(error, 'api');
    if (kind !== 'api' || /^(?:API Error:|unexpected status\s+\d{3}\b)/i.test(error)) this.schedule(session, kind);
  }

  notifyUsageLimit(session: AlertSession): void {
    this.schedule(session, 'limit');
  }

  notifyClaudeApiError(session: AlertSession, code: string): void {
    if (session.mode === 'claude') this.schedule(session, failureKind(code, 'api'));
  }

  /**
   * A reply from Telegram was typed into the session. Whoever asked there waits there, so the answer to
   * this turn is sent as soon as it is confirmed, whether or not the session is open on a screen.
   */
  askedFromTelegram(session: AlertSession): void {
    this.asked.set(session.id, session.lastSubmitAt);
  }

  private wasAsked(pending: PendingAlert): boolean {
    return pending.turn >= (this.asked.get(pending.session.id) ?? Infinity);
  }

  private quietMs(pending: PendingAlert): number {
    return pending.kind === 'complete' && this.wasAsked(pending) ? ASKED_QUIET_MS : QUIET_MS;
  }

  forget(id: string): void {
    this.cancel(id);
    this.asked.delete(id);
    this.panes.delete(id);
    this.worked.delete(id);
    this.reported.delete(id);
    this.attention.delete(id);
  }

  /** Confirmed notices live on the server, so a page reload cannot spend them. */
  attentionFor(id: string): SessionAttention | null {
    return this.attention.get(id) ?? null;
  }

  acknowledge(id: string, noticeId: string): boolean {
    // A delayed click must never acknowledge a newer event in the same session.
    if (this.attention.get(id)?.id !== noticeId) return false;
    this.attention.delete(id);
    // Seen on screen: the completion held back for Telegram is no longer news.
    const pending = this.pending.get(id);
    if (pending?.noticeId === noticeId && !this.wasAsked(pending)) this.cancel(id);
    this.attentionChanged?.(id);
    return true;
  }

  private get monitoring(): boolean {
    return this.config.enabled || !!this.attentionChanged;
  }

  stop(): void {
    this.stopped = true;
    for (const pending of this.pending.values()) clearTimeout(pending.timer);
    this.pending.clear();
    this.panes.clear();
    this.worked.clear();
    this.asked.clear();
    this.reported.clear();
    this.attention.clear();
  }

  async test(): Promise<Delivery> {
    await this.load();
    const host = await this.hostTitle();
    if (!this.config.token || !this.config.chatId)
      return { ok: false, error: 'Salve o token do bot e o ID do chat primeiro.' };
    return this.send(`🟢 ${ALERT_TEXT[this.config.language].test} · ${oneLine(host)}`);
  }

  private cancel(id: string): void {
    clearTimeout(this.pending.get(id)?.timer);
    this.pending.delete(id);
  }

  private schedule(session: AlertSession, kind: Failure | 'complete'): void {
    if (this.stopped || !this.monitoring || !isSupported(session.mode)) return;
    const last = this.reported.get(session.id);
    if (
      last?.turn === session.lastSubmitAt &&
      (last.kind === kind || (last.kind !== 'complete' && kind !== 'complete'))
    )
      return;
    const existing = this.pending.get(session.id);
    if (existing?.turn === session.lastSubmitAt && existing.kind === kind) return;
    this.cancel(session.id);
    const state = this.activity(session);
    const pending: PendingAlert = {
      session,
      turn: session.lastSubmitAt,
      kind,
      quietSince: state.busy ? undefined : Date.now(),
      since: Date.now(),
    };
    this.pending.set(session.id, pending);
    this.arm(pending, this.quietMs(pending));
  }

  private arm(pending: PendingAlert, ms: number): void {
    pending.timer = setTimeout(() => this.check(pending), ms);
    pending.timer.unref();
  }

  private check(pending: PendingAlert): void {
    const { session, turn } = pending;
    if (this.pending.get(session.id) !== pending) return;
    if (session.lastSubmitAt !== turn || !this.monitoring || this.stopped) return this.cancel(session.id);
    const state = this.activity(session);
    if (state.busy) {
      pending.quietSince = undefined;
      return this.arm(pending, RECHECK_MS);
    }
    if (state.blocked) return this.cancel(session.id);
    if (pending.quietSince === undefined) pending.quietSince = Date.now();
    const remaining = this.quietMs(pending) - (Date.now() - pending.quietSince);
    if (remaining > 0) return this.arm(pending, remaining);
    const pane = this.panes.get(session.id);
    if (pane) {
      let failure: Failure | null;
      try {
        failure = providerFailure(session.mode, pane() || '');
      } catch {
        return this.cancel(session.id);
      }
      if (pending.kind !== 'complete' && !failure) return this.cancel(session.id);
      if (failure) pending.kind = failure;
    }
    const back = () =>
      pending.kind === 'complete' && !this.wasAsked(pending) && (session.lastHumanInputAt ?? 0) > pending.since;
    if (back()) return this.cancel(session.id);
    const report = this.reported.get(session.id);
    if (
      pending.confirmedAt === undefined &&
      report?.turn === turn &&
      (report.kind === pending.kind || (report.kind !== 'complete' && pending.kind !== 'complete'))
    ) {
      return this.cancel(session.id);
    }
    const valid = () => {
      const current = this.activity(session);
      const unchanged =
        !back() &&
        this.pending.get(session.id) === pending &&
        session.lastSubmitAt === turn &&
        !current.busy &&
        !current.blocked &&
        pending.quietSince !== undefined &&
        Date.now() - pending.quietSince >= this.quietMs(pending);
      if (!unchanged || pending.kind === 'complete' || !pane) return unchanged;
      try {
        return providerFailure(session.mode, pane() || '') !== null;
      } catch {
        return false;
      }
    };
    if (this.attentionChanged && pending.confirmedAt === undefined && valid()) {
      pending.noticeId = randomUUID();
      this.attention.set(session.id, { id: pending.noticeId, kind: pending.kind, createdAt: Date.now() });
      this.reported.set(session.id, { turn, kind: pending.kind });
      this.attentionChanged(session.id);
    }
    // Screen notices use the same confirmation, independently of Telegram opt-in.
    if (!this.config.enabled) return this.cancel(session.id);
    if (pending.kind === 'complete') {
      if (pending.confirmedAt === undefined) {
        if (!valid()) return this.cancel(session.id);
        pending.confirmedAt = Date.now();
      }
      const unseen = this.wasAsked(pending) ? 0 : COMPLETE_UNSEEN_MS - (Date.now() - pending.confirmedAt);
      if (unseen > 0) return this.arm(pending, unseen);
    }
    const config = this.config;
    void this.hostTitle()
      .then((host) => {
        if (this.config === config && valid()) {
          const text =
            pending.kind === 'complete'
              ? telegramCompletionText(session, host, config.language)
              : telegramFailureText(session, host, pending.kind, config.language);
          return this.send(
            text,
            () => {
              if (!valid()) return false;
              this.reported.set(session.id, { turn, kind: pending.kind });
              if (pending.kind === 'complete') this.asked.delete(session.id);
              return true;
            },
            { session, complete: pending.kind === 'complete' }
          );
        }
        return undefined;
      })
      .catch(() => undefined)
      .finally(() => {
        if (this.pending.get(session.id) !== pending) return;
        const last = this.reported.get(session.id);
        const sent = last?.turn === turn && last.kind === pending.kind;
        const current = this.activity(session);
        if (
          !sent &&
          !this.stopped &&
          this.config === config &&
          session.lastSubmitAt === turn &&
          (current.busy || pending.quietSince === undefined || Date.now() - pending.quietSince < this.quietMs(pending))
        ) {
          if (current.busy) pending.quietSince = undefined;
          this.arm(pending, RECHECK_MS);
        } else this.cancel(session.id);
      });
  }

  private send(
    text: string,
    valid: () => boolean = () => true,
    about?: { session: AlertSession; complete: boolean }
  ): Promise<Delivery> {
    const target = this.config;
    const next = this.deliveryQueue.then(async () => {
      if (this.stopped || this.config !== target || !valid()) {
        return { ok: false, error: 'O envio foi cancelado porque a configuração do Telegram mudou.' } as const;
      }
      if (about && this.topics && this.topicsConfig().active) {
        const answer = about.complete ? await this.answerFor?.(about.session.id).catch(() => undefined) : undefined;
        const posted = await this.topics.post(about.session, text, answer);
        if (posted) return (this.lastResult = posted);
      }
      return this.deliver(text, target, valid);
    });
    this.deliveryQueue = next.catch(() => undefined);
    return next;
  }

  private async deliver(text: string, target: TelegramConfig, valid: () => boolean): Promise<Delivery> {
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
        if (!this.stopped && this.config === target && valid()) {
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
