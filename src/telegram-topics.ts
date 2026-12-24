/**
 * @fileoverview Two-way Telegram topics: one topic per session in the bot's private chat.
 *
 * telegram-alerts.ts decides WHEN something is worth saying and owns the settings file; this module
 * owns the topics, reads the replies and types them into the session. The Discord bridge is the
 * model, and its pure helpers are reused.
 *
 *   - pure: `toTelegramHtml`, `topicName`
 *   - store: `<data dir>/telegram-topics.json` (0600): sessionId -> topic, topics still to delete, and
 *     the last update handled. It belongs to one bot and one chat; a change of either starts afresh.
 *   - IO: `TelegramApi` (injected fetch) and `TelegramTopics` (long polling and the rules)
 *
 * Rules the code keeps and the tests pin:
 *   - Only messages from the configured private chat, sent by its owner, are acted on.
 *   - A handled update is recorded BEFORE it is typed, so a crash can lose a reply, never repeat it.
 *   - A session and its topic close together. Telegram tells a bot nothing when a topic is deleted, so
 *     it is noticed when something is posted there. Never ask on a timer: a probe every 2 seconds got
 *     the bot refused for 15 hours (429, 2026-12-24), and with it every other program using the token.
 *     The check renames the topic to the name it already has, which leaves no trace in the chat and
 *     answers TOPIC_ID_INVALID once the topic is gone (measured 2026-12-23).
 *   - A command (`COMMANDS`) is obeyed only in the alert language and only alone in its message; any other
 *     `/word` belongs to the agent and is typed.
 *   - An idle server makes no call but the long poll, and a method Telegram refused is left alone
 *     until the time it gave.
 *   - Closing a session is destructive, so it needs that exact answer twice, with topic mode still on,
 *     and never happens when EVERY topic vanished at once (a cleared chat, not a decision per session).
 *     A network error or any other answer proves nothing.
 *   - The token is part of every request URL, so no network error text is ever kept or shown.
 *
 * @module telegram-topics
 */

import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  ensureReceivedDir,
  safeAttachmentName,
  sanitiseReply,
  splitForDiscord,
  tablesToCodeBlocks,
} from './discord-bridge.js';
import type { AlertLanguage } from './telegram-alerts.js';
import type { StatusTelemetry, UsageWindow } from './usage-telemetry.js';
import type { Recording } from './voice-transcription.js';
import { TELEGRAM_RECEIVED_DIR } from './web/paste-image-gc.js';
import type { WebhookFetch } from './webhook-notify.js';

const STORE_FILE = 'telegram-topics.json';
const REQUEST_TIMEOUT_MS = 10_000;
const DOWNLOAD_TIMEOUT_MS = 60_000;
const POLL_SECONDS = 50;
/** The Bot API does not let a bot download anything larger. */
const MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024;
const MAX_TYPED_CHARS = 8000;
const MAX_POST_CHARS = 3500;
const MAX_ANSWER_CHARS = 60_000;
/** Telegram keeps updates for 24 h. An answer this old was meant for a screen that has moved on. */
const MAX_REPLY_AGE_MS = 10 * 60_000;
/** Unfinished topic deletions are retried this often. With none pending, a tick calls nothing. */
const CLEANUP_MS = 60_000;
/** A longer refusal is not waited out in place: the method stays off until it ends. */
const MAX_WAIT_SECONDS = 30;
const CONFIRM_GONE_MS = 3000;
const DIALOG_DEDUPE_MS = 10_000;

type CommandAction = 'close' | 'usage';
/** One name per action. Telegram's menu takes only a-z, 0-9 and _. */
const COMMANDS: Record<AlertLanguage, Record<string, CommandAction>> = {
  'pt-BR': { fechar: 'close', uso: 'usage' },
  en: { close: 'close', usage: 'usage' },
  'zh-CN': { close: 'close', usage: 'usage' },
};

