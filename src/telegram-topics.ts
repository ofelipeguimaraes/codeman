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
 *   - A command (telegram-commands.ts) is obeyed only in the alert language; any other `/word` belongs to
 *     the agent and is typed. A number answers the bot's own question first, and a dialog of the agent
 *     drops that question.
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
import {
  CLAUDE_MODELS,
  COMMAND_TEXT,
  COMMANDS,
  commandName,
  duration,
  helpText,
  MODEL_NAME,
  muteTime,
  parseCommand,
  sessionsText,
  statusText,
  type Command,
  type CommandAction,
  type SessionInfo,
} from './telegram-commands.js';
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
/** How often a topic Telegram will not let go of is tried, one cleanup apart, before it is left to the person. */
const MAX_DELETE_TRIES = 5;
/** The closed name is a courtesy: it must not hold the deletion up. */
const CLOSED_NAME_TIMEOUT_MS = 5000;
/**
 * Time between the close command and the deletion. Deleted a second after it was sent, the command itself
 * stayed on the person's iPhone (2026-12-25), and the app lists a topic for as long as it holds a message of it.
 */
const SETTLE_MS = 5000;
/** A longer refusal is not waited out in place: the method stays off until it ends. */
const MAX_WAIT_SECONDS = 30;
const CONFIRM_GONE_MS = 3000;
const DIALOG_DEDUPE_MS = 10_000;

/** A numbered question of the bot is forgotten after this: the number then goes to the agent. */
const QUESTION_MS = 5 * 60_000;
const CLOSED_KEPT = 9;
const CLOSED_MS = 7 * 24 * 60 * 60_000;

