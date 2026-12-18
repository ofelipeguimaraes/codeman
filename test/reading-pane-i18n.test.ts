/**
 * The conversation view (Claude-like / ChatGPT-like skins) in Brazilian Portuguese:
 * the reply box's placeholder, the copy written inside the surfaces the page
 * translator skips (activity row, answer buttons, subagent cards) and the CLI's own
 * model picker, translated for display while the answer path keeps the CLI's English.
 * Port: N/A (JSDOM only).
 */

import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';

const read = (name: string) => readFileSync(new URL(`../src/web/public/${name}`, import.meta.url), 'utf8');
const ptSource = read('i18n-pt-br.js');
const i18nSource = read('i18n.js');
const paneSources = ['reading-pane.js', 'reading-pane-choices.js', 'reading-pane-agents.js'].map((name) => ({
  name,
  source: read(name),
}));

type App = Record<string, (...args: unknown[]) => unknown> & Record<string, unknown>;

function makeDom(body = '') {
  const dom = new JSDOM(`<!doctype html><html><head></head><body>${body}</body></html>`, {
    runScripts: 'outside-only',
    url: 'http://localhost/',
  });
  const context = dom.getInternalVMContext();
  vm.runInContext(ptSource, context, { filename: 'i18n-pt-br.js' });
  vm.runInContext(i18nSource, context, { filename: 'i18n.js' });
  vm.runInContext('window.CodemanApp = class CodemanApp {};', context);
  for (const { name, source } of paneSources) vm.runInContext(source, context, { filename: name });
  const { window } = dom;
  const app = new (window as unknown as { CodemanApp: new () => App }).CodemanApp();
  const api = (
    window as unknown as { CodemanI18n: { start(): void; configure(o: object): void; cliText(t: string): string } }
  ).CodemanI18n;
  api.start();
  return { dom, window, app, api };
}

const flush = (window: Window) => new Promise((resolve) => window.setTimeout(resolve, 0));

