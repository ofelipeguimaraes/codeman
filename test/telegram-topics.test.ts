// @vitest-environment node
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TelegramAlerts } from '../src/telegram-alerts.js';
import {
  TelegramApi,
  TelegramTopics,
  topicName,
  toTelegramHtml,
  usageText,
  type TelegramTopicsDeps,
} from '../src/telegram-topics.js';

const TOKEN = '12345:fixture_bot_credentials_only';
const CHAT = 987654;

/** The parts of the Bot API the bridge uses, with the answers measured on the real one. */
class FakeTelegram {
  topics = new Map<number, string>();
  calls: { method: string; params: Record<string, any> }[] = [];
  updates: { update_id: number; message: any }[] = [];
  topicMode = true;
  offline = false;
  loseCreateAnswer = false;
  conflict = false;
  rejectHtml = false;
  /** Topics the person still sees and the bot cannot reach (tdlib/telegram-bot-api#905). */
  stuck = new Set<number>();
  nextTopic = 100;
  nextUpdate = 5000;

  fetch = async (url: URL, init: RequestInit): Promise<Response> => {
    if (init.signal?.aborted) throw new Error('aborted');
    if (this.offline) throw new Error(`connect failed ${url.href}`);
    if (url.pathname.startsWith('/file/')) return new Response(new Uint8Array([1, 2, 3]));
    const method = url.pathname.split('/').pop()!;
    const params = init.body ? JSON.parse(String(init.body)) : {};
    this.calls.push({ method, params });
    const bad = (description: string, status = 400) => Response.json({ ok: false, description }, { status });
    const ok = (result: unknown = true) => Response.json({ ok: true, result });
    const thread = params.message_thread_id;
    switch (method) {
      case 'getMe':
        return ok({ has_topics_enabled: this.topicMode });
      case 'createForumTopic': {
        const id = this.nextTopic++;
        this.topics.set(id, params.name);
        this.push({ message_thread_id: id, forum_topic_created: { name: params.name } }, { id: 1, is_bot: true });
        if (this.loseCreateAnswer) throw new Error('timeout');
        return ok({ message_thread_id: id });
      }
      case 'editForumTopic':
        if (!this.topics.has(thread)) return bad('Bad Request: TOPIC_ID_INVALID');
        this.topics.set(thread, params.name);
        return ok();
      case 'deleteForumTopic':
        if (this.stuck.has(thread)) return bad('Bad Request: TOPIC_ID_INVALID');
        return this.topics.delete(thread) ? ok() : bad('Bad Request: TOPIC_ID_INVALID');
      case 'deleteMessage':
        return bad(
          this.topics.has(params.message_id)
            ? "Bad Request: message can't be deleted"
            : 'Bad Request: message to delete not found'
        );
      case 'sendMessage':
        if (thread && !this.topics.has(thread)) return bad('Bad Request: message thread not found');
        if (this.rejectHtml && params.parse_mode) return bad("Bad Request: can't parse entities");
        return ok({ message_id: 1 });
      case 'getUpdates':
        if (this.conflict) return bad('Conflict: terminated by other getUpdates request', 409);
        this.updates = this.updates.filter((u) => u.update_id >= (params.offset ?? 0));
        await delay(2);
        return ok([...this.updates]);
      case 'getFile':
        return ok({ file_path: 'voice/file_1.oga', file_size: 3 });
      default:
        return ok();
    }
  };

  push(message: Record<string, unknown>, from: Record<string, unknown> = { id: CHAT }, chat = { id: CHAT, type: 'private' }) {
    const update_id = this.nextUpdate++;
    this.updates.push({ update_id, message: { message_id: update_id, date: Date.now() / 1000, chat, from, ...message } });
  }
  sent = (method = 'sendMessage') => this.calls.filter((c) => c.method === method).map((c) => c.params);
}

let dir: string;
let tg: FakeTelegram;
let open: { id: string; name: string; spawned?: boolean }[];
let active: boolean;
let bridge: TelegramTopics;
let sendInput: ReturnType<typeof vi.fn>;
let closeSession: ReturnType<typeof vi.fn>;
let transcribe: ReturnType<typeof vi.fn>;
let awaiting: boolean;
let exited: boolean;

function make(extra: Partial<TelegramTopicsDeps> = {}) {
  return new TelegramTopics({
    configDir: dir,
    fetchImpl: tg.fetch,
    config: () => ({ active, token: TOKEN, chatId: String(CHAT), language: 'pt-BR' }),
    sessions: () => open,
    sendInput: sendInput as never,
    closeSession: closeSession as never,
    agentExited: () => exited,
    awaitingChoice: () => awaiting,
    sessionDir: () => dir,
    transcribe: transcribe as never,
    sleep: (_ms, signal) => delay(2, undefined, { signal }),
    ...extra,
  });
}
const until = (check: () => unknown) => vi.waitFor(() => expect(check()).toBeTruthy(), { timeout: 3000, interval: 5 });
const settle = () => delay(80);
const threadOf = (name: string) => [...tg.topics].find(([, n]) => n === name)?.[0];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'codeman-topics-'));
  tg = new FakeTelegram();
  open = [
    { id: 's1', name: 'w1-app: Ajuste de faturamento' },
    { id: 's2', name: 'w2-app' },
  ];
  active = true;
  awaiting = false;
  exited = false;
  sendInput = vi.fn(async () => true);
  closeSession = vi.fn(async (id: string) => {
    open = open.filter((s) => s.id !== id);
    await bridge.sessionDeleted(id);
  });
  transcribe = vi.fn(async () => 'rode os testes');
  bridge = make();
});
afterEach(async () => {
  bridge.stop();
  await delay(10);
  // A save may still be landing.
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});
const ready = async () => {
  await bridge.start();
  await until(() => tg.topics.size === open.filter((s) => !s.spawned).length && bridge.state === 'connected');
};