const TEXT: Record<AlertLanguage, Record<string, string>> = {
  'pt-BR': {
    closeHelp: 'Fecha a sessão e apaga este tópico',
    usageHelp: 'Mostra o uso do Claude Code e do Codex',
    noSession: 'Não há sessão ligada a esta conversa. Envie o comando no tópico da sessão que você quer fechar.',
    closeFailed: 'Não consegui fechar a sessão. Tente de novo ou feche pelo Codeman.',
    closedLater: 'Sessão fechada. O Telegram ainda não apagou este tópico: vou tentar de novo sozinho.',
    usageTitle: 'Uso dos planos',
    fiveHour: '5 horas',
    sevenDay: 'Semana',
    fableWeekly: 'Fable (semana)',
    used: 'usado',
    resets: 'Renova em',
    noUsage: 'Sem dados agora.',
    oldUsage: 'Não consegui atualizar agora: esta é a última leitura.',
    day: 'd',
    hour: 'h',
    minute: 'min',
    dialog: 'Precisa da sua resposta',
    continues: 'A mensagem continua na aba.',
    exited: 'O agente dessa sessão já encerrou, então nada foi digitado.',
    gone: 'Essa sessão não está mais aberta, então nada foi digitado.',
    unlinked: 'Esta conversa não está ligada a uma sessão. Escreva no tópico de uma sessão ou crie um tópico novo.',
    pickAgent: 'Ainda não há sessão aqui. Qual agente você quer usar?',
    goTo: '👉 Continue no tópico',
    pickCase: 'Em qual caso você quer trabalhar?',
    typeNumber: 'Digite só o número da opção.',
    invalid: '⚠️ Opção inválida. Escolha uma das opções abaixo.',
    back: 'Voltar aos agentes',
    kept: 'Guardei sua mensagem: ela entra na sessão assim que abrir.',
    noCases: 'Nenhum caso cadastrado. Crie um caso no Codeman e escreva aqui de novo.',
    opening: 'Abrindo a sessão…',
    openFailed: 'Não consegui abrir a sessão:',
    opened: 'Sessão aberta',
    caseWord: 'Caso',
    writeHere: 'Escreva aqui o que você precisa.',
    answerFirst: 'O agente está esperando uma resposta, então não digitei sua primeira mensagem. Envie de novo depois.',
    stale:
      'Esta mensagem chegou enquanto o Codeman estava fora do ar e não foi digitada. Envie de novo se ainda valer.',
    noTranscript: 'Não consegui transcrever o áudio, então nada foi digitado.',
    silence: 'Não identifiquei fala no áudio, então nada foi digitado.',
    noFile: 'Não consegui salvar o arquivo (limite de 20 MB, e a sessão precisa ter uma pasta local).',
    unsupported: 'Só consigo passar texto, áudio, fotos e arquivos para a sessão.',
    massLoss:
      'Todos os tópicos foram apagados de uma vez, então não fechei nenhuma sessão. Cada tópico volta no próximo aviso.',
  },
  en: {
    closeHelp: 'Close the session and delete this topic',
    usageHelp: 'Show Claude Code and Codex usage',
    noSession: 'No session is linked to this chat. Send the command in the topic of the session you want to close.',
    closeFailed: 'The session could not be closed. Try again, or close it in Codeman.',
    closedLater: 'Session closed. Telegram has not deleted this topic yet: it will be tried again.',
    usageTitle: 'Plan usage',
    fiveHour: '5 hours',
    sevenDay: 'Week',
    fableWeekly: 'Fable (week)',
    used: 'used',
    resets: 'Resets in',
    noUsage: 'No data right now.',
    oldUsage: 'Could not refresh right now: this is the last reading.',
    day: 'd',
    hour: 'h',
    minute: 'min',
    dialog: 'Needs your answer',
    continues: 'The message continues in the tab.',
    exited: 'The agent in that session has exited, so nothing was typed.',
    gone: 'That session is no longer open, so nothing was typed.',
    unlinked: 'This chat is not linked to a session. Write in the topic of a session, or create a new topic.',
    pickAgent: 'There is no session here yet. Which agent do you want to use?',
    goTo: '👉 Go on in the topic',
    pickCase: 'Which case do you want to work on?',
    typeNumber: 'Type only the number of the option.',
    invalid: '⚠️ Invalid option. Choose one of the options below.',
    back: 'Back to the agents',
    kept: 'Your message is kept: it goes into the session as soon as it opens.',
    noCases: 'There are no cases. Create one in Codeman and write here again.',
    opening: 'Opening the session…',
    openFailed: 'The session could not be opened:',
    opened: 'Session open',
    caseWord: 'Case',
    writeHere: 'Write here what you need.',
    answerFirst: 'The agent is waiting for an answer, so your first message was not typed. Send it again afterwards.',
    stale: 'This message arrived while Codeman was down and was not typed. Send it again if it still applies.',
    noTranscript: 'The audio could not be transcribed, so nothing was typed.',
    silence: 'No speech was found in the audio, so nothing was typed.',
    noFile: 'The file could not be saved (20 MB limit, and the session needs a local folder).',
    unsupported: 'Only text, audio, photos and files can be passed to the session.',
    massLoss: 'All topics were deleted at once, so no session was closed. Each topic comes back with its next alert.',
  },
  'zh-CN': {
    closeHelp: '关闭会话并删除此话题',
    usageHelp: '显示 Claude Code 和 Codex 的用量',
    noSession: '此聊天未关联会话。请在要关闭的会话的话题中发送该命令。',
    closeFailed: '无法关闭会话。请重试，或在 Codeman 中关闭。',
    closedLater: '会话已关闭。Telegram 尚未删除此话题，稍后会自动重试。',
    usageTitle: '套餐用量',
    fiveHour: '5 小时',
    sevenDay: '每周',
    fableWeekly: 'Fable（每周）',
    used: '已用',
    resets: '重置倒计时：',
    noUsage: '暂无数据。',
    oldUsage: '暂时无法刷新：以下为上次读取的数据。',
    day: '天',
    hour: '小时',
    minute: '分钟',
    dialog: '需要您的回答',
    continues: '消息在标签页中继续。',
    exited: '该会话的代理已退出，未输入任何内容。',
    gone: '该会话已关闭，未输入任何内容。',
    unlinked: '此聊天未关联会话。请在会话的话题中发送，或新建一个话题。',
    pickAgent: '这里还没有会话。您想使用哪个代理？',
    goTo: '👉 请在此话题中继续',
    pickCase: '您想在哪个案例中工作？',
    typeNumber: '请只输入选项的数字。',
    invalid: '⚠️ 选项无效。请从以下选项中选择。',
    back: '返回代理列表',
    kept: '已保留您的消息：会话打开后将自动输入。',
    noCases: '没有案例。请先在 Codeman 中创建，然后再在此发送消息。',
    opening: '正在打开会话…',
    openFailed: '无法打开会话：',
    opened: '会话已打开',
    caseWord: '案例',
    writeHere: '请在此输入您的需求。',
    answerFirst: '代理正在等待回答，因此未输入您的第一条消息。请稍后重新发送。',
    stale: '此消息在 Codeman 离线时到达，未输入。如仍需要请重新发送。',
    noTranscript: '无法转写音频，未输入任何内容。',
    silence: '音频中未识别到语音，未输入任何内容。',
    noFile: '无法保存文件（上限 20 MB，且会话需要本地文件夹）。',
    unsupported: '只能向会话传递文本、音频、照片和文件。',
    massLoss: '所有话题被同时删除，因此未关闭任何会话。各话题将在下次提醒时重新创建。',
  },
};