const TEXT: Record<AlertLanguage, Record<string, string>> = {
  'pt-BR': {
    closedName: '✅ Encerrada · {name}',
    closeFailed: 'Não consegui fechar a sessão. Tente de novo ou feche pelo Codeman.',
    closedLater:
      'O Telegram ainda não apagou o tópico «{name}». Vou tentar de novo por alguns minutos; se ele continuar aí, apague pelo próprio Telegram.',
    usageTitle: 'Uso dos planos',
    fiveHour: '5 horas',
    sevenDay: 'Semana',
    fableWeekly: 'Fable (semana)',
    used: 'usado',
    left: 'restante',
    resets: 'Renova em',
    noUsage: 'Sem dados agora.',
    oldUsage: 'Não consegui atualizar agora: esta é a última leitura.',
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
    closedName: '✅ Closed · {name}',
    closeFailed: 'The session could not be closed. Try again, or close it in Codeman.',
    closedLater:
      'Telegram has not deleted the topic «{name}» yet. It will be tried again for a few minutes; if it stays, delete it in Telegram.',
    usageTitle: 'Plan usage',
    fiveHour: '5 hours',
    sevenDay: 'Week',
    fableWeekly: 'Fable (week)',
    used: 'used',
    left: 'left',
    resets: 'Resets in',
    noUsage: 'No data right now.',
    oldUsage: 'Could not refresh right now: this is the last reading.',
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
    closedName: '✅ 已关闭 · {name}',
    closeFailed: '无法关闭会话。请重试，或在 Codeman 中关闭。',
    closedLater: 'Telegram 尚未删除话题「{name}」。接下来几分钟会自动重试；如果仍然存在，请在 Telegram 中删除。',
    usageTitle: '套餐用量',
    fiveHour: '5 小时',
    sevenDay: '每周',
    fableWeekly: 'Fable（每周）',
    used: '已用',
    left: '剩余',
    resets: '重置倒计时：',
    noUsage: '暂无数据。',
    oldUsage: '暂时无法刷新：以下为上次读取的数据。',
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
/** Whether usage is told as what is spent or as what is left. */
export type UsageMode = 'used' | 'remaining';
export type UsageReport = { claude: PlanUsage | null; codex: PlanUsage | null };

/** The usage report as Markdown: one block per plan, one bar per window. */
export function usageText(
  report: UsageReport,
  language: AlertLanguage,
  now = Date.now(),
  mode: UsageMode = 'used'
): string {
  const text = TEXT[language];
  const row = (label: string, window?: UsageWindow): string[] => {
    if (!window) return [];
    const pct = Math.round(window.usedPercentage);
    const shown = mode === 'remaining' ? Math.max(0, 100 - pct) : pct;
    const full = Math.min(10, Math.round(shown / 10));
    return [
      // The color follows what is spent either way: red always means almost out.
      `${pct >= 90 ? '🔴' : pct >= 70 ? '🟡' : '🟢'} ${label}: **${shown}%** ${mode === 'remaining' ? text.left : text.used}`,
      `\`${'▰'.repeat(full)}${'▱'.repeat(10 - full)}\``,
      ...(window.resetAt > now ? [`${text.resets} ${duration(window.resetAt - now, language)}`] : []),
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
  /** Sessions whose alerts are paused, and until when. */
  muted: Record<string, number>;
  /** Sessions closed lately, newest first, so one can be reopened. */
  closed: ClosedSession[];
}

const emptyStore = (owner = ''): Store => ({ owner, topics: {}, toDelete: [], lastUpdate: 0, muted: {}, closed: [] });

/** What it takes to open a closed session's conversation again. */
export interface ClosedSession {
  id: string;
  name: string;
  mode: string;
  /** The name people know the CLI by. */
  agent: string;
  dir: string;
  /** The conversation the CLI was on. */
  conversation: string;
  closedAt: number;
}

export interface TopicsConfig {
  /** Alerts and topics are both on, with a token and a private chat. */
  active: boolean;
  token: string;
  chatId: string;
  language: AlertLanguage;
  usageMode?: UsageMode;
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
  /** Asked for in the topic of another session: the new one gets a topic of its own. */
  elsewhere?: boolean;
}

/** A numbered question of the bot. Lost on a restart: the number then goes to the agent. */
interface Question {
  answers: (() => Promise<unknown>)[];
  until: number;
}

type Claim = (tabName: string) => boolean;
type Opened = { id: string; startedOver?: boolean } | { error: string };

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
  openSession?: (agentId: string, caseName: string, title: string | undefined, claim: Claim) => Promise<Opened>;
  reopenSession?: (closed: ClosedSession, claim: Claim) => Promise<Opened>;
  /** Undefined when the session is gone. */
  info?: (sessionId: string) => SessionInfo | undefined;
  /** The CLI's last message, as Markdown. */
  lastAnswer?: (sessionId: string) => Promise<string | undefined>;
  /** The end of the session's screen as it is now. */
  screen?: (sessionId: string) => string;
  /** False when the name was refused. `name` is the description; the tab's prefix is kept. */
  rename?: (sessionId: string, name: string) => Promise<boolean>;
  /** Telegram asked this session something that is not answered yet. */
  owed?: (sessionId: string) => boolean;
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
  private store: Store = emptyStore();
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
  /** Refused deletions per topic id, in memory: a restart gives them another round. */
  private readonly deleteTries = new Map<number, number>();
  /** Names of topics about to be deleted, marked as closed first. */
  private readonly closedNames = new Map<number, string>();
  /** Close command (message id) per topic id, whose deletion waits until the app is done sending it. */
  private readonly closeCommands = new Map<number, number>();
  private readonly setups = new Map<number, Setup>();
  private readonly questions = new Map<number, Question>();
  /** Sessions showing a list of their own CLI, opened from here: a lone digit picks from it. */
  private readonly pickers = new Map<string, number>();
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
    const { language } = this.deps.config();
    return TEXT[language][key] ?? COMMAND_TEXT[language][key];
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
      this.store = emptyStore(owner);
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
    this.questions.clear();
    this.pickers.clear();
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
          muted: Object.fromEntries(
            Object.entries(raw.muted ?? {}).filter(([, until]) => Number.isSafeInteger(until) && until > Date.now())
          ),
          closed: (Array.isArray(raw.closed) ? raw.closed : []).filter((c) =>
            [c?.id, c?.name, c?.mode, c?.agent, c?.dir, c?.conversation].every((v) => typeof v === 'string')
          ),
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
  async sessionDeleted(sessionId: string, closed?: ClosedSession): Promise<void> {
    await this.load();
    this.lastDialog.delete(sessionId);
    this.pickers.delete(sessionId);
    delete this.store.muted[sessionId];
    if (closed && this.active) {
      this.store.closed = [closed, ...this.store.closed.filter((c) => c.conversation !== closed.conversation)];
      this.store.closed.length = Math.min(this.store.closed.length, CLOSED_KEPT);
      await this.save();
    }
    if (this.creating.has(sessionId)) this.closedWhileCreating.add(sessionId);
    const topic = this.store.topics[sessionId];
    if (!topic) return;
    delete this.store.topics[sessionId];
    if (!this.opening.has(topic.id)) {
      this.closedNames.set(topic.id, topic.name);
      this.store.toDelete.push(topic.id);
    }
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
    const signal = this.run?.signal;
    if (!this.active || !signal) return;
    for (const id of [...this.store.toDelete]) {
      await this.markClosed(id);
      const command = this.closeCommands.get(id);
      if (command !== undefined) {
        try {
          await this.sleep(SETTLE_MS, signal);
        } catch {
          return; // stopped: the topic is still on the list
        }
        this.closeCommands.delete(id);
        await this.api.call('deleteMessage', { ...this.target(), message_id: command }).catch(() => undefined);
      }
      try {
        await this.api.call('deleteForumTopic', this.target(id));
        console.log(`[Telegram] Topic ${id} deleted`);
      } catch (err) {
        if (!(err instanceof TelegramApiError) || err.status !== 400) return; // later, by the cleanup loop
        if (!(err.topicGone && (await this.rootGone(id)))) {
          // One refused topic must not keep the others waiting.
          const tries = (this.deleteTries.get(id) ?? 0) + 1;
          console.warn(`[Telegram] Topic ${id} not deleted (try ${tries}): ${err.description}`);
          this.deleteTries.set(id, tries);
          if (tries < MAX_DELETE_TRIES) continue;
        }
      }
      this.deleteTries.delete(id);
      this.store.toDelete = this.store.toDelete.filter((x) => x !== id);
      await this.save();
    }
  }

  /**
   * Telegram's apps can keep a deleted topic in their list, empty (TelegramMessenger/Telegram-iOS#2404),
   * and a bot cannot remove it from there. So its last name says the session is closed. One try.
   */
  private async markClosed(id: number): Promise<void> {
    const name = this.closedNames.get(id);
    if (name === undefined) return;
    this.closedNames.delete(id);
    const closed = this.say('closedName').replace('{name}', () => name);
    await this.api
      .call(
        'editForumTopic',
        { ...this.target(id), name: closed },
        { signal: AbortSignal.timeout(CLOSED_NAME_TIMEOUT_MS) }
      )
      .catch((err: unknown) => {
        if (err instanceof TelegramApiError)
          console.warn(`[Telegram] Topic ${id} not marked as closed: ${err.description}`);
      });
  }

  /**
   * "No such topic" is no proof in a private chat: Telegram gives that answer for topics the person
   * still sees (tdlib/telegram-bot-api#905). The message that opened the topic has the topic's id and
   * goes with it, so only its absence says the topic is gone.
   */
  private async rootGone(id: number): Promise<boolean> {
    try {
      await this.api.call('deleteMessage', { ...this.target(), message_id: id });
      return true;
    } catch (err) {
      return err instanceof TelegramApiError && /message to delete not found/i.test(err.description);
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
    if (!this.active || (this.isMuted(session.id) && !this.deps.owed?.(session.id))) return;
    const now = Date.now();
    const thread = this.store.topics[session.id]?.id;
    if (thread) this.questions.delete(thread); // the next number answers the agent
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

  /** The person paused this session's alerts. */
  isMuted(sessionId: string): boolean {
    return (this.store.muted[sessionId] ?? 0) > Date.now();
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

    if (asked && setup.elsewhere && !setup.agent && number === 0) {
      this.setups.delete(threadId);
      return this.tell(first, this.say('cancelled'));
    }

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
    else if (setup.elsewhere) lines.push(`0. ${this.say('cancel')}`);
    const question = `${setup.agent ? `${setup.agent.label} ✓\n` : ''}${this.say(setup.agent ? 'pickCase' : 'pickAgent')}`;
    return this.tell(m, [note, question, lines.join('\n'), this.say('typeNumber')].filter(Boolean).join('\n\n'));
  }

  private open(threadId: number, m: TelegramMessage, setup: Setup, caseName: string): Promise<void> {
    const agent = setup.agent!;
    return this.launch(threadId, m, {
      start: (claim) => this.deps.openSession!(agent.id, caseName, setup.title, claim),
      about: [agent.label, `${this.say('caseWord')}: ${caseName}`],
      failed: (error) => this.ask(m, setup, error),
      request: setup.request,
      ownTopic: !!setup.elsewhere,
    });
  }

  /** Start a session and say where it is. `ownTopic`: this place belongs to another session. */
  private async launch(
    threadId: number,
    m: TelegramMessage,
    how: {
      start: (claim: Claim) => Promise<Opened>;
      about: [agent: string, place: string];
      failed: (error: string) => Promise<void>;
      request?: TelegramMessage[];
      ownTopic: boolean;
    }
  ): Promise<void> {
    const place = how.ownTopic ? 0 : threadId;
    let tab = '';
    await this.tell(m, this.say('opening'));
    if (place) this.opening.add(place);
    try {
      const made = await how
        .start((name) => {
          if (this.claims.has(name)) return false;
          tab = name;
          this.claims.set(name, place);
          return true;
        })
        .catch(() => ({ error: 'internal error' }));
      if ('error' in made) return await how.failed(`❌ ${this.say('openFailed')} ${made.error.slice(0, 500)}`);
      this.setups.delete(threadId);
      const model = await this.deps.sessionReady?.(made.id).catch(() => undefined);
      const notes = [
        `✅ ${this.say('opened')}: ${tab}`,
        [how.about[0], model, how.about[1]].filter(Boolean).join(' · '),
        ...(made.startedOver ? [`⚠️ ${this.say('startedOver')}`] : []),
      ];
      if (!how.request) notes.push('', this.say('writeHere'));
      const topic = place ? null : await this.topicFor({ id: made.id, name: tab });
      if (topic) {
        // Asked somewhere else: the conversation goes on in the session's own topic.
        await this.api.call('sendMessage', { ...this.target(topic.id), text: notes.join('\n') }).catch(() => undefined);
        notes.push('', `${this.say('goTo')} “${topic.name}”.`);
      }
      await this.tell(m, notes.join('\n'));
      if (how.request) {
        if (this.deps.awaitingChoice(made.id)) await this.tell(how.request[0], this.say('answerFirst'));
        else await this.handleReply(how.request, made.id);
      }
    } finally {
      this.opening.delete(place);
      if (this.claims.get(tab) === place) this.claims.delete(tab);
    }
  }

  // --- commands --------------------------------------------------------------

  /** What a message asks of the bot itself, when it is one of the commands of the alert language. */
  private commandIn(group: TelegramMessage[]): Command | undefined {
    return group.length === 1 ? parseCommand(group[0].text ?? '', this.deps.config().language) : undefined;
  }

  private name(action: CommandAction): string {
    return commandName(action, this.deps.config().language);
  }

  private markdown(m: TelegramMessage, text: string): Promise<void> {
    return this.sendMarkdown(text, m.message_thread_id).catch((err: unknown) => {
      if (err instanceof TelegramApiError && err.status === 429) return this.react(m, '👀');
      return undefined;
    });
  }

  private async runCommand(m: TelegramMessage, { action, text }: Command, sessionId?: string): Promise<void> {
    const own = m.message_thread_id ?? 0;
    const { language, usageMode } = this.deps.config();
    this.questions.delete(own);
    if (sessionId) this.setups.delete(own); // what was being asked here is over
    switch (action) {
      case 'help':
        return this.markdown(m, helpText(language));
      case 'usage': {
        const report = (await this.deps.usage?.().catch(() => undefined)) ?? { claude: null, codex: null };
        return this.markdown(m, usageText(report, language, Date.now(), usageMode));
      }
      case 'sessions':
        return this.markdown(m, this.listSessions());
    }
    const old = Date.now() - m.date * 1000 > MAX_REPLY_AGE_MS;
    if (action === 'new') return old ? this.tell(m, this.say('stale')) : this.newSession(m, text, !!sessionId);
    if (action === 'resume') return old ? this.tell(m, this.say('stale')) : this.askReopen(m, !!sessionId);
    if (action === 'close')
      console.log(`[Telegram] Close command: ${sessionId ?? (own ? 'topic without a session' : 'main chat')}`);
    if (!sessionId) {
      if (action === 'close') {
        this.setups.delete(own); // also the way out of a choice nobody wants to finish
        // A topic left behind by a closed session: closing it can only mean the topic itself.
        if (own && !old && !this.opening.has(own)) {
          if (!this.store.toDelete.includes(own)) this.store.toDelete.push(own);
          this.deleteTries.delete(own);
          this.closeCommands.set(own, m.message_id);
          await this.save();
          return this.finishDelete(own, `#${own}`);
        }
      }
      return this.tell(m, this.say('noSession'));
    }
    if (old) return this.tell(m, this.say('stale'));
    switch (action) {
      case 'close':
        return this.closeByCommand(m, sessionId);
      case 'status': {
        const info = this.deps.info?.(sessionId);
        if (!info) return this.tell(m, this.say('gone'));
        const muted = (this.store.muted[sessionId] ?? 0) - Date.now();
        return this.markdown(m, statusText(this.store.topics[sessionId].name, info, muted, language));
      }
      case 'answer':
        return this.sendLastAnswer(m, sessionId);
      case 'rename':
        return this.renameSession(m, sessionId, text);
      case 'mute':
        return this.mute(m, sessionId, text);
      case 'stop':
        return this.interrupt(m, sessionId);
    }
    // The rest is typed into the CLI, which must be ready for it.
    if (this.deps.agentExited(sessionId)) return this.tell(m, this.say('exited'));
    const info = this.deps.info?.(sessionId);
    const blocked = this.deps.awaitingChoice(sessionId) ? 'choice' : info?.phase === 'working' ? 'busy' : '';
    if (blocked) return this.tell(m, `${this.say(blocked)} ${this.name('stop')}`);
    if (action === 'model') return this.chooseModel(m, sessionId, text);
    if (action === 'compact') return this.typeCommand(m, sessionId, '/compact', 'compacting');
    return this.question(m, this.say('clearAsk'), [
      [this.say('yes'), () => this.typeCommand(m, sessionId, info?.clearCommand ?? '/clear', 'cleared')],
    ]);
  }

  private listSessions(): string {
    const rows = this.deps.sessions().flatMap((s) => {
      const info = this.deps.info?.(s.id);
      return info ? [{ name: topicName(s.name, s.id), info, muted: this.isMuted(s.id) }] : [];
    });
    return sessionsText(rows, this.deps.config().language);
  }

  /** Ask for a number. 0 always gives up; words instead of a number go to the agent. */
  private question(m: TelegramMessage, title: string, options: [label: string, run: () => Promise<unknown>][]) {
    this.questions.set(m.message_thread_id ?? 0, {
      answers: options.map(([, run]) => run),
      until: Date.now() + QUESTION_MS,
    });
    const lines = [...options.map(([label], i) => `${i + 1}. ${label}`), `0. ${this.say('cancel')}`];
    return this.tell(m, [title, lines.join('\n'), this.say('typeNumber')].join('\n\n'));
  }

  /** True when the message answered a question of the bot. */
  private async answered(m: TelegramMessage, written: string): Promise<boolean> {
    const own = m.message_thread_id ?? 0;
    const question = this.questions.get(own);
    const number = /^\d{1,2}$/.test(written.trim()) ? Number(written) : undefined;
    if (!question || number === undefined || question.until < Date.now()) {
      if (written) this.questions.delete(own);
      return false;
    }
    const run = question.answers[number - 1];
    if (number && !run) {
      await this.tell(m, this.say('invalid'));
      return true;
    }
    this.questions.delete(own);
    await (run ? run() : this.tell(m, this.say('cancelled')));
    return true;
  }

  /** Type one of the CLI's own commands. Its answer is not owed to Telegram. */
  private async typeCommand(m: TelegramMessage, sessionId: string, command: string, done: string): Promise<void> {
    const typed = await this.deps.sendInput(sessionId, `${command}\r`).catch(() => false);
    await this.tell(m, typed ? `✅ ${this.say(done)}` : this.say('gone'));
  }

  private async sendLastAnswer(m: TelegramMessage, sessionId: string): Promise<void> {
    const answer = (await this.deps.lastAnswer?.(sessionId).catch(() => undefined))?.trim();
    const session = this.deps.sessions().find((s) => s.id === sessionId);
    if (!answer || !session) return this.tell(m, this.say('noAnswer'));
    const sent = await this.post(session, `💬 **${this.say('lastAnswer')}**`, answer);
    if (sent && !sent.ok && sent.retryAfter) await this.react(m, '👀');
  }

  private async interrupt(m: TelegramMessage, sessionId: string): Promise<void> {
    if (this.deps.agentExited(sessionId)) return this.tell(m, this.say('exited'));
    const busy = () => this.deps.awaitingChoice(sessionId) || this.deps.info?.(sessionId)?.phase === 'working';
    const was = busy();
    this.pickers.delete(sessionId);
    if (!(await this.deps.sendInput(sessionId, '\x1b').catch(() => false))) return this.tell(m, this.say('gone'));
    for (let i = 0; was && i < 10 && busy(); i++) await this.pause(500);
    return this.tell(
      m,
      !was ? this.say('notWorking') : busy() ? `⚠️ ${this.say('stopSent')}` : `✋ ${this.say('stopped')}`
    );
  }

  private async pause(ms: number): Promise<void> {
    if (this.run) await this.sleep(ms, this.run.signal);
  }

  private async chooseModel(m: TelegramMessage, sessionId: string, text: string): Promise<void> {
    if (text && !MODEL_NAME.test(text)) return this.tell(m, this.say('modelBad'));
    // Codex takes no name: it opens its own list, whose screen is sent.
    if (!this.deps.info?.(sessionId)?.modelByName) return this.setModel(m, sessionId, '');
    if (text) return this.setModel(m, sessionId, text);
    const now = this.deps.info?.(sessionId)?.model;
    const title = [now && `${this.say('modelNow')} ${now}`, this.say('modelAsk')].filter(Boolean).join('\n');
    const options = CLAUDE_MODELS.map((model): [string, () => Promise<unknown>] => [
      model[0].toUpperCase() + model.slice(1),
      () => this.setModel(m, sessionId, model),
    ]);
    return this.question(m, title, options);
  }

  private async setModel(m: TelegramMessage, sessionId: string, model: string): Promise<void> {
    const before = this.deps.info?.(sessionId)?.model;
    const command = model ? `/model ${model}` : '/model';
    if (!(await this.deps.sendInput(sessionId, `${command}\r`).catch(() => false))) {
      return this.tell(m, this.say('gone'));
    }
    for (let i = 0; model && i < 8; i++) {
      await this.pause(500);
      const now = this.deps.info?.(sessionId)?.model;
      if (now && now !== before) {
        return this.tell(m, `✅ ${this.say('modelNow')} ${now}\n${this.say('modelDefault')}`);
      }
    }
    // No change seen: the CLI may be asking to confirm, or the model was already this one.
    return this.showPicker(m, sessionId);
  }

  /** The CLI's own list on its screen. A lone digit sent next picks from it. */
  private async showPicker(m: TelegramMessage, sessionId: string): Promise<void> {
    await this.pause(1500);
    this.pickers.set(sessionId, Date.now() + QUESTION_MS);
    const screen = (this.deps.screen?.(sessionId) ?? '').trim().replace(/```/g, "'''");
    return this.markdown(m, `${this.say('modelSent')}\n\`\`\`\n${screen}\n\`\`\`\n${this.say('pickNumber')}`);
  }

  private async renameSession(m: TelegramMessage, sessionId: string, name: string): Promise<void> {
    if (!name) return this.tell(m, `${this.say('renameHow')} ${this.name('rename')} …`);
    if (!(await this.deps.rename?.(sessionId, name).catch(() => false))) return this.tell(m, this.say('renameFailed'));
    const session = this.deps.sessions().find((s) => s.id === sessionId);
    if (session) await this.sessionSeen(session);
    return this.tell(m, `✅ ${this.say('renamed')} ${session ? topicName(session.name, sessionId) : name}`);
  }

  private async mute(m: TelegramMessage, sessionId: string, text: string): Promise<void> {
    const ms = muteTime(text);
    if (ms === undefined) return this.tell(m, this.say('muteBad'));
    if (ms) this.store.muted[sessionId] = Date.now() + ms;
    else delete this.store.muted[sessionId];
    await this.save();
    if (!ms) return this.tell(m, `🔊 ${this.say('muteOff')}`);
    const time = duration(ms, this.deps.config().language);
    return this.tell(m, `🔇 ${this.say('muteOn')} ${time}.\n${this.say('muteNote')} ${this.name('mute')} 0`);
  }

  private async newSession(m: TelegramMessage, title: string, elsewhere: boolean): Promise<void> {
    const options = await this.deps.openOptions?.().catch(() => null);
    if (!options?.agents.length) return this.tell(m, this.say('failed'));
    if (!options.cases.length) return this.tell(m, this.say('noCases'));
    const setup: Setup = { options, elsewhere, title: title ? topicName(title, '') : undefined };
    this.setups.set(m.message_thread_id ?? 0, setup);
    return this.ask(m, setup);
  }

  private askReopen(m: TelegramMessage, ownTopic: boolean): Promise<void> {
    const { language } = this.deps.config();
    const open = new Set(this.deps.sessions().map((s) => s.id));
    const closed = this.store.closed.filter((c) => Date.now() - c.closedAt < CLOSED_MS && !open.has(c.id));
    if (!closed.length || !this.deps.reopenSession) return this.tell(m, this.say('nothingClosed'));
    return this.question(
      m,
      this.say('resumeAsk'),
      closed.map((c) => [
        `${topicName(c.name, c.id)} · ${this.say('closedAgo')} ${duration(Math.max(1, Date.now() - c.closedAt), language)}`,
        () => this.reopen(m, c, ownTopic),
      ])
    );
  }

  private async reopen(m: TelegramMessage, closed: ClosedSession, ownTopic: boolean): Promise<void> {
    let opened = false;
    await this.launch(m.message_thread_id ?? 0, m, {
      start: async (claim) => {
        const made = await this.deps.reopenSession!(closed, claim);
        opened = !('error' in made);
        return made;
      },
      about: [closed.agent, closed.dir.split('/').pop() ?? ''],
      failed: (error) => this.tell(m, error),
      ownTopic,
    });
    if (!opened) return;
    this.store.closed = this.store.closed.filter((c) => c !== closed);
    await this.save();
  }

  private async closeByCommand(m: TelegramMessage, sessionId: string): Promise<void> {
    const own = m.message_thread_id ?? 0;
    const name = this.store.topics[sessionId]?.name ?? `#${own}`;
    if (own) this.closeCommands.set(own, m.message_id);
    try {
      await this.deps.closeSession(sessionId, 'telegram_command');
    } catch {
      this.closeCommands.delete(own);
      return this.tell(m, this.say('closeFailed'));
    }
    await this.sessionDeleted(sessionId);
    await this.finishDelete(own, name);
  }

  /** Delete a topic now and say so when it stays, in the main chat: a topic in that state takes no messages. */
  private async finishDelete(topicId: number, name: string): Promise<void> {
    await this.flushDeletes();
    if (!this.store.toDelete.includes(topicId)) return;
    await this.api
      .call('sendMessage', { ...this.target(), text: this.say('closedLater').replace('{name}', () => name) })
      .catch(() => undefined);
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
    if (command) return this.runCommand(first, command, sessionId);
    if (files.length || recording) this.questions.delete(own);
    else if (!openedFor && (await this.answered(first, written))) return;
    const canOpen = !sessionId && this.deps.openOptions && !this.store.toDelete.includes(own);
    if (canOpen && first.forum_topic_created) return this.setUp(own, group);
    if (!recording && !files.length && !written) {
      if (first.sticker || first.location || first.contact || first.poll)
        await this.tell(first, this.say('unsupported'));
      return; // a service message
    }
    if (canOpen) return this.setUp(own, group);
    if (!sessionId) return this.tell(first, this.say('unlinked'));
    const setup = openedFor ? undefined : this.setups.get(own);
    if (setup) {
      // `/new` in a session's topic: only its numbers belong to the bot, words still go to the agent.
      if (/^\d{1,3}$/.test(written.trim()) && !files.length) return this.setUp(own, group);
      this.setups.delete(own);
    }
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
    const picking = (this.pickers.get(sessionId) ?? 0) > Date.now() && /^\d\r$/.test(line);
    const keys = picking || (/^\d\r$/.test(line) && this.deps.awaitingChoice(sessionId)) ? line.slice(0, -1) : line;
    if (!picking) this.pickers.delete(sessionId);
    if (!(await this.deps.sendInput(sessionId, keys).catch(() => false))) return this.tell(first, this.say('gone'));
    if (picking) return this.showPicker(first, sessionId);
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