describe('topics follow sessions', () => {
  it('makes one topic per open session, leaving spawned ones for their first alert', async () => {
    open.push({ id: 's3', name: 'w3-worker', spawned: true });
    await ready();
    expect([...tg.topics.values()].sort()).toEqual(['Ajuste de faturamento', 'w2-app']);
    await bridge.post(open[2], '✅ Concluído');
    expect(threadOf('w3-worker')).toBeDefined();
    expect((await stat(join(dir, 'telegram-topics.json'))).mode & 0o777).toBe(0o600);
  });

  it('renames with the tab, and keeps the topics over a restart', async () => {
    await ready();
    const id = threadOf('w2-app')!;
    await bridge.sessionSeen({ id: 's2', name: 'w2-app: Nova tarefa' });
    expect(tg.topics.get(id)).toBe('Nova tarefa');
    open[1].name = 'w2-app: Nova tarefa';
    bridge.stop();
    bridge = make();
    await ready();
    await settle();
    expect(tg.sent('createForumTopic')).toHaveLength(2);
  });

  it('deletes the topic of a closed session, and retries when Telegram did not answer', async () => {
    await ready();
    tg.offline = true;
    await bridge.sessionDeleted('s1');
    expect(tg.topics.size).toBe(2);
    tg.offline = false;
    await until(() => tg.topics.size === 1);
    expect(threadOf('w2-app')).toBeDefined();
    await settle();
    expect(closeSession).not.toHaveBeenCalled();
  });

  it('deletes a topic whose session closed while it was being created', async () => {
    await ready();
    const making = bridge.sessionSeen({ id: 's9', name: 'w9' }, true);
    await bridge.sessionDeleted('s9');
    await making;
    await until(() => threadOf('w9') === undefined);
  });

  it('cleans up a topic whose creation was made but never answered', async () => {
    await ready();
    tg.loseCreateAnswer = true;
    await bridge.sessionSeen({ id: 's9', name: 'w9' }, true);
    expect(threadOf('w9')).toBeDefined();
    tg.loseCreateAnswer = false;
    await until(() => threadOf('w9') === undefined);
  });

  it('does nothing while switched off', async () => {
    active = false;
    await bridge.start();
    expect(await bridge.post(open[0], 'x')).toBeNull();
    await bridge.notifyDialog(open[0], () => 'x');
    expect(tg.calls).toHaveLength(0);
    expect(bridge.state).toBe('off');
  });
});

describe('a deleted topic closes its session', () => {
  it('closes only that session', async () => {
    await ready();
    tg.topics.delete(threadOf('w2-app')!);
    await bridge.post(open[1], 'x');
    await until(() => closeSession.mock.calls.length);
    await settle();
    expect(closeSession.mock.calls).toEqual([['s2']]);
    expect(threadOf('Ajuste de faturamento')).toBeDefined();
  });

  it('closes no session while Telegram is unreachable or topic mode is off', async () => {
    await ready();
    tg.offline = true;
    await bridge.post(open[1], 'x');
    await settle();
    tg.topicMode = false;
    tg.topics.delete(threadOf('w2-app')!);
    tg.offline = false;
    await bridge.post(open[1], 'x');
    await settle();
    expect(closeSession).not.toHaveBeenCalled();
  });

  it('closes no session when every topic vanished at once', async () => {
    await ready();
    tg.topics.clear();
    await bridge.post(open[1], 'x');
    await until(() => tg.sent().some((p) => /Todos os tópicos/.test(p.text)));
    await settle();
    expect(closeSession).not.toHaveBeenCalled();
  });

  it('does not recreate a deleted topic for an alert that arrives before the check', async () => {
    await ready();
    tg.topics.delete(threadOf('w2-app')!);
    expect(await bridge.post(open[1], '✅ Concluído')).toMatchObject({ ok: false });
    await until(() => closeSession.mock.calls.length);
    expect(tg.sent('createForumTopic')).toHaveLength(2);
  });
});

describe('stays within the limits of the Bot API', () => {
  it('calls nothing but the poll while idle, however long it runs', async () => {
    await ready();
    const before = tg.calls.filter((c) => c.method !== 'getUpdates').length;
    await delay(300); // about 150 cleanup ticks here
    expect(tg.calls.filter((c) => c.method !== 'getUpdates')).toHaveLength(before);
  });

  it('leaves a refused method alone until the time given, and keeps using the others', async () => {
    let calls = 0;
    const api = new TelegramApi(TOKEN, async (url) => {
      calls++;
      const refused = String(url).endsWith('/sendMessage');
      const body = refused
        ? { ok: false, description: 'Too Many Requests: retry after 55058', parameters: { retry_after: 55058 } }
        : { ok: true, result: true };
      return new Response(JSON.stringify(body), { status: refused ? 429 : 200 });
    });
    for (let i = 0; i < 5; i++) await expect(api.call('sendMessage')).rejects.toMatchObject({ status: 429 });
    expect(calls).toBe(1);
    await expect(api.call('getMe')).resolves.toBe(true);
    expect(calls).toBe(2);
  });

  it('does not insist on a name Telegram refuses', async () => {
    let edits = 0;
    bridge = make({
      fetchImpl: async (url, init) => {
        if (!String(url).endsWith('/editForumTopic')) return tg.fetch(url as URL, init as RequestInit);
        edits++;
        return Response.json({ ok: false, description: 'Bad Request: name' }, { status: 400 });
      },
    });
    await ready();
    for (let i = 0; i < 5; i++) await bridge.sessionSeen({ id: 's2', name: 'w2-app: Outro nome' });
    expect(edits).toBe(1);
  });
});