const escapeHtml = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Markdown as Telegram HTML: code blocks, inline code, bold and headings. Anything else stays as text. */
export function toTelegramHtml(markdown: string): string {
  return markdown
    .split(/^(```[^\n]*\n[\s\S]*?^```[ \t]*$)/m)
    .map((part) => {
      const fence = /^```[^\n]*\n([\s\S]*?)\n?```[ \t]*$/.exec(part);
      if (fence) return `<pre>${escapeHtml(fence[1])}</pre>`;
      const codes: string[] = [];
      const marked = escapeHtml(part.replace(/[\ue000\ue001]/g, ''))
        .replace(/`([^`\n]+)`/g, (_, code: string) => `\ue000${codes.push(code) - 1}\ue001`)
        .replace(/^#{1,6}[ \t]+(.+)$/gm, (_, title: string) => `**${title.replace(/\*\*/g, '')}**`)
        // Telegram refuses code inside bold, so the code marks go there.
        .replace(
          /\*\*(\S(?:[^\n]*?\S)?)\*\*/g,
          (_, bold: string) => `<b>${bold.replace(/\ue000(\d+)\ue001/g, (_m, i: string) => codes[Number(i)])}</b>`
        );
      return marked.replace(/\ue000(\d+)\ue001/g, (_, i: string) => `<code>${codes[Number(i)]}</code>`);
    })
    .join('');
}

/** The tab's description when it has one, else its name. Telegram takes 128 UTF-16 units: 64 code points always fit. */
export function topicName(sessionName: string, sessionId: string): string {
  const description = /^(?:w|s)\d+-[a-zA-Z0-9_-]+: (.+)$/s.exec(sessionName)?.[1];
  const name = (description || sessionName).replace(/\s+/g, ' ').trim() || sessionId.slice(0, 8);
  return [...name].slice(0, 64).join('');
}

export interface PlanUsage extends StatusTelemetry {
  /** The refresh failed, so these are the last numbers known. */
  old?: boolean;
}
export type UsageReport = { claude: PlanUsage | null; codex: PlanUsage | null };

/** The usage report as Markdown: one block per plan, one bar per window. */
export function usageText(report: UsageReport, language: AlertLanguage, now = Date.now()): string {
  const text = TEXT[language];
  const left = (ms: number): string => {
    const minutes = Math.ceil(ms / 60_000);
    const [d, h, m] = [Math.floor(minutes / 1440), Math.floor((minutes % 1440) / 60), minutes % 60];
    const parts = d
      ? [`${d} ${text.day}`, h && `${h} ${text.hour}`]
      : [h && `${h} ${text.hour}`, m && `${m} ${text.minute}`];
    return parts.filter(Boolean).join(' ');
  };
  const row = (label: string, window?: UsageWindow): string[] => {
    if (!window) return [];
    const pct = Math.round(window.usedPercentage);
    const full = Math.min(10, Math.max(0, Math.round(pct / 10)));
    return [
      `${pct >= 90 ? '🔴' : pct >= 70 ? '🟡' : '🟢'} ${label}: **${pct}%** ${text.used}`,
      `\`${'▰'.repeat(full)}${'▱'.repeat(10 - full)}\``,
      ...(window.resetAt > now ? [`${text.resets} ${left(window.resetAt - now)}`] : []),
      '',
    ];
  };
  const plan = (name: string, usage: PlanUsage | null): string => {
    const rows = [
      ...row(text.fiveHour, usage?.fiveHour),
      ...row(text.sevenDay, usage?.sevenDay),
      ...row(text.fableWeekly, usage?.fableWeekly),
    ];
    const note = !rows.length ? text.noUsage : usage?.old ? `⚠️ ${text.oldUsage}` : '';
    return [`**${name}**${usage?.planName ? ` · ${usage.planName}` : ''}`, ...(note ? [note] : []), '', ...rows]
      .join('\n')
      .trim();
  };
  return [`📊 **${text.usageTitle}**`, plan('Claude Code', report.claude), plan('Codex', report.codex)].join('\n\n');
}

// ---------------------------------------------------------------------------
// Bot API
// ---------------------------------------------------------------------------

/** `status` 0 means the request never got an answer, so its effect is unknown. */
export class TelegramApiError extends Error {
  constructor(
    readonly status: number,
    readonly description: string,
    readonly retryAfter = 0
  ) {
    super(description);
  }
  get topicGone(): boolean {
    return this.status === 400 && /TOPIC_ID_INVALID|message thread not found/i.test(this.description);
  }
}

interface ApiAnswer<T> {
  ok?: boolean;
  result?: T;
  description?: string;
  parameters?: { retry_after?: number };
}

export class TelegramApi {
  /** Method to the time its refusal ends. Per method: Telegram may refuse one and answer the others. */
  private readonly refused = new Map<string, number>();

  constructor(
    private readonly token: string,
    private readonly fetchImpl: WebhookFetch
  ) {}

  async call<T>(
    method: string,
    params: Record<string, unknown> = {},
    opts: { timeoutMs?: number; signal?: AbortSignal } = {}
  ): Promise<T> {
    const left = Math.ceil(((this.refused.get(method) ?? 0) - Date.now()) / 1000);
    if (left > 0) throw new TelegramApiError(429, `Too Many Requests: retry after ${left}`, left);
    const timeout = AbortSignal.timeout(opts.timeoutMs ?? REQUEST_TIMEOUT_MS);
    const once = async (): Promise<T> => {
      let status = 0;
      let body: ApiAnswer<T> | undefined;
      try {
        const res = await this.fetchImpl(new URL(`https://api.telegram.org/bot${this.token}/${method}`), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(params),
          redirect: 'error',
          signal: opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout,
        });
        status = res.status;
        body = (await res.json()) as ApiAnswer<T>;
      } catch {
        // The error text may carry the URL, and the URL carries the token.
        if (!status || status < 400) throw new TelegramApiError(0, 'No answer from the Telegram API');
      }
      if (body?.ok === true) return body.result as T;
      const retryAfter = body?.parameters?.retry_after ?? 0;
      if (status === 429 && retryAfter > MAX_WAIT_SECONDS) {
        this.refused.set(method, Date.now() + retryAfter * 1000);
        console.warn(`[Telegram] ${method} refused for ${retryAfter}s: too many requests`);
      }
      throw new TelegramApiError(status, body?.description ?? `HTTP ${status}`, retryAfter);
    };
    try {
      return await once();
    } catch (err) {
      const wait = err instanceof TelegramApiError && err.status === 429 ? err.retryAfter : 0;
      if (wait <= 0 || wait > MAX_WAIT_SECONDS) throw err;
      await delay(wait * 1000, undefined, { ref: false, signal: opts.signal });
      return once();
    }
  }

  async download(fileId: string): Promise<Uint8Array<ArrayBuffer> | null> {
    try {
      const file = await this.call<{ file_path?: string; file_size?: number }>('getFile', { file_id: fileId });
      const path = file.file_path ?? '';
      if (!/^[A-Za-z0-9_./-]+$/.test(path) || path.includes('..') || (file.file_size ?? 0) > MAX_DOWNLOAD_BYTES) {
        return null;
      }
      const res = await this.fetchImpl(new URL(`https://api.telegram.org/file/bot${this.token}/${path}`), {
        redirect: 'error',
        signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
      });
      if (!res.ok) return null;
      const data = new Uint8Array(await res.arrayBuffer());
      return data.byteLength <= MAX_DOWNLOAD_BYTES ? data : null;
    } catch {
      return null;
    }
  }
}

// ---------------------------------------------------------------------------
// The bridge
// ---------------------------------------------------------------------------

interface TelegramFile {
  file_id: string;
  file_name?: string;
  mime_type?: string;
}