describe('conversation view in Brazilian Portuguese', () => {
  it.each(['chatgpt-like-light', 'claude-like-dark', 'gemini-like-light'])('translates activity in %s and changes back to English', (skin) => {
    const { dom, window, app, api } = makeDom();
    window.document.documentElement.dataset.skin = skin;
    try {
      const line = '• Working (24s • esc to interrupt)';
      api.configure({ language: 'pt-BR' });
      expect(app._rpWorkingT(line)).toBe('• Trabalhando… (24s • Esc para interromper)');
      expect(app._rpWorkingT('Tracking sessions (32s • esc t…')).toBe('Trabalhando… (32s • Esc para interromper)');
      expect(app._rpWorkingT('Checking post-restart session fields (11m 0…')).toBe('Trabalhando… (11m 0…)');
      expect(app._rpWorkingT('✻ Cogitating… (12s · ↑ 1.2k tokens · esc to interrupt)')).toBe('✻ Pensando… (12s · ↑ 1.2k tokens · Esc para interromper)');
      expect(app._rpWorkingT('')).toBe('Trabalhando…');
      api.configure({ language: 'en' });
      expect(app._rpWorkingT(line)).toBe(line);
      expect(app._rpWorkingT('')).toBe('Working…');
      api.configure({ language: 'zh-CN' });
      expect(app._rpWorkingT(line)).toContain('工作中…');
    } finally { dom.window.close(); }
  });

  it("translates the reply box's placeholder but never what is typed in it", async () => {
    const { dom, window, api } = makeDom(
      '<div class="reading-pane-composer-box"><textarea id="readingPaneInput" placeholder="Ask anything" aria-label="Message the agent"></textarea></div>'
    );
    const input = window.document.getElementById('readingPaneInput') as HTMLTextAreaElement;
    input.value = 'Reply…';
    api.configure({ language: 'pt-BR' });
    expect(input.placeholder).toBe('Pergunte o que quiser');
    expect(input.getAttribute('aria-label')).toBe('Mensagem para o agente');
    // The Claude skin sets its own placeholder later (reading-pane.js applyReadingPane).
    input.placeholder = 'Reply…';
    await flush(window);
    expect(input.placeholder).toBe('Responder…');
    expect(input.value).toBe('Reply…');
    api.configure({ language: 'en' });
    expect(input.placeholder).toBe('Reply…');
    dom.window.close();
  });

  it('copies every response fragment from the selected turn with its original Markdown', async () => {
    const { dom, window, app, api } = makeDom('<div id="readingPaneBody"></div>');
    api.configure({ language: 'pt-BR' });
    let copied: unknown;
    app._copyText = async (text) => {
      copied = text;
      return true;
    };
    for (const method of ['_setCopyControlState', 'showToast', '_bindResponseViewerInteractions']) {
      app[method] = () => undefined;
    }
    app._readingPaneLiveElement = () => window.document.createElement('div');
    app._buildResponseViewerMessage = (text) => {
      const row = window.document.createElement('div');
      row.textContent = String(text);
      return row;
    };

    app._renderReadingPane('session', [
      { role: 'assistant', kind: 'response', text: 'First **paragraph**', turn: 1 },
      ...Array.from({ length: 120 }, () => ({ role: 'assistant', kind: 'tool', text: 'Tool details', turn: 1 })),
      { role: 'assistant', kind: 'response', text: 'Last paragraph', turn: 1 },
      { role: 'user', text: 'Follow-up', turn: 2 },
      { role: 'assistant', text: 'Separate answer' },
    ]);

    const buttons = window.document.querySelectorAll<HTMLButtonElement>('[aria-label="Copiar resposta"]');
    expect(buttons).toHaveLength(2);
    buttons[0].click();
    await flush(window);
    expect(copied).toBe('First **paragraph**\n\nLast paragraph');
    buttons[1].click();
    await flush(window);
    expect(copied).toBe('Separate answer');
    dom.window.close();
  });

  it('sets a finished turn\'s final answer apart from the commentary before it', () => {
    const { dom, window, app, api } = makeDom('<div id="readingPaneBody"></div>');
    api.configure({ language: 'pt-BR' });
    for (const method of ['_setCopyControlState', 'showToast', '_bindResponseViewerInteractions']) {
      app[method] = () => undefined;
    }
    app._readingPaneLiveElement = () => window.document.createElement('div');
    app._buildResponseViewerMessage = (text) => {
      const row = window.document.createElement('div');
      row.className = 'msg';
      row.textContent = String(text);
      return row;
    };
    const messages = [
      { role: 'user', text: 'Investigate', turn: 1 },
      { role: 'assistant', kind: 'response', text: 'Reading the code', turn: 1 },
      { role: 'assistant', kind: 'tool', text: 'Tool details', turn: 1 },
      { role: 'assistant', kind: 'response', text: 'Checking production', turn: 1 },
      { role: 'assistant', kind: 'response', text: 'Found the cause', turn: 1 },
      { role: 'user', text: 'Thanks', turn: 2 },
      { role: 'assistant', kind: 'response', text: 'You are welcome', turn: 2 },
    ];
    const body = window.document.getElementById('readingPaneBody')!;
    const dividers = () => [...body.querySelectorAll('.rp-final-divider')];
    app._renderReadingPane('session', messages);
    // Only the turn with commentary gets one, right before its last fragment.
    expect(dividers()).toHaveLength(1);
    expect(dividers()[0].textContent).toBe('Última resposta');
    expect(dividers()[0].getAttribute('role')).toBe('separator');
    expect((dividers()[0].nextElementSibling as HTMLElement).textContent).toBe('Found the cause');

    // While the newest turn runs, its latest fragment is not final yet.
    const running = messages.slice(0, 5);
    app.sessions = new Map([['session', { status: 'busy' }]]);
    app._renderReadingPane('session', running);
    expect(dividers()).toHaveLength(0);
    app.sessions = new Map([['session', { status: 'idle' }]]);
    app._renderReadingPane('session', running);
    expect(dividers()).toHaveLength(1);
    dom.window.close();
  });

  it('draws a sent prompt at once and keeps one copy when the transcript takes it', () => {
    const { dom, window, app } = makeDom('<div id="readingPaneBody"></div>');
    for (const method of ['_setCopyControlState', 'showToast', '_bindResponseViewerInteractions']) {
      app[method] = () => undefined;
    }
    app._readingPaneLiveElement = () => window.document.createElement('div');
    app._buildResponseViewerMessage = (text) => {
      const row = window.document.createElement('div');
      row.textContent = String(text);
      return row;
    };
    app.activeSessionId = 's1';
    const body = window.document.getElementById('readingPaneBody')!;
    const prompts = () =>
      [...body.querySelectorAll('.reading-pane-user:not(.reading-pane-user--queued) .reading-pane-bubble')].map(
        (el) => el.textContent
      );
    const before = [
      { role: 'user', text: 'First', turn: 1 },
      { role: 'assistant', kind: 'response', text: 'Done', turn: 1 },
    ];
    app._renderReadingPane('s1', before);
    const sent = app._addReadingPaneOutgoing('s1', 'Second');
    // Drawn before any read, like the terminal's echo on Enter.
    expect(prompts()).toEqual(['First', 'Second']);
    app._renderReadingPane('s1', before);
    expect(prompts()).toEqual(['First', 'Second']);
    // The transcript takes it: one copy, never two.
    const after = [...before, { role: 'user', text: 'Second', turn: 2 }];
    app._renderReadingPane('s1', after);
    expect(prompts()).toEqual(['First', 'Second']);
    app._renderReadingPane('s1', after);
    expect(prompts()).toEqual(['First', 'Second']);
    expect(sent).toBeTruthy();

    // Claude Code queues it: the queued bubble replaces the drawn one.
    app._addReadingPaneOutgoing('s1', 'Third');
    expect(prompts()).toEqual(['First', 'Second', 'Third']);
    app._renderReadingPane('s1', after, ['Third']);
    expect(prompts()).toEqual(['First', 'Second']);
    expect(body.querySelectorAll('.reading-pane-user--queued')).toHaveLength(1);

    // A send that failed takes its bubble away.
    const failed = app._addReadingPaneOutgoing('s1', 'Fourth');
    expect(prompts()).toEqual(['First', 'Second', 'Fourth']);
    app._dropReadingPaneOutgoing('s1', failed);
    expect(prompts()).toEqual(['First', 'Second']);
    dom.window.close();
  });

  it("words the CLIs' model pickers for display, and only in Portuguese", () => {
    const { dom, api } = makeDom();
    const claude = [
      'Select model Your pick is the default for new sessions. For other models, use --model.',
      'Default (recommended) ✔',
      'Use the default model (currently Opus 5.5)',
      'Best for everyday, complex tasks',
      'Fastest for quick answers',
    ];
    const codex = ['Medium (default)', 'Extra high', 'Balances speed and reasoning depth for everyday tasks'];
    api.configure({ language: 'en' });
    for (const text of [...claude, ...codex]) expect(api.cliText(text)).toBe(text);
    api.configure({ language: 'pt-BR' });
    expect(claude.map((text) => api.cliText(text))).toEqual([
      'Selecionar modelo Sua escolha vira o padrão das novas sessões. Para outros modelos, use --model.',
      'Padrão (recomendado) ✔',
      'Usar o modelo padrão (atualmente Opus 5.5)',
      'Ideal para tarefas do dia a dia e complexas',
      'O mais rápido, para respostas rápidas',
    ]);
    expect(codex.map((text) => api.cliText(text))).toEqual([
      'Médio (padrão)',
      'Extra-alto',
      'Equilibra velocidade e profundidade de raciocínio no dia a dia',
    ]);
    // A word is translated only as a whole label: a model name is left alone.
    expect(api.cliText('Opus Max')).toBe('Opus Max');
    expect(api.cliText('Sonnet 5.5')).toBe('Sonnet 5.5');
    dom.window.close();
  });

  it('shows the model picker translated while the answer keeps the CLI question', () => {
    const { dom, window, app, api } = makeDom();
    api.configure({ language: 'pt-BR' });
    app.activeSessionId = 's1';
    const live = window.document.createElement('div');
    const row = window.document.createElement('button');
    row.className = 'rp-activity';
    live.appendChild(row);
    const question = 'Select model Your pick is the default for new sessions. For other models, use --model.';
    const dialog = {
      question,
      cursor: 1,
      options: [
        { n: 1, label: 'Default (recommended) ✔  Opus 5.5 · Best for everyday, complex tasks', freeText: false },
        { n: 2, label: 'Haiku  Haiku 5.5 · Fastest for quick answers', freeText: false },
        { n: 3, label: 'Type something.', freeText: true },
      ],
    };
    expect(app._renderReadingPaneChoices(live, false, dialog)).toBe(true);
    const box = live.querySelector('.rp-choices') as HTMLElement;
    expect(box.getAttribute('aria-label')).toBe('Responder ao agente');
    expect(box.querySelector('.rp-choices-question')?.textContent).toBe(
      'Selecionar modelo Sua escolha vira o padrão das novas sessões. Para outros modelos, use --model.'
    );
    expect(box.dataset.question).toBe(question);
    const labels = [...box.querySelectorAll('.rp-choice')].map((b) => [
      b.querySelector('.rp-choice-label')?.textContent,
      b.querySelector('.rp-choice-detail')?.textContent ?? null,
    ]);
    expect(labels).toEqual([
      ['Padrão (recomendado) ✔', 'Opus 5.5 · Ideal para tarefas do dia a dia e complexas'],
      ['Haiku', 'Haiku 5.5 · O mais rápido, para respostas rápidas'],
      ['Escrever minha própria resposta…', null],
    ]);
    dom.window.close();
  });

  it('words the activity row, queued prompts and subagent steps in the page language', () => {
    const { dom, app, api } = makeDom();
    api.configure({ language: 'pt-BR' });
    expect(app._rpT('Thinking…')).toBe('Pensando…');
    expect(app._rpT('Waiting for your answer')).toBe('Aguardando sua resposta');
    expect(app._rpBackgroundT(app._readingPaneBackgroundWork(['2 shells · 1 monitor'], 1))).toBe(
      '2 shells, 1 monitor, 1 agente'
    );
    expect(app._rpStepT('Reading app.ts…')).toBe('Lendo app.ts…');
    expect(app._rpStepT('Ran a command')).toBe('Executou um comando');
    expect(app._rpStepT('Getting started')).toBe('Começando');
    const queued = app._buildReadingPaneUserMessage('do it', { queued: true }) as HTMLElement;
    expect(queued.querySelector('.rp-queued-tag')?.textContent).toBe('Na fila · será enviada quando o agente terminar');
    // The words stay English inside: they are compared and kept per device.
    expect((app._readingPaneStepWords('Read', { file_path: '/w/app.ts' }) as { now: string }).now).toBe(
      'Reading app.ts'
    );
    api.configure({ language: 'en' });
    expect(app._rpStepT('Reading app.ts…')).toBe('Reading app.ts…');
    expect(app._rpBackgroundT('2 shells, 1 agent')).toBe('2 shells, 1 agent');
    dom.window.close();
  });
});