describe('commands', () => {
  const inTopic = (text: string, name = 'w2-app', extra = {}) =>
    tg.push({ message_thread_id: threadOf(name), text, ...extra });
  const speaking = (language: 'pt-BR' | 'en' | 'zh-CN', extra: Partial<TelegramTopicsDeps> = {}) =>
    make({ config: () => ({ active, token: TOKEN, chatId: String(CHAT), language }), ...extra });

  it.each([
    ['pt-BR', '/fechar'],
    ['pt-BR', '/Fechar@some_bot'],
    ['en', '/close'],
    ['zh-CN', '/close'],
  ] as const)('in %s, %s closes only its session and deletes the topic', async (language, text) => {
    bridge = speaking(language);
    await ready();
    exited = true; // a dead agent's session can be closed too
    inTopic(text);
    await until(() => tg.topics.size === 1);
    await settle();
    expect(closeSession.mock.calls).toEqual([['s2', 'telegram_command']]);
    expect(threadOf('Ajuste de faturamento')).toBeDefined();
    expect(tg.sent('deleteForumTopic')).toHaveLength(1);
    expect(sendInput).not.toHaveBeenCalled();
    expect(tg.sent()).toHaveLength(0);
  });

  it('types a command of another language, or one with more text, into the session', async () => {
    await ready();
    inTopic('/usage');
    inTopic('/fechar o arquivo');
    inTopic('/toString');
    inTopic('/encerrar');
    await until(() => sendInput.mock.calls.length === 4);
    expect(sendInput.mock.calls.map((c) => c[1])).toEqual([
      '/usage\r',
      '/fechar o arquivo\r',
      '/toString\r',
      '/encerrar\r',
    ]);
    expect(closeSession).not.toHaveBeenCalled();
  });

  it('closes nothing from the main chat, or with a command that waited too long', async () => {
    await ready();
    tg.push({ text: '/fechar' });
    inTopic('/fechar', 'w2-app', { date: Date.now() / 1000 - 3600 });
    await until(() => tg.sent().length === 2);
    expect(tg.sent()[0].text).toMatch(/Não há sessão/);
    expect(closeSession).not.toHaveBeenCalled();
  });

  it('reacts to a command when Telegram takes no words', async () => {
    bridge = make({
      fetchImpl: async (url, init) =>
        String(url).endsWith('/sendMessage')
          ? Response.json({ ok: false, parameters: { retry_after: 900 } }, { status: 429 })
          : tg.fetch(url as URL, init as RequestInit),
    });
    await ready();
    tg.push({ text: '/fechar' });
    await until(() => tg.sent('setMessageReaction').length);
    expect(tg.sent('setMessageReaction')[0].reaction).toEqual([{ type: 'emoji', emoji: '👀' }]);
  });

  it.each([
    ['pt-BR', '/fechar', '✅ Encerrada · w2-app'],
    ['en', '/close', '✅ Closed · w2-app'],
    ['zh-CN', '/close', '✅ 已关闭 · w2-app'],
  ] as const)('in %s, marks the topic as closed before deleting it', async (language, text, name) => {
    bridge = speaking(language);
    await ready();
    const id = threadOf('w2-app')!;
    tg.calls.length = 0;
    inTopic(text);
    await until(() => !tg.topics.has(id));
    await settle();
    const about = tg.calls.filter((c) => /^(edit|delete)ForumTopic$/.test(c.method) && c.params.message_thread_id === id);
    expect(about.map((c) => [c.method, c.params.name])).toEqual([
      ['editForumTopic', name],
      ['deleteForumTopic', undefined],
    ]);
  });

  it('lets the app finish sending the command before anything is deleted', async () => {
    let release = () => {};
    const waits: number[] = [];
    bridge = make({
      sleep: (ms, signal) => {
        if (ms !== 5000) return delay(2, undefined, { signal });
        waits.push(ms);
        return new Promise<void>((resolve) => (release = resolve));
      },
    });
    await ready();
    const id = threadOf('w2-app')!;
    inTopic('/fechar');
    const command = tg.updates.at(-1)!.message.message_id;
    await until(() => waits.length);
    await settle();
    expect(closeSession).toHaveBeenCalledOnce();
    expect(tg.topics.get(id)).toBe('✅ Encerrada · w2-app');
    expect(tg.sent('deleteForumTopic')).toHaveLength(0);
    release();
    await until(() => !tg.topics.has(id));
    expect(tg.sent('deleteMessage').map((p) => p.message_id)).toEqual([command]);
    await settle();
    expect(waits).toHaveLength(1);
  });

  it('deletes the topic even when Telegram refuses its closed name', async () => {
    bridge = make({
      fetchImpl: async (url, init) =>
        String(url).endsWith('/editForumTopic')
          ? Response.json({ ok: false, parameters: { retry_after: 900 } }, { status: 429 })
          : tg.fetch(url as URL, init as RequestInit),
    });
    await ready();
    const id = threadOf('w2-app')!;
    inTopic('/fechar');
    await until(() => !tg.topics.has(id));
  });

  it('says so when the topic could not be deleted yet', async () => {
    bridge = make({
      fetchImpl: async (url, init) =>
        String(url).endsWith('/deleteForumTopic')
          ? Response.json({ ok: false, description: 'Too Many Requests', parameters: { retry_after: 900 } }, { status: 429 })
          : tg.fetch(url as URL, init as RequestInit),
    });
    await ready();
    inTopic('/fechar');
    await until(() => tg.sent().some((p) => /ainda não apagou o tópico «w2-app»/.test(p.text)));
    expect(closeSession).toHaveBeenCalledOnce();
  });

  it('does not take "no such topic" for a deletion while the topic is still there', async () => {
    bridge = make({ sleep: (_ms, signal) => delay(150, undefined, { signal }) }); // room between two tries
    await ready();
    const stuck = threadOf('w2-app')!;
    tg.stuck.add(stuck);
    inTopic('/fechar');
    await until(() => tg.sent().length);
    expect(tg.sent()[0].message_thread_id).toBeUndefined(); // that topic takes no messages
    expect(tg.sent()[0].text).toContain('«w2-app»');
    tg.stuck.clear();
    await until(() => !tg.topics.has(stuck)); // the cleanup loop gets it
    expect(tg.sent()).toHaveLength(1);
  });

  it('gives up on a refused topic after a few tries, and still deletes the others', async () => {
    await ready();
    const [stuck, other] = [threadOf('w2-app')!, threadOf('Ajuste de faturamento')!];
    tg.stuck.add(stuck);
    inTopic('/fechar');
    await until(() => tg.sent('deleteForumTopic').length);
    await bridge.sessionDeleted('s1');
    await until(() => !tg.topics.has(other));
    await settle();
    expect(tg.sent('deleteForumTopic').filter((p) => p.message_thread_id === stuck)).toHaveLength(5);
  });

  it('deletes a topic left behind by a closed session', async () => {
    await ready();
    tg.topics.set(77, 'antigo');
    inTopic('/fechar', 'antigo');
    await until(() => !tg.topics.has(77));
    await settle();
    expect(closeSession).not.toHaveBeenCalled();
    expect(tg.sent()).toHaveLength(0);
  });

  it('publishes the menu in the alert language, once, with the names Telegram takes', async () => {
    let language: 'zh-CN' | 'pt-BR' = 'zh-CN';
    bridge = make({ config: () => ({ active, token: TOKEN, chatId: String(CHAT), language }) });
    await ready();
    await bridge.reload();
    await settle();
    expect(tg.sent('setMyCommands')).toHaveLength(1);
    expect(tg.sent('setMyCommands')[0]).toMatchObject({
      scope: { type: 'chat', chat_id: CHAT },
    });
    expect(tg.sent('setMyCommands')[0].commands).toHaveLength(14);
    language = 'pt-BR';
    await bridge.reload();
    await until(() => tg.sent('setMyCommands').length === 2);
    const names = tg.sent('setMyCommands')[1].commands.map((c: { command: string }) => c.command);
    expect(names).toContain('sessoes');
    for (const name of names) expect(name).toMatch(/^[a-z0-9_]{1,32}$/);
  });

  it('answers usage where it was asked, the main chat included', async () => {
    const usage = vi.fn(async () => ({ claude: { fiveHour: { usedPercentage: 42, resetAt: 0 } }, codex: null }));
    bridge = make({ usage });
    await ready();
    inTopic('/uso');
    tg.push({ text: '/uso' });
    await until(() => tg.sent().length === 2);
    expect(tg.sent().map((p) => p.message_thread_id).sort()).toEqual([threadOf('w2-app'), undefined]);
    expect(tg.sent()[0].text).toContain('<b>42%</b> usado');
    expect(sendInput).not.toHaveBeenCalled();
  });

  it('lays the usage out by plan and window, in each language', () => {
    const now = 1_000_000;
    const report = {
      claude: {
        planName: 'Max 20x',
        fiveHour: { usedPercentage: 42, resetAt: now + 130 * 60_000 },
        sevenDay: { usedPercentage: 91, resetAt: now + 76 * 3_600_000 },
        old: true,
      },
      codex: null,
    };
    expect(usageText(report, 'pt-BR', now)).toBe(
      [
        '📊 **Uso dos planos**',
        '',
        '**Claude Code** · Max 20x',
        '⚠️ Não consegui atualizar agora: esta é a última leitura.',
        '',
        '🟢 5 horas: **42%** usado',
        '`▰▰▰▰▱▱▱▱▱▱`',
        'Renova em 2 h 10 min',
        '',
        '🔴 Semana: **91%** usado',
        '`▰▰▰▰▰▰▰▰▰▱`',
        'Renova em 3 d 4 h',
        '',
        '**Codex**',
        'Sem dados agora.',
      ].join('\n')
    );
    expect(usageText(report, 'en', now)).toContain('🟢 5 hours: **42%** used');
    const left = usageText(report, 'pt-BR', now, 'remaining');
    expect(left).toContain('🟢 5 horas: **58%** restante\n`▰▰▰▰▰▰▱▱▱▱`');
    expect(left).toContain('🔴 Semana: **9%** restante');
    expect(usageText(report, 'zh-CN', now)).toContain('每周');
  });
});