export interface TelegramMessage {
  message_id: number;
  message_thread_id?: number;
  media_group_id?: string;
  date: number;
  chat: { id: number; type: string };
  from?: { id: number; is_bot?: boolean };
  text?: string;
  caption?: string;
  voice?: TelegramFile;
  audio?: TelegramFile;
  video_note?: TelegramFile;
  photo?: TelegramFile[];
  document?: TelegramFile;
  video?: TelegramFile;
  sticker?: unknown;
  location?: unknown;
  contact?: unknown;
  poll?: unknown;
  /** `is_name_implicit`: the person gave no name, Telegram made one up. */
  forum_topic_created?: { name: string; is_name_implicit?: boolean };
}

interface Topic {
  id: number;
  name: string;
}

interface Store {
  /** `<bot id>:<chat id>`: topics of another bot or chat mean nothing here. */
  owner: string;
  topics: Record<string, Topic>;
  /** Topics of closed sessions whose deletion has not been confirmed yet. */
  toDelete: number[];
  lastUpdate: number;
}

export interface TopicsConfig {
  /** Alerts and topics are both on, with a token and a private chat. */
  active: boolean;
  token: string;
  chatId: string;
  language: AlertLanguage;
}

export interface TopicSession {
  id: string;
  name: string;
  /** Started by another session, or a shell: its topic waits for the first alert (a shell has none). */
  spawned?: boolean;
}

export interface TopicAgent {
  id: string;
  label: string;
}

/** What a person can start from a topic of their own. */
export interface OpenOptions {
  agents: TopicAgent[];
  cases: string[];
}

/** A topic without a session (or the main chat, 0), while its person picks an agent and a case. Lost on a restart: the next message asks again. */
interface Setup {
  title?: string;
  /** What they wrote before choosing; typed once the session is open. */
  request?: TelegramMessage[];
  options?: OpenOptions;
  agent?: TopicAgent;
}

export interface TelegramTopicsDeps {
  configDir: string;
  fetchImpl: WebhookFetch;
  config: () => TopicsConfig;
  sessions: () => TopicSession[];
  sendInput: (sessionId: string, text: string) => Promise<boolean>;
  /** A reply went into the session: its answer is owed to Telegram. */
  replyTyped?: (sessionId: string) => void;
  closeSession: (sessionId: string, reason?: string) => Promise<void>;
  usage?: () => Promise<UsageReport>;
  /** Telegram refused a dialog for `retryAfter` seconds: it is owed until then. */
  missed?: (sessionId: string, line: string, retryAfter: number) => void;
  /** Null when sessions cannot be started from Telegram. */
  openOptions?: () => Promise<OpenOptions | null>;
  /**
   * `claim` takes the new tab's name BEFORE the session exists, so its creation finds the topic. False when
   * another topic is opening a session under that name.
   */
  openSession?: (
    agentId: string,
    caseName: string,
    title: string | undefined,
    claim: (tabName: string) => boolean
  ) => Promise<{ id: string } | { error: string }>;
  /** Resolves once the agent takes input, with the model it reports. */
  sessionReady?: (sessionId: string) => Promise<string | undefined>;
  agentExited: (sessionId: string) => boolean;
  awaitingChoice: (sessionId: string) => boolean;
  /** Undefined when the session has no folder on this machine. */
  sessionDir: (sessionId: string) => string | undefined;
  transcribe: (rec: Recording, language: string) => Promise<string | null>;
  /** Waits between polls and cleanups; tests shorten it. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

export type TopicsState = 'off' | 'connecting' | 'connected' | 'error';
/** `retryAfter`: seconds until Telegram takes messages again, when it said so. */
export type Delivery = { ok: true } | { ok: false; error: string; retryAfter?: number };

export class TelegramTopics {
  private store: Store = { owner: '', topics: {}, toDelete: [], lastUpdate: 0 };
  private loading?: Promise<void>;
  private saves: Promise<void> = Promise.resolve();
  private flushes: Promise<void> = Promise.resolve();
  private menuFor = '';
  private started = false;
  /** One per activation; aborting it ends the poll, the cleanup loop and their waits. */
  private run?: AbortController;
  private runKey = '';
  private api = new TelegramApi('', () => Promise.reject(new Error('off')));
  private readonly creating = new Map<string, Promise<Topic | null>>();
  private readonly closedWhileCreating = new Set<string>();
  /** Creations that got no answer: Telegram may have made the topic anyway. */
  private readonly unanswered = new Set<string>();
  private orphans: { id: number; name: string }[] = [];
  private readonly inbound = new Map<string, Promise<void>>();
  private readonly lastDialog = new Map<string, number>();
  private readonly verifying = new Set<string>();
  private readonly setups = new Map<number, Setup>();
  /** Tab name to the topic its session was asked for in; 0 for the main chat, whose session gets a new topic. */
  private readonly claims = new Map<string, number>();
  /** Topics whose session is starting: a failed start must not delete them. */
  private readonly opening = new Set<number>();
  state: TopicsState = 'off';
  error: string | null = null;

  constructor(private readonly deps: TelegramTopicsDeps) {}

  private sleep(ms: number, signal: AbortSignal): Promise<void> {
    return this.deps.sleep?.(ms, signal) ?? delay(ms, undefined, { ref: false, signal });
  }

  get active(): boolean {
    return this.started && !!this.run && this.deps.config().active;
  }

  private say(key: string): string {
    return TEXT[this.deps.config().language][key];
  }

  /** Call once the restored sessions exist: a reply must not find its tab missing. */
  async start(): Promise<void> {
    this.started = true;
    await this.reload();
  }

  /** Follow the saved settings. Unchanged settings keep the running poll. */
  async reload(): Promise<void> {
    if (!this.started) return;
    await this.load();
    const cfg = this.deps.config();
    const key = cfg.active ? `${cfg.token}|${cfg.chatId}` : '';
    if (key === this.runKey) {
      void this.publishCommands();
      return;
    }
    this.halt();
    this.runKey = key;
    if (!key) return;
    this.api = new TelegramApi(cfg.token, this.deps.fetchImpl);
    const owner = `${cfg.token.split(':')[0]}:${cfg.chatId}`;
    if (this.store.owner !== owner) {
      this.store = { owner, topics: {}, toDelete: [], lastUpdate: 0 };
      await this.save();
    }
    const run = (this.run = new AbortController());
    this.state = 'connecting';
    void this.publishCommands();
    void this.poll(run.signal).catch(() => undefined);
    void this.cleanupLoop(run.signal).catch(() => undefined);
    // In the background: saving the settings must not wait for a topic per open session.
    void (async () => {
      for (const s of this.deps.sessions()) if (!run.signal.aborted) await this.sessionSeen(s, true);
    })().catch(() => undefined);
  }

