/**
 * @fileoverview The commands of the Telegram topics: their names, their words and what they print.
 *
 * Pure. `telegram-topics.ts` reads the messages and carries the commands out.
 *
 *   - A command is obeyed only in the alert language. Any other `/word` belongs to the agent.
 *   - Only the actions in `TAKES_TEXT` accept words after the name: `/fechar o arquivo` is a prompt.
 *
 * @module telegram-commands
 */

import type { AlertLanguage } from './telegram-alerts.js';

export type CommandAction =
  | 'sessions'
  | 'status'
  | 'answer'
  | 'stop'
  | 'new'
  | 'compact'
  | 'clear'
  | 'model'
  | 'rename'
  | 'mute'
  | 'resume'
  | 'usage'
  | 'close'
  | 'help';

const ENGLISH: Record<string, CommandAction> = {
  sessions: 'sessions',
  status: 'status',
  screen: 'answer',
  stop: 'stop',
  new: 'new',
  compact: 'compact',
  clear: 'clear',
  model: 'model',
  rename: 'rename',
  mute: 'mute',
  resume: 'resume',
  usage: 'usage',
  close: 'close',
  help: 'help',
};

/** One name per action. Telegram's menu takes only a-z, 0-9 and _, and shows them in this order. */
export const COMMANDS: Record<AlertLanguage, Record<string, CommandAction>> = {
  'pt-BR': {
    sessoes: 'sessions',
    status: 'status',
    tela: 'answer',
    parar: 'stop',
    nova: 'new',
    compactar: 'compact',
    limpar: 'clear',
    modelo: 'model',
    renomear: 'rename',
    silenciar: 'mute',
    retomar: 'resume',
    uso: 'usage',
    fechar: 'close',
    ajuda: 'help',
  },
  en: ENGLISH,
  'zh-CN': ENGLISH,
};

const TAKES_TEXT: ReadonlySet<CommandAction> = new Set(['new', 'model', 'rename', 'mute']);

export interface Command {
  action: CommandAction;
  /** What was written after the name. */
  text: string;
}

export function parseCommand(message: string, language: AlertLanguage): Command | undefined {
  const [, name = '', rest = ''] = /^\/([^\s@/]+)(?:@\w+)?(?:\s+([^]*))?$/.exec(message.trim()) ?? [];
  const known = COMMANDS[language];
  const action = Object.hasOwn(known, name.toLowerCase()) ? known[name.toLowerCase()] : undefined;
  if (!action || (rest && !TAKES_TEXT.has(action))) return undefined;
  return { action, text: rest.replace(/\s+/g, ' ').trim() };
}

/** The name an action has in a language, with its slash. */
export function commandName(action: CommandAction, language: AlertLanguage): string {
  return `/${Object.entries(COMMANDS[language]).find(([, a]) => a === action)![0]}`;
}

/** Offered by number; anything else can be written after the command. */
export const CLAUDE_MODELS = ['fable', 'opus', 'sonnet', 'haiku'];
/** Typed into the CLI as is, so nothing but a model id goes through. */
export const MODEL_NAME = /^[A-Za-z0-9][\w.:/[\]-]{0,79}$/;

export const MUTE_DEFAULT_MS = 60 * 60_000;
const MUTE_MAX_MS = 7 * 24 * 60 * 60_000;

/** `30`, `30m`, `2h`, `1d`, `1h30`; empty is one hour, 0 ends the pause, undefined was not understood. */
export function muteTime(text: string): number | undefined {
  if (!text) return MUTE_DEFAULT_MS;
  const m =
    /^(?:(\d{1,3})\s*(?:d|dias?|days?|天))?\s*(?:(\d{1,3})\s*(?:h|horas?|hours?|小时))?\s*(?:(\d{1,4})\s*(?:m|min|mins|minutos?|minutes?|分钟?)?)?$/i.exec(
      text
    );
  if (!m) return undefined;
  const [d, h, min] = m.slice(1).map((n) => Number(n ?? 0));
  return Math.min(MUTE_MAX_MS, ((d * 24 + h) * 60 + min) * 60_000);
}

export type SessionPhase = 'working' | 'waiting' | 'idle' | 'exited';

export interface SessionInfo {
  phase: SessionPhase;
  /** The name people know the CLI by. */
  agent: string;
  /** `/model <name>` works; otherwise `/model` opens the CLI's own list. */
  modelByName: boolean;
  /** The CLI's command for a new conversation. */
  clearCommand: string;
  model?: string;
  /** The folder's name. */
  folder?: string;
  /** Tokens in the conversation and what the model takes, when the CLI reports them. */
  context?: { tokens: number; windowSize?: number };
  /** Last activity, epoch ms. */
  activeAt: number;
}