describe('commands that act on a session', () => {
  let info: any;
  let extra: Partial<TelegramTopicsDeps>;
  const inTopic = (text: string, more = {}) => tg.push({ message_thread_id: threadOf('w2-app'), text, ...more });
  const said = (re: RegExp) => until(() => tg.sent().some((p) => re.test(p.text)));
  const rename = vi.fn(async (_id: string, name: string) => ((open[1].name = `w2-app: ${name}`), true));
  const typed = () => sendInput.mock.calls.map((c) => c[1]);

  beforeEach(async () => {
    info = { phase: 'idle', agent: 'Claude Code', modelByName: true, clearCommand: '/clear', model: 'Opus 5.6', activeAt: Date.now() - 600_000 };
    extra = { info: () => info, lastAnswer: async () => 'Pronto, **corrigi**.', screen: () => '1. gpt\n2. mini', rename };
    bridge = make(extra);
    await ready();
  });

  it('lists the sessions, the status and the help', async () => {
    tg.push({ text: '/sessoes' });
    await said(/Sessões abertas<\/b> · 2[^]*Parada<\/b> \(2\)[^]*w2-app[^]*há 1\d min/);
    info.context = { tokens: 50_000, windowSize: 200_000 };
    inTopic('/status');
    await said(/Modelo: Opus 5\.6\n📚 Contexto: 25% usado \(50k \/ 200k\)/);
    inTopic('/ajuda');
    await said(/\/silenciar\n/);
    expect(typed()).toEqual([]);
  });

  it('shows the last answer of the agent, or says there is none', async () => {
    inTopic('/tela');
    await said(/Última resposta<\/b>\n\nPronto, <b>corrigi<\/b>/);
    extra.lastAnswer = async () => undefined;
    await settle();
    bridge.stop();
    bridge = make(extra);
    await bridge.start();
    inTopic('/tela');
    await said(/Ainda não há resposta/);
  });

  it('interrupts without closing', async () => {
    info.phase = 'working';
    sendInput.mockImplementation(async () => ((info.phase = 'idle'), true));
    inTopic('/parar');
    await said(/Interrompi o agente/);
    expect(typed()).toEqual(['\x1b']);
    expect(closeSession).not.toHaveBeenCalled();
  });

  it('starts over only after a yes, and never while the agent works or waits', async () => {
    inTopic('/limpar');
    await said(/Começar uma conversa nova[^]*1\. Sim[^]*0\. Cancelar/);
    inTopic('0');
    await said(/Cancelado/);
    inTopic('/limpar');
    inTopic('1');
    await said(/Conversa nova iniciada/);
    expect(typed()).toEqual(['/clear\r']);
    info.phase = 'working';
    inTopic('/compactar');
    await said(/está trabalhando[^]*\/parar/);
    awaiting = true;
    inTopic('/limpar');
    await said(/esperando uma resposta sua/);
    expect(typed()).toEqual(['/clear\r']);
  });

  it('forgets its question when words, or a dialog of the agent, come instead', async () => {
    transcribe.mockResolvedValueOnce('mais uma coisa');
    inTopic('/limpar');
    tg.push({ message_thread_id: threadOf('w2-app'), voice: { file_id: 'v' } });
    inTopic('1');
    await until(() => typed().length === 2);
    expect(typed()).toEqual(['mais uma coisa\r', '1\r']);
    sendInput.mockClear();
    inTopic('/limpar');
    inTopic('espera');
    inTopic('1');
    await until(() => typed().length === 2);
    expect(typed()).toEqual(['espera\r', '1\r']);
    inTopic('/limpar');
    await until(() => tg.sent().filter((p) => /Sim, começar/.test(p.text)).length === 2);
    await bridge.notifyDialog(open[1], () => 'Allow?');
    awaiting = true;
    inTopic('1');
    await until(() => typed().length === 3);
    expect(typed()[2]).toBe('1');
  });

  it('compacts, and uses the words Codex knows', async () => {
    Object.assign(info, { modelByName: false, clearCommand: '/new' });
    inTopic('/compactar');
    inTopic('/limpar');
    inTopic('1');
    await until(() => typed().length === 2);
    expect(typed()).toEqual(['/compact\r', '/new\r']);
  });

  it('changes the model by number or by name, and types nothing that is not a name', async () => {
    sendInput.mockImplementation(async (_id, text: string) => ((info = { ...info, model: text.trim() }), true));
    inTopic('/modelo');
    await said(/Modelo em uso: Opus 5\.6[^]*1\. Fable[^]*3\. Sonnet/);
    inTopic('3');
    await said(/✅ Modelo em uso: \/model sonnet\nO Claude Code também/);
    inTopic('/modelo opus[1m]');
    inTopic('/modelo x; rm -rf');
    await said(/Não reconheci/);
    expect(typed()).toEqual(['/model sonnet\r', '/model opus[1m]\r']);
  });

  it("shows Codex's own list and picks from it with the number alone", async () => {
    Object.assign(info, { modelByName: false, clearCommand: '/new' });
    inTopic('/modelo');
    await said(/<pre>1\. gpt\n2\. mini<\/pre>/);
    inTopic('2');
    await until(() => typed().length === 2);
    inTopic('obrigado');
    inTopic('2');
    await until(() => typed().length === 4);
    expect(typed()).toEqual(['/model\r', '2', 'obrigado\r', '2\r']);
  });

  it('renames the session and its topic', async () => {
    inTopic('/renomear');
    await said(/Escreva o nome novo/);
    inTopic('/renomear Nota fiscal');
    await said(/Novo nome: Nota fiscal/);
    expect(threadOf('Nota fiscal')).toBeDefined();
    expect(rename).toHaveBeenCalledExactlyOnceWith('s2', 'Nota fiscal');
  });

  it('pauses the alerts of one session, across restarts, except what Telegram asked', async () => {
    inTopic('/silenciar 2h');
    await said(/pausados por 2 h/);
    expect([bridge.isMuted('s1'), bridge.isMuted('s2')]).toEqual([false, true]);
    bridge.stop();
    let owed = false;
    bridge = make({ ...extra, owed: () => owed });
    await bridge.start();
    expect(bridge.isMuted('s2')).toBe(true);
    const dialogs = () => tg.sent().filter((p) => /Precisa da sua resposta/.test(p.text)).length;
    await bridge.notifyDialog(open[1], () => 'x');
    expect(dialogs()).toBe(0);
    owed = true;
    await bridge.notifyDialog(open[1], () => 'x');
    expect(dialogs()).toBe(1);
    inTopic('/silenciar sempre');
    await said(/Não entendi o tempo/);
    inTopic('/silenciar 0');
    await said(/ligados de novo/);
    expect(bridge.isMuted('s2')).toBe(false);
  });

  it('opens a new session from the topic of another, which keeps its own', async () => {
    const openSession = vi.fn(async (_agent, caseName, title, claim) => {
      const session = { id: 's9', name: `w1-${caseName}: ${title}` };
      claim(session.name);
      open.push(session);
      await bridge.sessionSeen(session, true);
      return { id: 's9' };
    });
    await settle();
    bridge.stop();
    bridge = make({
      ...extra,
      openOptions: async () => ({ agents: [{ id: 'claude', label: 'Claude Code' }], cases: ['site'] }),
      openSession: openSession as never,
    });
    await bridge.start();
    const thread = threadOf('w2-app');
    inTopic('/nova Corrigir login');
    await said(/Qual agente[^]*0\. Cancelar/);
    inTopic('1');
    inTopic('1');
    await said(/Continue no tópico “Corrigir login”/);
    expect(openSession.mock.calls[0].slice(0, 3)).toEqual(['claude', 'site', 'Corrigir login']);
    expect(threadOf('Corrigir login')).not.toBe(thread);
    expect(threadOf('w2-app')).toBe(thread);
    inTopic('/nova');
    await until(() => tg.sent().filter((p) => /Qual agente/.test(p.text)).length === 2);
    inTopic('segue com a tarefa');
    await until(() => typed().length);
    expect(sendInput.mock.calls).toEqual([['s2', 'segue com a tarefa\r']]);
  });

  it('reopens a session closed lately, once', async () => {
    const closed = { id: 's2', name: 'w2-app', mode: 'claude', agent: 'Claude Code', dir: '/x/app', conversation: 'c1', closedAt: Date.now() };
    const reopenSession = vi.fn(async (c, claim) => {
      claim(c.name);
      open.push({ id: 's9', name: c.name });
      await bridge.sessionSeen({ id: 's9', name: c.name }, true);
      return { id: 's9', startedOver: true };
    });
    await settle();
    bridge.stop();
    bridge = make({ ...extra, reopenSession: reopenSession as never });
    await bridge.start();
    tg.push({ text: '/retomar' });
    await said(/Nenhuma sessão fechada/);
    open.pop();
    await bridge.sessionDeleted('s2', closed);
    tg.push({ text: '/retomar' });
    await said(/1\. w2-app · fechada há 1 min/);
    tg.push({ text: '1' });
    await said(/Sessão aberta: w2-app\nClaude Code · app\n⚠️ Não encontrei a conversa anterior/);
    expect(reopenSession.mock.calls[0][0]).toEqual(closed);
    await until(() => threadOf('w2-app'));
    tg.push({ text: '/retomar' });
    await until(() => tg.sent().filter((p) => /Nenhuma sessão fechada/.test(p.text)).length === 2);
  });
});