  /** The bot's command menu, in the alert language. Once per activation or change of language. */
  private async publishCommands(): Promise<void> {
    const language = this.deps.config().language;
    if (!this.active || this.menuFor === language) return;
    this.menuFor = language;
    const commands = Object.entries(COMMANDS[language]).map(([command, action]) => ({
      command,
      description: this.say(`${action}Help`),
    }));
    const scope = { type: 'chat', chat_id: Number(this.deps.config().chatId) };
    await this.api.call('setMyCommands', { commands, scope }).catch(() => {
      this.menuFor = ''; // the commands work without the menu; the next save or start tries again
    });
  }

  private halt(): void {
    this.run?.abort();
    this.run = undefined;
    this.runKey = '';
    this.menuFor = '';
    this.state = 'off';
    this.error = null;
    this.orphans = [];
    this.unanswered.clear();
    this.setups.clear();
  }

  stop(): void {
    this.started = false;
    this.halt();
  }

  // --- store ---------------------------------------------------------------

  private load(): Promise<void> {
    return (this.loading ??= (async () => {
      try {
        const raw = JSON.parse(await fs.readFile(join(this.deps.configDir, STORE_FILE), 'utf8')) as Partial<Store>;
        const topics: Record<string, Topic> = {};
        for (const [sid, t] of Object.entries(raw.topics ?? {})) {
          if (Number.isSafeInteger(t?.id) && typeof t.name === 'string') topics[sid] = { id: t.id, name: t.name };
        }
        this.store = {
          owner: typeof raw.owner === 'string' ? raw.owner : '',
          topics,
          toDelete: Array.isArray(raw.toDelete) ? raw.toDelete.filter((id) => Number.isSafeInteger(id)) : [],
          lastUpdate: Number.isSafeInteger(raw.lastUpdate) ? (raw.lastUpdate as number) : 0,
        };
      } catch {
        // First use, or unreadable: sessions get fresh topics.
      }
    })());
  }

  private save(): Promise<void> {
    this.saves = this.saves.then(async () => {
      const path = join(this.deps.configDir, STORE_FILE);
      const tmp = `${path}.${randomUUID()}.tmp`;
      try {
        await fs.mkdir(this.deps.configDir, { recursive: true });
        await fs.writeFile(tmp, JSON.stringify(this.store), { mode: 0o600, flag: 'wx' });
        await fs.rename(tmp, path);
      } catch {
        await fs.unlink(tmp).catch(() => undefined);
      }
    });
    return this.saves;
  }

  // --- sessions -> topics ----------------------------------------------------

  /** A session was created, restored or changed: make its topic, or follow a rename. */
  async sessionSeen(session: TopicSession, create = false): Promise<void> {
    if (!this.active) return;
    const topic = this.store.topics[session.id];
    if (!topic) {
      if (create && !session.spawned) await this.topicFor(session);
      return;
    }
    const name = topicName(session.name, session.id);
    if (topic.name === name) return;
    const before = topic.name;
    topic.name = name; // claimed first: `session:updated` fires many times a second
    try {
      await this.edit(topic);
      await this.save();
    } catch (err) {
      if (err instanceof TelegramApiError && err.topicGone) void this.verifyGone(session.id);
      else if (err instanceof TelegramApiError && err.status === 400)
        return; // refused for good: do not insist
      else topic.name = before; // tried again at the next update
    }
  }

  private edit(topic: Topic): Promise<unknown> {
    return this.api.call('editForumTopic', { ...this.target(topic.id), name: topic.name });
  }

  private target(threadId?: number): Record<string, unknown> {
    return { chat_id: Number(this.deps.config().chatId), ...(threadId ? { message_thread_id: threadId } : {}) };
  }

  /** The session's topic, created when absent. Concurrent callers share one creation. Null when it failed. */
  private topicFor(session: TopicSession): Promise<Topic | null> {
    const existing = this.store.topics[session.id];
    if (existing) return Promise.resolve(existing);
    const claimed = this.claims.get(session.name);
    if (claimed) {
      this.claims.delete(session.name);
      const topic = { id: claimed, name: topicName(session.name, session.id) };
      this.store.topics[session.id] = topic;
      void this.edit(topic).catch(() => undefined);
      return this.save().then(() => topic);
    }
    const inflight = this.creating.get(session.id);
    if (inflight) return inflight;
    const run = this.run;
    const name = topicName(session.name, session.id);
    const made = (async () => {
      try {
        const res = await this.api.call<{ message_thread_id: number }>('createForumTopic', { ...this.target(), name });
        const topic = { id: res.message_thread_id, name };
        if (this.run !== run) return null;
        if (this.closedWhileCreating.has(session.id)) this.store.toDelete.push(topic.id);
        else this.store.topics[session.id] = topic;
        await this.save();
        return this.store.topics[session.id] ?? null;
      } catch (err) {
        if (err instanceof TelegramApiError && err.status === 0) this.unanswered.add(name);
        return null;
      } finally {
        this.creating.delete(session.id);
        this.closedWhileCreating.delete(session.id);
      }
    })();
    this.creating.set(session.id, made);
    return made;
  }

  /** The session was closed for good: its topic goes too. Kept on the list until Telegram confirms. */
  async sessionDeleted(sessionId: string): Promise<void> {
    await this.load();
    this.lastDialog.delete(sessionId);
    if (this.creating.has(sessionId)) this.closedWhileCreating.add(sessionId);
    const topic = this.store.topics[sessionId];
    if (!topic) return;
    delete this.store.topics[sessionId];
    if (!this.opening.has(topic.id)) this.store.toDelete.push(topic.id);
    await this.save();
    await this.flushDeletes();
  }

  /** Drop topics of sessions that no longer exist. Only after a successful restore. */
  async prune(liveIds: Iterable<string>): Promise<void> {
    await this.load();
    const live = new Set(liveIds);
    if (live.size === 0) return; // more likely a failed restore than an empty server
    for (const id of Object.keys(this.store.topics)) if (!live.has(id)) await this.sessionDeleted(id);
  }

  /** One at a time, so whoever waits for it knows what is still on the list. */
  private flushDeletes(): Promise<void> {
    return (this.flushes = this.flushes.then(() => this.deletePending()));
  }