export const COMMAND_TEXT: Record<AlertLanguage, Record<string, string>> = {
  'pt-BR': {
    sessionsHelp: 'Lista as sessões abertas e o estado de cada uma',
    statusHelp: 'Modelo, contexto e tempo parada desta sessão',
    answerHelp: 'Mostra a última resposta do agente',
    stopHelp: 'Interrompe o agente sem fechar a sessão',
    newHelp: 'Abre uma sessão nova: escolha o agente e o caso',
    compactHelp: 'Resume a conversa para liberar contexto',
    clearHelp: 'Começa uma conversa nova nesta sessão',
    modelHelp: 'Troca o modelo desta sessão',
    renameHelp: 'Muda o nome da sessão e do tópico',
    muteHelp: 'Pausa os avisos desta sessão (1 hora, ou o tempo que você disser)',
    resumeHelp: 'Reabre uma sessão fechada há pouco',
    usageHelp: 'Mostra o uso do Claude Code e do Codex',
    closeHelp: 'Fecha a sessão e apaga este tópico',
    helpHelp: 'Lista os comandos',
    day: 'd',
    hour: 'h',
    minute: 'min',
    now: 'agora',
    noSession: 'Não há sessão ligada a esta conversa. Envie o comando no tópico da sessão.',
    sessionsTitle: 'Sessões abertas',
    noSessions: 'Nenhuma sessão aberta.',
    working: 'Trabalhando',
    waiting: 'Esperando sua resposta',
    idle: 'Parada',
    exited: 'Agente encerrado',
    since: 'há',
    agent: 'Agente',
    model: 'Modelo',
    folder: 'Pasta',
    context: 'Contexto',
    contextUsed: 'usado',
    unknown: 'sem informação',
    muted: 'Avisos pausados por mais',
    noAnswer: 'Ainda não há resposta do agente nesta sessão.',
    lastAnswer: 'Última resposta',
    stopped: 'Interrompi o agente. A sessão continua aberta.',
    stopSent: 'Enviei a interrupção, mas o agente ainda parece ocupado.',
    notWorking: 'O agente já parecia parado. Enviei a interrupção mesmo assim.',
    busy: 'O agente está trabalhando. Espere ele terminar ou interrompa antes:',
    choice: 'O agente está esperando uma resposta sua. Responda ou interrompa antes:',
    compacting: 'Pedi ao agente para resumir a conversa.',
    clearAsk: 'Começar uma conversa nova? O agente esquece o que foi dito até aqui.',
    yes: 'Sim, começar do zero',
    cancel: 'Cancelar',
    cancelled: 'Cancelado.',
    cleared: 'Conversa nova iniciada nesta sessão.',
    modelAsk: 'Qual modelo você quer usar?',
    modelNow: 'Modelo em uso:',
    modelDefault: 'O Claude Code também passa a usar este modelo nas sessões novas.',
    modelBad: 'Não reconheci esse nome de modelo.',
    modelSent: 'Troca enviada. É isto que o agente mostra agora:',
    pickNumber: 'Para escolher, responda só com o número.',
    renameHow: 'Escreva o nome novo depois do comando:',
    renamed: 'Novo nome:',
    renameFailed: 'Não consegui mudar o nome.',
    muteBad: 'Não entendi o tempo. Exemplos: 30m, 2h, 1d.',
    muteOn: 'Avisos desta sessão pausados por',
    muteNote: 'O que você perguntar aqui continua sendo respondido. Para voltar antes:',
    muteOff: 'Avisos desta sessão ligados de novo.',
    resumeAsk: 'Qual sessão você quer reabrir?',
    closedAgo: 'fechada há',
    nothingClosed: 'Nenhuma sessão fechada nos últimos 7 dias.',
    startedOver: 'Não encontrei a conversa anterior, então ela começou do zero.',
    failed: 'Não consegui fazer isso agora. Tente de novo.',
    helpTitle: 'Comandos',
    helpNote: 'Qualquer outra mensagem no tópico vai para o agente.',
  },
  en: {
    sessionsHelp: 'List the open sessions and the state of each one',
    statusHelp: 'Model, context and idle time of this session',
    answerHelp: "Show the agent's last answer",
    stopHelp: 'Interrupt the agent without closing the session',
    newHelp: 'Open a new session: choose the agent and the case',
    compactHelp: 'Summarize the conversation to free context',
    clearHelp: 'Start a new conversation in this session',
    modelHelp: 'Change the model of this session',
    renameHelp: 'Rename the session and its topic',
    muteHelp: 'Pause the alerts of this session (1 hour, or the time you give)',
    resumeHelp: 'Reopen a session closed recently',
    usageHelp: 'Show Claude Code and Codex usage',
    closeHelp: 'Close the session and delete this topic',
    helpHelp: 'List the commands',
    day: 'd',
    hour: 'h',
    minute: 'min',
    now: 'now',
    noSession: "No session is linked to this chat. Send the command in the session's topic.",
    sessionsTitle: 'Open sessions',
    noSessions: 'No open sessions.',
    working: 'Working',
    waiting: 'Waiting for your answer',
    idle: 'Idle',
    exited: 'Agent exited',
    since: 'for',
    agent: 'Agent',
    model: 'Model',
    folder: 'Folder',
    context: 'Context',
    contextUsed: 'used',
    unknown: 'not reported',
    muted: 'Alerts paused for another',
    noAnswer: 'The agent has not answered in this session yet.',
    lastAnswer: 'Last answer',
    stopped: 'The agent was interrupted. The session is still open.',
    stopSent: 'The interruption was sent, but the agent still looks busy.',
    notWorking: 'The agent already looked idle. The interruption was sent anyway.',
    busy: 'The agent is working. Wait for it to finish, or interrupt it first:',
    choice: 'The agent is waiting for your answer. Answer it, or interrupt it first:',
    compacting: 'The agent was asked to summarize the conversation.',
    clearAsk: 'Start a new conversation? The agent forgets everything said so far.',
    yes: 'Yes, start over',
    cancel: 'Cancel',
    cancelled: 'Cancelled.',
    cleared: 'A new conversation started in this session.',
    modelAsk: 'Which model do you want to use?',
    modelNow: 'Model in use:',
    modelDefault: 'Claude Code also uses this model for new sessions from now on.',
    modelBad: 'That is not a model name I recognize.',
    modelSent: 'The change was sent. This is what the agent shows now:',
    pickNumber: 'To choose, answer with only the number.',
    renameHow: 'Write the new name after the command:',
    renamed: 'New name:',
    renameFailed: 'The name could not be changed.',
    muteBad: 'I did not understand the time. Examples: 30m, 2h, 1d.',
    muteOn: 'Alerts of this session paused for',
    muteNote: 'What you ask here is still answered. To turn them back on earlier:',
    muteOff: 'Alerts of this session are on again.',
    resumeAsk: 'Which session do you want to reopen?',
    closedAgo: 'closed for',
    nothingClosed: 'No session was closed in the last 7 days.',
    startedOver: 'The earlier conversation was not found, so it started over.',
    failed: 'That could not be done right now. Try again.',
    helpTitle: 'Commands',
    helpNote: 'Any other message in the topic goes to the agent.',
  },
  'zh-CN': {
    sessionsHelp: '列出打开的会话及其状态',
    statusHelp: '此会话的模型、上下文和空闲时间',
    answerHelp: '显示代理的最后一次回答',
    stopHelp: '中断代理，但不关闭会话',
    newHelp: '打开新会话：选择代理和案例',
    compactHelp: '压缩对话以释放上下文',
    clearHelp: '在此会话中开始新对话',
    modelHelp: '更换此会话的模型',
    renameHelp: '重命名会话及其话题',
    muteHelp: '暂停此会话的提醒（1 小时，或您指定的时间）',
    resumeHelp: '重新打开最近关闭的会话',
    usageHelp: '显示 Claude Code 和 Codex 的用量',
    closeHelp: '关闭会话并删除此话题',
    helpHelp: '列出命令',
    day: '天',
    hour: '小时',
    minute: '分钟',
    now: '刚刚',
    noSession: '此聊天未关联会话。请在会话的话题中发送该命令。',
    sessionsTitle: '打开的会话',
    noSessions: '没有打开的会话。',
    working: '工作中',
    waiting: '等待您的回答',
    idle: '空闲',
    exited: '代理已退出',
    since: '已',
    agent: '代理',
    model: '模型',
    folder: '文件夹',
    context: '上下文',
    contextUsed: '已用',
    unknown: '无信息',
    muted: '提醒暂停，剩余',
    noAnswer: '此会话中代理尚未回答。',
    lastAnswer: '最后一次回答',
    stopped: '已中断代理。会话仍然打开。',
    stopSent: '已发送中断，但代理似乎仍在忙碌。',
    notWorking: '代理似乎已空闲，仍已发送中断。',
    busy: '代理正在工作。请等待其完成，或先中断：',
    choice: '代理正在等待您的回答。请先回答，或先中断：',
    compacting: '已请求代理压缩对话。',
    clearAsk: '开始新对话？代理将忘记到目前为止的所有内容。',
    yes: '是，重新开始',
    cancel: '取消',
    cancelled: '已取消。',
    cleared: '已在此会话中开始新对话。',
    modelAsk: '您想使用哪个模型？',
    modelNow: '当前模型：',
    modelDefault: 'Claude Code 之后的新会话也会使用此模型。',
    modelBad: '无法识别该模型名称。',
    modelSent: '已发送更换请求。代理当前显示：',
    pickNumber: '如需选择，请只回复数字。',
    renameHow: '请在命令后输入新名称：',
    renamed: '新名称：',
    renameFailed: '无法更改名称。',
    muteBad: '无法识别时间。示例：30m、2h、1d。',
    muteOn: '此会话的提醒已暂停',
    muteNote: '您在此提出的问题仍会得到回答。如需提前恢复：',
    muteOff: '此会话的提醒已恢复。',
    resumeAsk: '您想重新打开哪个会话？',
    closedAgo: '已关闭',
    nothingClosed: '过去 7 天内没有关闭的会话。',
    startedOver: '未找到之前的对话，因此已重新开始。',
    failed: '暂时无法完成。请重试。',
    helpTitle: '命令',
    helpNote: '话题中的其他消息都会发送给代理。',
  },
};