it('hands a dialog Telegram refused to the summary', async () => {
  const missed = vi.fn();
  bridge = make({
    missed,
    fetchImpl: async (url, init) =>
      String(url).endsWith('/sendMessage')
        ? Response.json({ ok: false, parameters: { retry_after: 900 } }, { status: 429 })
        : tg.fetch(url as URL, init as RequestInit),
  });
  await ready();
  await bridge.notifyDialog(open[1], () => 'x');
  expect(missed.mock.calls).toEqual([['s2', '💬 Precisa da sua resposta · w2-app', 900]]);
});

describe('replies', () => {
  const reply = (message: Record<string, unknown>, ...rest: any[]) =>
    tg.push({ message_thread_id: threadOf('w2-app'), ...message }, ...rest);

  it('types a reply into the session of its topic, once, and marks it', async () => {
    const replyTyped = vi.fn();
    bridge = make({ replyTyped });
    await ready();
    reply({ text: 'linha um\nlinha dois' });
    await until(() => sendInput.mock.calls.length);
    await settle();
    expect(sendInput.mock.calls).toEqual([['s2', 'linha um linha dois\r']]);
    expect(replyTyped.mock.calls).toEqual([['s2']]);
    expect(tg.sent('setMessageReaction')).toHaveLength(1);
  });

  it('does not repeat an update that was handled before a restart', async () => {
    await ready();
    reply({ text: 'uma vez' });
    const replay = [...tg.updates];
    await until(() => sendInput.mock.calls.length);
    bridge.stop();
    await delay(20);
    tg.updates = replay;
    bridge = make();
    await ready();
    await settle();
    expect(sendInput).toHaveBeenCalledOnce();
  });

  it('ignores strangers, other bots and groups', async () => {
    await ready();
    reply({ text: 'a' }, { id: 666 });
    reply({ text: 'b' }, { id: CHAT }, { id: -100, type: 'supergroup' });
    reply({ text: 'c' }, { id: 1, is_bot: true });
    reply({ text: 'valid' });
    await until(() => sendInput.mock.calls.length);
    await settle();
    expect(sendInput.mock.calls).toEqual([['s2', 'valid\r']]);
  });

  it('answers a dialog with the bare digit, and only while one is open', async () => {
    await ready();
    awaiting = true;
    reply({ text: '2' });
    await until(() => sendInput.mock.calls.length === 1);
    awaiting = false;
    reply({ text: '2' });
    await until(() => sendInput.mock.calls.length === 2);
    expect(sendInput.mock.calls).toEqual([
      ['s2', '2'],
      ['s2', '2\r'],
    ]);
  });

  it('transcribes a voice message, shows what it heard and types it before a later text', async () => {
    await ready();
    transcribe.mockImplementation(async () => (await delay(40), 'rode os testes'));
    reply({ voice: { file_id: 'v1', mime_type: 'audio/ogg' } });
    reply({ text: 'depois' });
    await until(() => sendInput.mock.calls.length === 2);
    expect(sendInput.mock.calls.map((c) => c[1])).toEqual(['rode os testes\r', 'depois\r']);
    expect(transcribe.mock.calls[0]).toMatchObject([{ mimeType: 'audio/ogg', fileName: 'audio.ogg' }, 'pt-BR']);
    expect(tg.sent().some((p) => p.text === '🎙️ rode os testes')).toBe(true);
  });

  it('types nothing when the audio could not be transcribed', async () => {
    await ready();
    transcribe.mockResolvedValue(null);
    reply({ voice: { file_id: 'v1' } });
    await until(() => tg.sent().some((p) => /transcrever/.test(p.text)));
    expect(sendInput).not.toHaveBeenCalled();
  });

  it('saves an album in the session folder as one reply', async () => {
    await ready();
    reply({ media_group_id: 'g', caption: 'veja', photo: [{ file_id: 'small' }, { file_id: 'big' }] });
    reply({ media_group_id: 'g', photo: [{ file_id: 'big2' }] });
    await until(() => sendInput.mock.calls.length);
    const typed = sendInput.mock.calls[0][1] as string;
    const paths = /\[attached: (.+)\]\r$/.exec(typed)![1].split(', ');
    expect(typed.startsWith('veja [attached: ')).toBe(true);
    expect(paths).toHaveLength(2);
    for (const p of paths) expect([...(await readFile(p))]).toEqual([1, 2, 3]);
    expect(await readFile(join(dir, '.codeman-telegram', '.gitignore'), 'utf8')).toBe('*\n');
    expect(tg.sent('getFile').map((p) => p.file_id)).toEqual(['big', 'big2']);
  });

  it('says why an old, unlinked or dead-session reply was not typed', async () => {
    await ready();
    reply({ text: 'velha', date: Date.now() / 1000 - 3600 });
    tg.topics.set(9999, 'criado pela pessoa');
    tg.push({ text: 'solta', message_thread_id: 9999 });
    await until(() => tg.sent().filter((p) => /fora do ar|não está ligada/.test(p.text)).length === 2);
    exited = true;
    reply({ text: 'morta' });
    await until(() => tg.sent().some((p) => /já encerrou/.test(p.text)));
    expect(sendInput).not.toHaveBeenCalled();
  });

  it('reports another program reading the same bot, and recovers', async () => {
    await ready();
    tg.conflict = true;
    await until(() => bridge.state === 'error');
    expect(bridge.error).toMatch(/Another program/);
    expect(bridge.error).not.toContain(TOKEN);
    tg.conflict = false;
    await until(() => bridge.state === 'connected');
  });
});