  private async deletePending(): Promise<void> {
    if (!this.active) return;
    for (const id of [...this.store.toDelete]) {
      try {
        await this.api.call('deleteForumTopic', this.target(id));
      } catch (err) {
        if (!(err instanceof TelegramApiError && err.topicGone)) return; // later, by the cleanup loop
      }
      this.store.toDelete = this.store.toDelete.filter((x) => x !== id);
      await this.save();
    }
  }

  // --- outbound ----------------------------------------------------------------

  /** Post into the session's topic. `head` is plain text, `answer` Markdown. Null when topics are off. */
  async post(session: TopicSession, head: string, answer?: string): Promise<Delivery | null> {
    if (!this.active) return null;
    const topic = await this.topicFor(session);
    const parts = answer?.trim()
      ? splitForDiscord(tablesToCodeBlocks(answer.trim().slice(0, MAX_ANSWER_CHARS)), MAX_POST_CHARS)
      : [];
    const posts = parts.map((p) => p.replace('*(The message continues in the tab.)*', `(${this.say('continues')})`));
    posts[0] = posts.length ? `${head}\n\n${posts[0]}` : head;
    try {
      for (const markdown of posts) {
        // Without a topic (its creation failed) the alert still arrives, in the main chat.
        await this.sendMarkdown(markdown, topic?.id);
      }
      return { ok: true };
    } catch (err) {
      const e = err instanceof TelegramApiError ? err : new TelegramApiError(0, 'failed');
      if (e.topicGone && topic) void this.verifyGone(session.id);
      return {
        ok: false,
        error: e.status ? `Telegram refused the message (HTTP ${e.status}).` : 'Could not reach the Telegram API.',
        ...(e.status === 429 && e.retryAfter ? { retryAfter: e.retryAfter } : {}),
      };
    }
  }