export function duration(ms: number, language: AlertLanguage): string {
  const text = COMMAND_TEXT[language];
  const minutes = Math.ceil(ms / 60_000);
  const [d, h, m] = [Math.floor(minutes / 1440), Math.floor((minutes % 1440) / 60), minutes % 60];
  const parts = d
    ? [`${d} ${text.day}`, h && `${h} ${text.hour}`]
    : [h && `${h} ${text.hour}`, m && `${m} ${text.minute}`];
  return parts.filter(Boolean).join(' ');
}

const PHASE_MARK: Record<SessionPhase, string> = { waiting: '🟠', working: '🟢', idle: '⚪', exited: '⚫' };
const PHASES: SessionPhase[] = ['waiting', 'working', 'idle', 'exited'];

const idleFor = (info: SessionInfo, language: AlertLanguage, now: number): string =>
  info.phase === 'working' || now - info.activeAt < 60_000
    ? ''
    : ` ${COMMAND_TEXT[language].since} ${duration(now - info.activeAt, language)}`;

/** Every open session, the ones that need an answer first. Markdown. */
export function sessionsText(
  sessions: { name: string; info: SessionInfo; muted?: boolean }[],
  language: AlertLanguage,
  now = Date.now()
): string {
  const text = COMMAND_TEXT[language];
  if (!sessions.length) return text.noSessions;
  const groups = PHASES.flatMap((phase) => {
    const own = sessions.filter((s) => s.info.phase === phase).sort((a, b) => b.info.activeAt - a.info.activeAt);
    if (!own.length) return [];
    const rows = own.map((s) => {
      const about = [s.info.agent, idleFor(s.info, language, now).trim()].filter(Boolean).join(' · ');
      return `• ${s.name}${s.muted ? ' 🔇' : ''}\n   ${about}`;
    });
    return [`${PHASE_MARK[phase]} **${text[phase]}** (${own.length})\n${rows.join('\n')}`];
  });
  return [`🗂️ **${text.sessionsTitle}** · ${sessions.length}`, ...groups].join('\n\n');
}