describe('a new topic opens a session', () => {
  const agents = [
    { id: 'claude', label: 'Claude Code' },
    { id: 'codex', label: 'Codex' },
  ];
  const THREAD = 9999;
  let openSession: ReturnType<typeof vi.fn>;
  const say = (message: Record<string, unknown>) => tg.push({ message_thread_id: THREAD, ...message });
  const told = () => tg.sent().filter((p) => p.message_thread_id === THREAD).map((p) => p.text as string);
  const heard = (re: RegExp, n = 1) => until(() => told().filter((t) => re.test(t)).length >= n);

  beforeEach(async () => {
    // Like the server: the creation event reaches the bridge before openSession answers.
    openSession = vi.fn(async (_agent, caseName, title, claim) => {
      const session = { id: 's9', name: `w1-${caseName}${title ? `: ${title}` : ''}` };
      claim(session.name);
      open.push(session);
      await bridge.sessionSeen(session, true);
      return { id: 's9' };
    });
    bridge = make({
      openOptions: async () => ({ agents, cases: ['site', 'app'] }),
      openSession: openSession as never,
      sessionReady: async () => 'Opus 5.6',
    });
    await ready();
    tg.topics.set(THREAD, 'Corrigir login');
  });

  it('asks for the agent and the case, then opens there and types the first message', async () => {
    say({ forum_topic_created: { name: 'Corrigir login' } });
    await heard(/Qual agente[^]*1\. Claude Code\n2\. Codex/);
    say({ text: 'o login falha', date: Date.now() / 1000 - 3600 });
    await heard(/Guardei sua mensagem/);
    say({ text: '1' });
    await heard(/Claude Code ✓\nEm qual caso[^]*1\. site\n2\. app\n0\. Voltar/);
    say({ text: '2' });
    await heard(/Sessão aberta: w1-app: Corrigir login\nClaude Code · Opus 5\.6 · Caso: app/);
    await until(() => sendInput.mock.calls.length);
    expect(openSession.mock.calls[0].slice(0, 3)).toEqual(['claude', 'app', 'Corrigir login']);
    expect(sendInput.mock.calls).toEqual([['s9', 'o login falha\r']]);
    say({ text: 'e agora?' });
    await until(() => sendInput.mock.calls.length === 2);
    expect(tg.sent('createForumTopic')).toHaveLength(2); // the person's own topic is the session's
  });

  it('opens from the main chat too, in a topic of its own', async () => {
    const general = () => tg.sent().filter((p) => !p.message_thread_id).map((p) => p.text as string);
    for (const text of ['o login falha', '1', '2']) tg.push({ text });
    await until(() => sendInput.mock.calls.length);
    expect(sendInput.mock.calls).toEqual([['s9', 'o login falha\r']]);
    const thread = threadOf('w1-app')!;
    expect(tg.sent().some((p) => p.message_thread_id === thread && /Sessão aberta/.test(p.text))).toBe(true);
    expect(general().at(-1)).toMatch(/Continue no tópico “w1-app”/);
    tg.push({ text: 'mais uma', message_thread_id: thread });
    await until(() => sendInput.mock.calls.length === 2);
  });

  it('goes back, takes a name for a number, and repeats the question for anything else', async () => {
    say({ text: 'primeira' });
    await heard(/Qual agente/);
    say({ text: '7' });
    await heard(/Opção inválida[^]*Qual agente/);
    say({ text: 'codex' });
    await heard(/Em qual caso/);
    say({ text: '9' });
    await heard(/Opção inválida[^]*Em qual caso/);
    say({ text: '0' });
    await heard(/Qual agente/, 3);
    expect(openSession).not.toHaveBeenCalled();
  });

  it('does not take a number left from before a restart as the request', async () => {
    say({ text: '1' });
    await heard(/Qual agente/);
    expect(told().some((t) => /Guardei|inválida/.test(t))).toBe(false);
  });

  it('keeps the topic and asks again when the session could not start', async () => {
    openSession.mockImplementationOnce(async (_a, caseName, _t, claim) => {
      claim(`w1-${caseName}`);
      await bridge.sessionSeen({ id: 's9', name: `w1-${caseName}` }, true);
      await bridge.sessionDeleted('s9');
      return { error: 'no tmux' };
    });
    say({ text: 'oi' });
    say({ text: '1' });
    say({ text: '1' });
    await heard(/Não consegui abrir a sessão: no tmux[^]*Em qual caso/);
    await settle();
    expect(tg.topics.has(THREAD)).toBe(true);
    say({ text: '1' });
    await heard(/Sessão aberta/);
  });

  it('leaves an open dialog alone', async () => {
    awaiting = true;
    say({ text: 'oi' });
    say({ text: '1' });
    say({ text: '1' });
    await heard(/esperando uma resposta/);
    expect(sendInput).not.toHaveBeenCalled();
  });
});