  /** A permission or question dialog: sent at once, with the screen so its options can be read. */
  async notifyDialog(session: TopicSession, screen: () => string): Promise<void> {
    if (!this.active) return;
    const now = Date.now();
    if (now - (this.lastDialog.get(session.id) ?? 0) < DIALOG_DEDUPE_MS) return;
    this.lastDialog.set(session.id, now);
    let tail = '';
    try {
      tail = screen().trim().replace(/```/g, "'''");
    } catch {
      // the pane went away; the heading alone still says what is needed
    }
    const line = `💬 ${this.say('dialog')} · ${topicName(session.name, session.id)}`;
    const sent = await this.post(session, line, tail ? `\`\`\`\n${tail}\n\`\`\`` : undefined);
    if (!sent || sent.ok) return;
    this.lastDialog.delete(session.id);
    if (sent.retryAfter) this.deps.missed?.(session.id, line, sent.retryAfter);
  }

  private async sendMarkdown(markdown: string, threadId?: number): Promise<void> {
    const base = { ...this.target(threadId), link_preview_options: { is_disabled: true } };
    try {
      await this.api.call('sendMessage', { ...base, text: toTelegramHtml(markdown), parse_mode: 'HTML' });
    } catch (err) {
      if (!(err instanceof TelegramApiError && /can't parse entities/i.test(err.description))) throw err;
      await this.api.call('sendMessage', { ...base, text: markdown });
    }
  }

  private async tell(m: TelegramMessage, text: string): Promise<void> {
    await this.api
      .call('sendMessage', {
        ...this.target(m.message_thread_id),
        text,
        reply_parameters: { message_id: m.message_id, allow_sending_without_reply: true },
      })
      .catch((err: unknown) => {
        // Refusals are per method: a reaction still shows the message arrived when words are not accepted.
        if (err instanceof TelegramApiError && err.status === 429) return this.react(m, '👀');
        return undefined;
      });
  }

  private async react(m: TelegramMessage, emoji: string): Promise<void> {
    await this.api
      .call('setMessageReaction', {
        chat_id: m.chat.id,
        message_id: m.message_id,
        reaction: [{ type: 'emoji', emoji }],
      })
      .catch(() => undefined);
  }

  // --- topics -> sessions ----------------------------------------------------

  private async cleanupLoop(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      await this.sleep(CLEANUP_MS, signal);
      this.collectOrphans();
      await this.flushDeletes();
    }
  }

  /** True only for Telegram's own "no such topic"; undefined when it could not be told. */
  private async isGone(sessionId: string): Promise<boolean | undefined> {
    const topic = this.store.topics[sessionId];
    if (!topic) return undefined;
    try {
      await this.edit(topic);
      return false;
    } catch (err) {
      return err instanceof TelegramApiError && err.topicGone ? true : undefined;
    }
  }

  /** A topic looks deleted: make sure, then close its session. */
  private async verifyGone(sessionId: string): Promise<void> {
    const signal = this.run?.signal;
    if (!signal || this.verifying.has(sessionId)) return;
    this.verifying.add(sessionId);
    try {
      const topic = this.store.topics[sessionId];
      await this.sleep(CONFIRM_GONE_MS, signal);
      const me = await this.api.call<{ has_topics_enabled?: boolean }>('getMe');
      if (me.has_topics_enabled !== true || (await this.isGone(sessionId)) !== true) return;
      const others = Object.keys(this.store.topics).filter((id) => id !== sessionId);
      let survivor = others.length === 0;
      for (const id of others) {
        const gone = await this.isGone(id);
        if (gone === undefined) return; // cannot tell a cleared chat from one deleted topic: the next post tries again
        if (!gone) {
          survivor = true;
          break;
        }
      }
      if (signal.aborted || this.store.topics[sessionId] !== topic) return;
      if (!survivor) {
        this.store.topics = {};
        await this.save();
        await this.api.call('sendMessage', { ...this.target(), text: this.say('massLoss') }).catch(() => undefined);
        return;
      }
      delete this.store.topics[sessionId];
      await this.save();
      console.log(`[Telegram] Topic deleted, closing session ${sessionId}`);
      await this.deps.closeSession(sessionId);
    } catch {
      // stopped, or no answer: the next post there finds it again
    } finally {
      this.verifying.delete(sessionId);
    }
  }

  /** Delete a topic whose creation timed out here but went through at Telegram. */
  private collectOrphans(): void {
    if (this.creating.size > 0) return; // its answer may still be on the way
    const mapped = new Set(Object.values(this.store.topics).map((t) => t.id));
    for (const o of this.orphans) if (!mapped.has(o.id)) this.store.toDelete.push(o.id);
    this.orphans = [];
  }

  // --- inbound -----------------------------------------------------------------

  private async poll(signal: AbortSignal): Promise<void> {
    let offset: number | undefined;
    let failures = 0;
    while (!signal.aborted) {
      try {
        const updates = await this.api.call<{ update_id: number; message?: TelegramMessage }[]>(
          'getUpdates',
          { timeout: failures ? 0 : POLL_SECONDS, allowed_updates: ['message'], ...(offset ? { offset } : {}) },
          { timeoutMs: (POLL_SECONDS + 15) * 1000, signal }
        );
        failures = 0;
        this.state = 'connected';
        this.error = null;
        // An empty answer confirmed everything before it. Telegram restarts its ids at random after a
        // quiet week, so an old offset must not be kept: it would swallow lower ids.
        if (!updates.length) {
          offset = undefined;
          continue;
        }
        const last = this.store.lastUpdate;
        const fresh = updates.filter((u) => u.update_id > last || last - u.update_id > 1000);
        offset = updates[updates.length - 1].update_id + 1;
        this.store.lastUpdate = offset - 1;
        await this.save(); // before typing, so a crash never repeats a reply
        this.dispatch(fresh.flatMap((u) => (u.message ? [u.message] : [])));
      } catch (err) {
        if (signal.aborted) return;
        failures++;
        const e = err instanceof TelegramApiError ? err : undefined;
        this.state = 'error';
        this.error =
          e?.status === 409
            ? "Another program is already reading this bot's messages. Use one bot per server."
            : e?.status === 401 || e?.status === 404
              ? 'Telegram refused the bot token.'
              : 'Could not read the messages from Telegram.';
        await this.sleep(Math.min(60_000, Math.max(e?.retryAfter ?? 0, 2 ** Math.min(failures, 6)) * 1000), signal);
      }
    }
  }

  /** Route a batch: one chain per topic, so a voice message being transcribed is not overtaken. */
  dispatch(messages: TelegramMessage[]): void {
    const chatId = Number(this.deps.config().chatId);
    const groups: TelegramMessage[][] = [];
    for (const m of messages) {
      if (m.chat?.id !== chatId || m.chat.type !== 'private') continue;
      const created = m.forum_topic_created;
      if (created && m.from?.is_bot && m.message_thread_id && this.unanswered.delete(created.name)) {
        this.orphans.push({ id: m.message_thread_id, name: created.name });
      }
      if (m.from?.id !== chatId) continue;
      const prev = groups[groups.length - 1];
      // The photos of one album are one reply.
      if (m.media_group_id && prev?.[0].media_group_id === m.media_group_id) prev.push(m);
      else groups.push([m]);
    }
    for (const group of groups) {
      const key = String(group[0].message_thread_id ?? 0);
      const next = (this.inbound.get(key) ?? Promise.resolve())
        .then(() => this.handleReply(group))
        .catch(() => undefined)
        .finally(() => {
          if (this.inbound.get(key) === next) this.inbound.delete(key);
        });
      this.inbound.set(key, next);
    }
  }

  // --- a person's own topic -> a new session ---------------------------------

  /** A topic without a session: ask for the agent, then the case, then open it. */
  private async setUp(threadId: number, group: TelegramMessage[]): Promise<void> {
    const first = group[0];
    const created = first.forum_topic_created;
    let setup = this.setups.get(threadId);
    const asked = !!setup?.options;
    if (!setup) this.setups.set(threadId, (setup = {}));
    if (created) {
      if (created.is_name_implicit) return; // the message that made the topic comes next
      setup.title = topicName(created.name, '') || undefined;
    }

    const text = (first.text ?? '').trim();
    const list = setup.agent ? setup.options?.cases : setup.options?.agents.map((a) => a.label);
    const number = /^\d{1,3}$/.test(text) ? Number(text) : undefined;
    const pick = asked && list ? (number ?? list.findIndex((o) => o.toLowerCase() === text.toLowerCase()) + 1) : 0;
    const chosen = list && pick >= 1 && pick <= list.length ? pick - 1 : undefined;

    if (asked && setup.agent && number === 0) {
      setup.agent = undefined;
      return this.ask(first, setup);
    }
    if (asked && chosen !== undefined) {
      if (setup.agent) return this.open(threadId, first, setup, setup.options!.cases[chosen]);
      setup.agent = setup.options!.agents[chosen];
      return this.ask(first, setup);
    }
    // A bare number is an answer (perhaps to a question from before a restart), never the request.
    const keep = !created && number === undefined && !setup.request;
    if (keep) setup.request = group;
    if (!asked) {
      setup.options = (await this.deps.openOptions?.().catch(() => null)) ?? undefined;
      if (!setup.options?.agents.length || !setup.options.cases.length) {
        this.setups.delete(threadId);
        return this.tell(first, this.say(setup.options?.agents.length ? 'noCases' : 'unlinked'));
      }
    }
    return this.ask(first, setup, keep ? this.say('kept') : asked && !created ? this.say('invalid') : '');
  }

  private ask(m: TelegramMessage, setup: Setup, note = ''): Promise<void> {
    const { agents, cases } = setup.options!;
    const options = setup.agent ? cases : agents.map((a) => a.label);
    const lines = options.map((o, i) => `${i + 1}. ${o}`);
    if (setup.agent) lines.push(`0. ${this.say('back')}`);
    const question = `${setup.agent ? `${setup.agent.label} ✓\n` : ''}${this.say(setup.agent ? 'pickCase' : 'pickAgent')}`;
    return this.tell(m, [note, question, lines.join('\n'), this.say('typeNumber')].filter(Boolean).join('\n\n'));
  }

  private async open(threadId: number, m: TelegramMessage, setup: Setup, caseName: string): Promise<void> {
    const agent = setup.agent!;
    let tab = '';
    await this.tell(m, this.say('opening'));
    this.opening.add(threadId);
    try {
      const made = await this.deps.openSession!(agent.id, caseName, setup.title, (name) => {
        if (this.claims.has(name)) return false;
        tab = name;
        this.claims.set(name, threadId);
        return true;
      }).catch(() => ({ error: 'internal error' }));
      if ('error' in made) return await this.ask(m, setup, `❌ ${this.say('openFailed')} ${made.error.slice(0, 500)}`);
      this.setups.delete(threadId);
      const model = await this.deps.sessionReady?.(made.id).catch(() => undefined);
      const notes = [
        `✅ ${this.say('opened')}: ${tab}`,
        [agent.label, model, `${this.say('caseWord')}: ${caseName}`].filter(Boolean).join(' · '),
      ];
      if (!setup.request) notes.push('', this.say('writeHere'));
      const topic = threadId ? null : await this.topicFor({ id: made.id, name: tab });
      if (topic) {
        // Asked in the main chat: the conversation goes on in the session's own topic.
        await this.api.call('sendMessage', { ...this.target(topic.id), text: notes.join('\n') }).catch(() => undefined);
        notes.push('', `${this.say('goTo')} “${topic.name}”.`);
      }
      await this.tell(m, notes.join('\n'));
      if (setup.request) {
        if (this.deps.awaitingChoice(made.id)) await this.tell(setup.request[0], this.say('answerFirst'));
        else await this.handleReply(setup.request, made.id);
      }
    } finally {
      this.opening.delete(threadId);
      if (this.claims.get(tab) === threadId) this.claims.delete(tab);
    }
  }

  /** What a message asks of the bot itself, when it is one of the commands of the alert language. */
  private commandIn(group: TelegramMessage[]): CommandAction | undefined {
    const name = group.length === 1 ? /^\/([^\s@/]+)(?:@\w+)?$/.exec((group[0].text ?? '').trim())?.[1] : undefined;
    const known = COMMANDS[this.deps.config().language];
    return name && Object.hasOwn(known, name.toLowerCase()) ? known[name.toLowerCase()] : undefined;
  }

  private async closeByCommand(m: TelegramMessage, sessionId: string | undefined): Promise<void> {
    const own = m.message_thread_id ?? 0;
    console.log(`[Telegram] Close command: ${sessionId ?? (own ? 'topic without a session' : 'main chat')}`);
    if (!sessionId) {
      this.setups.delete(own); // also the way out of a choice nobody wants to finish
      return this.tell(m, this.say('noSession'));
    }
    if (Date.now() - m.date * 1000 > MAX_REPLY_AGE_MS) return this.tell(m, this.say('stale'));
    try {
      await this.deps.closeSession(sessionId, 'telegram_command');
    } catch {
      return this.tell(m, this.say('closeFailed'));
    }
    await this.sessionDeleted(sessionId);
    await this.flushDeletes();
    if (this.store.toDelete.includes(own)) await this.tell(m, this.say('closedLater'));
  }

  private async sendUsage(m: TelegramMessage): Promise<void> {
    const report = (await this.deps.usage?.().catch(() => undefined)) ?? { claude: null, codex: null };
    await this.sendMarkdown(usageText(report, this.deps.config().language), m.message_thread_id).catch(() => undefined);
  }

  /** `openedFor`: the session a message was kept for, whose age and place then say nothing. */
  private async handleReply(group: TelegramMessage[], openedFor?: string): Promise<void> {
    const first = group[0];
    const recording = first.voice ?? first.audio ?? first.video_note;
    const files = group.flatMap((m): { file: TelegramFile; name: string }[] => {
      const photo = m.photo?.[m.photo.length - 1];
      const file = photo ?? m.document ?? m.video;
      return file ? [{ file, name: `${m.message_id}-${file.file_name ?? (photo ? 'photo.jpg' : 'video.mp4')}` }] : [];
    });
    const written = group.map((m) => m.text ?? m.caption ?? '').find(Boolean) ?? '';
    const own = first.message_thread_id ?? 0;
    const sessionId = openedFor ?? Object.keys(this.store.topics).find((id) => this.store.topics[id].id === own);
    const command = openedFor ? undefined : this.commandIn(group);
    if (command === 'usage') return this.sendUsage(first);
    if (command === 'close') return this.closeByCommand(first, sessionId);
    const canOpen = !sessionId && this.deps.openOptions && !this.store.toDelete.includes(own);
    if (canOpen && first.forum_topic_created) return this.setUp(own, group);
    if (!recording && !files.length && !written) {
      if (first.sticker || first.location || first.contact || first.poll)
        await this.tell(first, this.say('unsupported'));
      return; // a service message
    }
    if (canOpen) return this.setUp(own, group);
    if (!sessionId) return this.tell(first, this.say('unlinked'));
    if (!openedFor && Date.now() - first.date * 1000 > MAX_REPLY_AGE_MS) return this.tell(first, this.say('stale'));
    if (this.deps.agentExited(sessionId)) return this.tell(first, this.say('exited'));

    let text = written;
    if (recording) {
      const data = await this.api.download(recording.file_id);
      const [mimeType, ext] = first.voice
        ? ['audio/ogg', 'ogg']
        : first.video_note
          ? ['video/mp4', 'mp4']
          : ['audio/mpeg', 'mp3'];
      const heard =
        data &&
        (await this.deps.transcribe(
          {
            data,
            mimeType: recording.mime_type ?? mimeType,
            fileName: safeAttachmentName(recording.file_name ?? `audio.${ext}`),
          },
          this.deps.config().language
        ));
      if (!heard) return this.tell(first, this.say(heard === '' ? 'silence' : 'noTranscript'));
      await this.tell(first, `🎙️ ${heard.slice(0, 4000)}`);
      text = [written, heard].filter(Boolean).join(' ');
    }
    const paths = files.length ? await this.saveFiles(sessionId, files) : [];
    if (paths.length < files.length) await this.tell(first, this.say('noFile'));
    const line = sanitiseReply(text, paths, MAX_TYPED_CHARS);
    if (!line) return;
    // A lone digit answers a dialog by itself: an Enter after it would land on whatever comes next.
    const keys = /^\d\r$/.test(line) && this.deps.awaitingChoice(sessionId) ? line.slice(0, -1) : line;
    if (!(await this.deps.sendInput(sessionId, keys).catch(() => false))) return this.tell(first, this.say('gone'));
    this.deps.replyTyped?.(sessionId);
    await this.react(first, '👍');
  }

  private async saveFiles(sessionId: string, files: { file: TelegramFile; name: string }[]): Promise<string[]> {
    const dir = this.deps.sessionDir(sessionId);
    const target = dir ? await ensureReceivedDir(dir, TELEGRAM_RECEIVED_DIR) : null;
    if (!target) return [];
    const paths: string[] = [];
    for (const { file, name } of files) {
      const data = await this.api.download(file.file_id);
      if (!data) continue;
      const dest = join(target, safeAttachmentName(name));
      try {
        // 'wx' also refuses a symlink planted at the name.
        await fs.writeFile(dest, data, { mode: 0o600, flag: 'wx' });
        paths.push(dest);
      } catch {
        // reported by the caller, which counts what was saved
      }
    }
    return paths;
  }
}
