/**
 * @fileoverview The reading pane (src/web/public/reading-pane.js): the active
 * session's conversation drawn beside the
 * terminal, under the product-inspired skins only.
 *
 * Pins the wiring a static read can prove: the pane and its header button are in
 * the page, the button starts hidden and stays off phones, the script loads after
 * app.js, the SSE map and the session hooks reach it, the skins it answers to are
 * exactly the product-inspired ones, and model text goes through the
 * sanitizing markdown path while prompts go in as textContent.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';

const PUBLIC = resolve(import.meta.dirname, '../src/web/public');
const read = (name: string) => readFileSync(resolve(PUBLIC, name), 'utf8');
const html = read('index.html');
const source = read('reading-pane.js');
const app = read('app.js');

function loadMixin(skin: string, modelChip?: { hidden: boolean; querySelector: () => { textContent: string } }) {
  const proto: Record<string, unknown> = {};
  const context = vm.createContext({
    CodemanApp: { prototype: proto },
    document: { documentElement: { dataset: { skin } }, getElementById: () => modelChip },
    window: { CodemanSessionHarness: { describeSessionHarness: (session: any) => session?.displayModel } },
    localStorage: { getItem: () => null },
  });
  vm.runInContext(source, context, { filename: 'reading-pane.js' });
  return proto as {
    _readingPaneSkin: () => string;
    _readingPaneEligible: (this: unknown) => boolean;
    _hookReadingPaneTerminal: (this: unknown) => void;
    _readTerminalChrome: (lines: string[]) => {
      working: string;
      footer: string[];
      tasks?: string[];
      screen: string[];
      screenRows?: number[];
      composer?: boolean;
    };
    _splitReadingPanePrompt: (raw: string) => { text: string; uploads: string[] };
    _readCodexQuestionReplies: (raw: string) => { question: string; answer: string }[] | null;
    _readingPaneBackgroundWork: (footer: string[], runningAgents?: number) => string;
    _renderReadingPaneModel: (session: unknown, footer: string[]) => void;
  };
}

describe('reading pane', () => {
  it('keeps the reported Antigravity model when the footer wraps mid-field', () => {
    const name = { textContent: '' };
    const chip = { hidden: true, querySelector: () => name };
    const app = loadMixin('chatgpt-like-light', chip);
    const session = { mode: 'antigravity', displayModel: { model: 'Gemini 4 Carbon', source: 'screen' } };
    app._renderReadingPaneModel(session, ['? for shortcuts   aut', 'o · Gemini 4 Carbon · medium']);
    expect(name.textContent).toBe('Gemini 4 Carbon');
    expect(chip.hidden).toBe(false);
    app._renderReadingPaneModel({ mode: 'antigravity' }, ['? for shortcuts   auto · Claude Opus 5.5 · high']);
    expect(name.textContent).toBe('Claude Opus 5.5');
  });
  it('names the work that goes on after a turn, from the status lines and the running subagents', () => {
    const m = loadMixin('claude-like-light');
    expect(m._readingPaneBackgroundWork(['bypass permissions on · 2 shells, 1 monitor · ↓ to manage'])).toBe(
      '2 shells, 1 monitor'
    );
    expect(m._readingPaneBackgroundWork(['general-purpose · waiting on 1 shell · since 2:07 PM'])).toBe('1 shell');
    expect(m._readingPaneBackgroundWork(['1 background task'])).toBe('1 background task');
    expect(m._readingPaneBackgroundWork(['2 background terminals'])).toBe('2 shells');
    expect(m._readingPaneBackgroundWork(['Opus 5.5 · ctx:7%'], 2)).toBe('2 agents');
    expect(m._readingPaneBackgroundWork(['Opus 5.5 · in:66,540 out:71 · ctx:7%'])).toBe('');
    expect(m._readingPaneBackgroundWork(['0 shells'])).toBe('');
  });

  it('answers to the product-inspired skins', () => {
    expect(loadMixin('chatgpt-like-light')._readingPaneSkin()).toBe('chatgpt');
    expect(loadMixin('chatgpt-like-dark')._readingPaneSkin()).toBe('chatgpt');
    expect(loadMixin('claude-like-light')._readingPaneSkin()).toBe('claude');
    expect(loadMixin('claude-like-dark')._readingPaneSkin()).toBe('claude');
    expect(loadMixin('gemini-like-light')._readingPaneSkin()).toBe('gemini');
    expect(loadMixin('gemini-like-dark')._readingPaneSkin()).toBe('gemini');
    for (const skin of ['daylight-blue', 'og', 'paper-gray', 'rose-pine-dawn', '', 'toString']) {
      expect(loadMixin(skin)._readingPaneSkin()).toBe('');
    }
  });

  it('never shows for a shell session', () => {
    const mixin = loadMixin('claude-like-dark');
    const self = (mode: string) => ({
      ...mixin,
      activeSessionId: 's',
      sessions: new Map([['s', { mode }]]),
    });
    expect(mixin._readingPaneEligible.call(self('claude'))).toBe(true);
    expect(mixin._readingPaneEligible.call(self('shell'))).toBe(false);
    expect(mixin._readingPaneEligible.call({ ...self('claude'), _tilesOwnTerminal: () => true })).toBe(false);
  });

  it('reads the working line and the status lines off the terminal screen', () => {
    const rule = '─'.repeat(60);
    const { _readTerminalChrome: read } = loadMixin('claude-like-dark');
    const screen = [
      '⏺ Reading files',
      '',
      '✻ Cogitating… (12s · ↑ 1.2k tokens · esc to interrupt)',
      '',
      rule,
      '❯ ',
      rule,
      '  ⏵⏵ bypass permissions on (shift+tab to cycle)        4% until auto-compact',
      '  Opus 5.5 · in 12k · out 3k',
      '  ● main',
      '  ◯ general-purpose · Esperando 30 segundos via perl · 32s · ↓ 126.9k tokens',
      '',
    ];
    expect(read(screen).screen).toEqual(screen.slice(0, 3));
    expect(read(screen).screenRows).toEqual([0, 1, 2]);
    expect({ ...read(screen), screen: undefined, screenRows: undefined }).toEqual({
      screen: undefined,
      screenRows: undefined,
      working: '✻ Cogitating… (12s · ↑ 1.2k tokens · esc to interrupt)',
      composer: true,
      footer: [
        '⏵⏵ bypass permissions on (shift+tab to cycle)        4% until auto-compact',
        'Opus 5.5 · in 12k · out 3k',
      ],
      // The CLI's task list stays off the conversation's footer.
      tasks: ['● main', '◯ general-purpose · Esperando 30 segundos via perl · 32s · ↓ 126.9k tokens'],
    });
    // Idle: no working line, the footer is still read.
    expect(read(['done.', '', rule, '❯ ', rule, '  ? for shortcuts']).working).toBe('');
    // No composer band (a dialog): no footer, and the caller keeps the last good one.
    const dialog = read(['Do you want to proceed?', '❯ 1. Yes', '  2. No', '']);
    expect(dialog.footer).toEqual([]);
    expect(dialog.composer).toBe(false);
    // A half-repainted phone screen: rules with no prompt between them, tool rows and a
    // torn working line below. None of it may reach the status line.
    const torn = read([
      rule,
      'SP=/private/tmp/x; CODEMAN_INSTANCE=favtest nohup npx tsx… (3s · 2 lines)',
      rule,
      '✶ Vibing…l+b c25s · ↓ 3.9k tokens) in background)',
      '· 29s · 29s · 2 lines)',
    ]);
    expect(torn.footer).toEqual([]);
    expect(torn.composer).toBe(false);
    expect(read([])).toEqual({ working: '', footer: [], screen: [], screenRows: [], composer: false });
  });

  it('reads activity above a Codex prompt without requiring Claude composer rules', () => {
    const { _readTerminalChrome: read } = loadMixin('chatgpt-like-light');
    const status = '• Working (24s • esc to interrupt)';
    const result = read(['• Reading src/app.ts', '', status, '', '› ', '  gpt-6 high · ~/project']);
    expect(result.working).toBe(status);
    expect(result.composer).toBe(false);
    expect(result.footer).toEqual([]);
  });

  it.each(['Tracking sessions (32s • esc t…', 'Checking post-restart session fields (11m 0…'])('reads a clipped Codex status: %s', (title) => {
    const { _readTerminalChrome: read } = loadMixin('chatgpt-like-light');
    const rule = '─'.repeat(44);
    const result = read([title, '  └ Tip: Use ^x p to open presets.', '', rule, '› Ask Codex to do anything', rule, '  GPT-6.1-Sol high · ~/project']);
    expect(result.working).toBe(title);
    expect(result.composer).toBe(true);
  });

  it('retains the activity history beyond the old eighteen-line cutoff', () => {
    const { _readTerminalChrome: read } = loadMixin('gemini-like-light');
    const activity = Array.from({ length: 60 }, (_, i) => `Command progress ${i + 1}`);
    const result = read([...activity, '⠋ Working… (10s)', '', '› ']);
    expect(result.screen).toContain('Command progress 1');
    expect(result.screen).toContain('Command progress 60');
    expect(result.working).toBe('⠋ Working… (10s)');
  });

  it('lies over the live terminal, hidden until a skin asks for it, loaded after app.js', () => {
    expect(html).toMatch(/<aside class="reading-pane conversation-surface" id="readingPane"[^>]*hidden>/);
    const wrap = html.indexOf('<div class="terminal-wrap">');
    expect(html.indexOf('id="terminalContainer"')).toBeGreaterThan(wrap);
    expect(html.indexOf('id="readingPane"')).toBeGreaterThan(html.indexOf('id="terminalContainer"'));
    expect(html.indexOf('id="readingPane"')).toBeLessThan(html.indexOf('<!-- Tile grid'));
    expect(html).toContain('class="btn-icon-header btn-reading-pane btn-reading-pane--hidden"');
    expect(html.indexOf('src="reading-pane.js"')).toBeGreaterThan(html.indexOf('src="app.js"'));
    expect(read('mobile.css')).toContain('.btn-icon-header.btn-reading-pane,');
  });

  it('is fed by the transcript events, turn ends and session switches', () => {
    expect(app).toContain("[SSE_EVENTS.TRANSCRIPT_TOOL_START, '_onReadingPaneTranscriptEvent']");
    expect(app).toContain("[SSE_EVENTS.TRANSCRIPT_COMPLETE, '_onReadingPaneTranscriptEvent']");
    expect(app).toContain("[SSE_EVENTS.TRANSCRIPT_TOOL_END, '_onTranscriptToolEnd']");
    expect(app).toContain('this.onReadingPaneSessionEvent?.(data.id)');
    expect(app).toContain('this.onReadingPaneActiveSession?.(sessionId)');
    expect(read('settings-ui.js')).toContain('this.onReadingPaneSessionEvent?.(data.sessionId)');
  });

  it('renders model text only through the sanitizing markdown path', () => {
    expect(source).not.toMatch(/\.innerHTML\s*=/);
    expect(source).toContain('_buildResponseViewerMessage(');
    expect(source).toContain('bubble.textContent = text');
  });

  it('reads complete Codex question replies already saved in a transcript', () => {
    const { _readCodexQuestionReplies: readReplies } = loadMixin('chatgpt-like-light');
    const replies = [
      { question: 'Onde devo avisar?', answer: 'Por aqui, por favor.', questionItemId: '["request_user_input_async","call_123",0]' },
      { question: 'Qual texto?', answer: 'Primeira linha\n<b>Segunda linha</b>' },
    ];
    const wrap = (text: string) => `<send_user_message_question_reply>\n${text}\n</send_user_message_question_reply>`;
    expect(readReplies(wrap(JSON.stringify(replies)))).toEqual(replies);
    expect(readReplies(wrap('[{"answer":"Incomplete"}]'))).toBeNull();
    expect(readReplies(wrap('not JSON'))).toBeNull();
    expect(readReplies('A regular prompt\n' + wrap(JSON.stringify(replies)))).toBeNull();
  });

  it('sends a prompt as one mux paste plus Enter', () => {
    expect(source).toContain('JSON.stringify({ input: `${text}\\r`, useMux: true })');
  });
});

describe('reading pane: prompts', () => {
  it('drops paste wrapper tags and lifts upload paths out of a prompt', () => {
    const { _splitReadingPanePrompt: split } = loadMixin('chatgpt-like-light');
    expect(split('<pasted_content id="0ba4">\nOlá mundo\n</pasted_content id="0ba4">')).toEqual({
      text: 'Olá mundo',
      uploads: [],
    });
    const path = '/home/u/proj/.codeman-uploads/paste-1796-ab12cd-shot.png';
    expect(split(`${path} what is in this picture?`)).toEqual({ text: 'what is in this picture?', uploads: [path] });
    // Text typed right after the path with no space stays text.
    expect(split(`${path}No canto superior`)).toEqual({ text: 'No canto superior', uploads: [path] });
    const two = '/h/p/.codeman-uploads/paste-1-ab.png /h/p/.codeman-uploads/paste-2-cd-report.pdf';
    expect(split(`${two} compare`)).toEqual({ text: 'compare', uploads: two.split(' ') });
    // A path that is not an upload stays text.
    expect(split('look at /home/u/proj/src/app.ts').uploads).toEqual([]);
  });
});

describe('reading pane: wiring', () => {
  it('updates the conversation from terminal writes without a viewport render', () => {
    const pane = loadMixin('chatgpt-like-light');
    let update: (() => void) | undefined;
    let refreshes = 0;
    const app = {
      terminal: { onWriteParsed: (callback: () => void) => (update = callback) },
      _scheduleReadingPaneChrome: () => refreshes++,
    };
    pane._hookReadingPaneTerminal.call(app);
    update?.();
    expect(refreshes).toBe(1);
  });

  it('a dialog opens the live card through the hook state machine', () => {
    expect(app).toContain('this.onReadingPaneHooks?.(sessionId)');
  });

  it('attaches through image-input.js and takes dictation', () => {
    expect(source).toContain('_uploadAndInsertImages(files, { insert: false, sessionId })');
    expect(source).toContain("getElementById('attachFileInput')?.getAttribute('accept')");
    expect(read('voice-input.js')).toContain('app.insertReadingPaneText?.(target, trimmed)');
  });

  it('keeps a per-session draft and follows the live card like a terminal', () => {
    const src = read('reading-pane.js');
    expect(src).toContain("READING_PANE_DRAFT_KEY = 'codeman:readingPaneDraft:'");
    expect(src).toMatch(/_restoreReadingPaneDraft\(this\.activeSessionId\)/);
    expect(src).toMatch(/_readingPaneStickToBottom = true/);
    expect(src).toMatch(/_buildReadingPaneLiveRows/);
    // Coloured runs are built with textContent, never markup.
    expect(src).not.toMatch(/innerHTML\s*\+?=\s*[^;]*getChars/);
  });
});