describe('posts', () => {
  it('sends a permission dialog at once with the screen, once per dialog', async () => {
    await ready();
    await bridge.notifyDialog(open[1], () => 'Run <rm>?\n❯ 1. Yes');
    await bridge.notifyDialog(open[1], () => 'Run <rm>?\n❯ 1. Yes');
    const posts = tg.sent().filter((p) => p.message_thread_id === threadOf('w2-app'));
    expect(posts).toHaveLength(1);
    expect(posts[0].text).toContain('<pre>Run &lt;rm&gt;?\n❯ 1. Yes</pre>');
  });

  it('splits a long answer, and falls back to plain text when the HTML is refused', async () => {
    await ready();
    tg.rejectHtml = true;
    await bridge.post(open[1], '✅ Concluído', 'palavra **forte**\n'.repeat(500));
    const plain = tg.sent().filter((p) => !p.parse_mode);
    expect(plain.length).toBeGreaterThan(1);
    expect(plain.every((p) => p.text.length <= 4096)).toBe(true);
    expect(plain[0].text.startsWith('✅ Concluído\n\npalavra **forte**')).toBe(true);
  });

  it('converts Markdown to the HTML Telegram takes', () => {
    expect(toTelegramHtml('## Título\n**a `b` c** e `x<y` & 2*3')).toBe(
      '<b>Título</b>\n<b>a b c</b> e <code>x&lt;y</code> &amp; 2*3'
    );
    expect(toTelegramHtml('antes\n```ts\nif (a < b) {}\n```\ndepois')).toBe(
      'antes\n<pre>if (a &lt; b) {}</pre>\ndepois'
    );
    expect(topicName('w1-app: Ajuste', 'id')).toBe('Ajuste');
    expect(topicName('', '12345678-9')).toBe('12345678');
  });
});

describe('settings', () => {
  it('checks topic mode before switching on, refuses groups, and stays off by default', async () => {
    const alerts = new TelegramAlerts(dir, tg.fetch, async () => 'Mac');
    const base = { token: TOKEN, chatId: String(CHAT), enabled: true };
    expect(await alerts.update(base)).toBeUndefined();
    expect(alerts.topicsConfig().active).toBe(false);
    tg.topicMode = false;
    expect(await alerts.update({ topics: true })).toMatch(/BotFather/);
    tg.topicMode = true;
    expect(await alerts.update({ topics: true, chatId: '-1001' })).toMatch(/groups/);
    expect(await alerts.update({ topics: true })).toBeUndefined();
    expect(alerts.topicsConfig().active).toBe(true);
    expect(await alerts.status()).toMatchObject({ topics: true, topicsState: 'off' });
  });
});