/** Markdown. */
export function statusText(
  name: string,
  info: SessionInfo,
  mutedMs: number,
  language: AlertLanguage,
  now = Date.now()
): string {
  const text = COMMAND_TEXT[language];
  const { tokens = 0, windowSize } = info.context ?? {};
  const thousands = (n: number) => (n >= 1_000_000 ? `${+(n / 1_000_000).toFixed(1)}M` : `${Math.round(n / 1000)}k`);
  const context = !tokens
    ? text.unknown
    : windowSize
      ? `${Math.round((tokens / windowSize) * 100)}% ${text.contextUsed} (${thousands(tokens)} / ${thousands(windowSize)})`
      : thousands(tokens);
  return [
    `**${name}**`,
    `${PHASE_MARK[info.phase]} ${text[info.phase]}${idleFor(info, language, now)}`,
    '',
    `🤖 ${text.agent}: ${info.agent}`,
    `🧠 ${text.model}: ${info.model ?? text.unknown}`,
    `📚 ${text.context}: ${context}`,
    ...(info.folder ? [`📁 ${text.folder}: ${info.folder}`] : []),
    ...(mutedMs > 0 ? [`🔇 ${text.muted} ${duration(mutedMs, language)}`] : []),
  ].join('\n');
}

/** Markdown. */
export function helpText(language: AlertLanguage): string {
  const text = COMMAND_TEXT[language];
  const rows = Object.entries(COMMANDS[language]).map(([name, action]) => `/${name}\n${text[`${action}Help`]}`);
  return [`📖 **${text.helpTitle}**`, ...rows, text.helpNote].join('\n\n');
}
