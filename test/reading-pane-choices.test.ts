/**
 * The conversation view's answer buttons (src/web/public/reading-pane-choices.js):
 * the dialog read off the terminal screen (Claude's and Codex's, measured shapes),
 * and the prose it must never mistake for one.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';

const source = readFileSync(join(__dirname, '../src/web/public/reading-pane-choices.js'), 'utf8');
const ctx: Record<string, unknown> = {
  CodemanApp: function CodemanApp() {},
  READING_PANE_RULE: /[─━═]{12,}/,
};
(ctx.CodemanApp as { prototype: object }).prototype = {};
vm.runInNewContext(source, ctx);
const proto = (ctx.CodemanApp as { prototype: Record<string, (...a: unknown[]) => unknown> }).prototype;
type Dialog = {
  question: string;
  cursor: number;
  codexPending?: boolean;
  nativeModelPicker?: boolean;
  options: Array<{ n: number; label: string; freeText: boolean }>;
};
const readDialog = (lines: string[], composer = false) => proto._readingPaneDialog.call({}, lines, composer) as Dialog;
const rule = '─'.repeat(60);

describe('reading the dialog off the screen', () => {
  it('reads the native Antigravity model picker while the composer is still drawn', () => {
    const menu = [
      'Switch Model',
      '',
      '  Search:',
      '          ────────────────────',
      '',
      '  Gemini 4 Neon',
      '> Gemini 4 Carbon   (current)',
      '  Gemini 4 Hydrogen',
      '  Orchestrator',
      '',
      '  Effort  ◂     ●━━━━━━━━◉────────○     ▸',
      '               low    medium    high',
      '',
      'Keyboard: ↑/↓ Navigate  ←/→ Effort',
      '  enter Select  esc Go Back',
      '',
      '                   Gemini 4 Carbon · medium',
    ];
    const dialog = readDialog([rule, '>', rule, ...menu], true);
    expect(dialog.nativeModelPicker).toBe(true);
    expect(dialog.cursor).toBe(2);
    expect(dialog.options.map((o) => o.label)).toEqual([
      'Gemini 4 Neon',
      'Gemini 4 Carbon   (current)',
      'Gemini 4 Hydrogen',
      'Orchestrator',
    ]);
    expect(readDialog([rule, '>', rule, '', ...menu], true)).toEqual(dialog);
    expect(readDialog([...menu, rule, '>', rule, '? for shortcuts'], true)).toBeNull();
  });

  it('reads Claude AskUserQuestion: question, options, cursor and the free-text row', () => {
    const screen = [
      '⏺ Let me ask first.',
      rule,
      ' ☐ Color',
      '',
      'Which colour should the button be?',
      '',
      '  1. Red',
      '     Warm and loud',
      '❯ 2. Blue',
      '     Calm',
      '  3. Type something.',
      rule,
      '  4. Chat about this',
      '',
      'Enter to select · ↑/↓ to navigate · Esc to cancel',
    ];
    const dialog = readDialog(screen);
    expect(dialog.question).toBe('Which colour should the button be?');
    expect(dialog.cursor).toBe(2);
    expect(dialog.options.map((o) => [o.n, o.label, o.freeText])).toEqual([
      [1, 'Red', false],
      [2, 'Blue', false],
      [3, 'Type something.', true],
      [4, 'Chat about this', false],
    ]);
  });

  it('keeps the free-text row a free-text row once something was typed in it (measured "4. 64")', () => {
    const screen = ['Which?', '  1. Apple', '  2. Pear', '❯ 3. 64', rule, '  4. Chat about this', 'Esc to cancel'];
    const dialog = readDialog(screen);
    expect(dialog.options[2]).toEqual({ n: 3, label: '64', freeText: true });
    expect(dialog.cursor).toBe(3);
  });

  it('reads a question whose descriptions a phone wrapped over many lines', () => {
    const screen = [
      ' ☐ Prioridade',
      '',
      'Qual destes recursos do Codeman você',
      'quer que eu melhore',
      'primeiro?',
      '',
      '❯ 1. Visão de conversa',
      '     Continuar o trabalho do último',
      'commit: responder às',
      '     perguntas do agente direto na',
      'visão de conversa.',
      '  2. Cards de subagente',
      '     Deixar os cards mais',
      'bonitos.',
      '  3. Type something.',
      rule,
      '  4. Chat about this',
      '',
      'Enter to select · ↑/↓ to',
      'navigate · Esc to cancel',
    ];
    const dialog = readDialog(screen);
    expect(dialog.question).toBe('Qual destes recursos do Codeman você quer que eu melhore primeiro?');
    expect(dialog.options.map((o) => o.label)).toEqual([
      'Visão de conversa',
      'Cards de subagente',
      'Type something.',
      'Chat about this',
    ]);
  });

  it('reads Claude permission dialog inside its box', () => {
    const screen = [
      '╭──────────────────────────────────────────╮',
      '│ Bash command                             │',
      '│ Do you want to proceed?                  │',
      '│ ❯ 1. Yes                                 │',
      '│   2. No, and tell Claude what to do (esc) │',
      '╰──────────────────────────────────────────╯',
      '  Esc to cancel',
    ];
    const dialog = readDialog(screen);
    expect(dialog.question).toContain('Do you want to proceed?');
    expect(dialog.options.map((o) => o.label)).toEqual(['Yes', 'No, and tell Claude what to do (esc)']);
  });

  it('reads Codex pending question (the note before Shift+Left) and its open panel', () => {
    const pending = [
      '› Ask me which fruit I like.',
      '? Which fruit do you like?',
      '',
      '  • Apple',
      '',
      '  • Pear',
      '',
      '  • Plum',
      '• Working (11s • esc to interrupt)',
      '• Queued follow-up inputs',
      '  ? 1 question',
      '    ⇧← to answer',
      '› Ask Codex to do anything',
      '  ← for agents · ? for shortcuts',
    ];
    const waiting = readDialog(pending);
    expect(waiting.codexPending).toBe(true);
    expect(waiting.question).toBe('Which fruit do you like?');
    expect(waiting.options.map((o) => o.label)).toEqual(['Apple', 'Pear', 'Plum']);
    const panel = [
      '• Queued follow-up inputs',
      '  Which fruit do you like?',
      '  › 1. Apple',
      '    2. Pear',
      '    3. Plum',
      '    4. Other',
      '  enter submit   ⌃] skip   ⇧→ main prompt',
    ];
    const open = readDialog(panel);
    expect(open.codexPending).toBeUndefined();
    expect(open.cursor).toBe(1);
    expect(open.options.map((o) => [o.label, o.freeText])).toEqual([
      ['Apple', false],
      ['Pear', false],
      ['Plum', false],
      ['Other', true],
    ]);
  });

  it("reads Claude's /model picker without the turn's rows or its ▔ rule (measured 2.1.334)", () => {
    const screen = [
      '✻ Sautéed for 2m 20s · done 4:59 PM',
      '▔'.repeat(200),
      '  Select model',
      '  Your pick is the default for new sessions. For other models, use --model.',
      '    1.  Default (recommended)  Opus 5.5 · Best for everyday, complex tasks',
      '  ❯ 2.  Opus 5.5 ✔               For complex work and everyday tasks',
      '    3.  Sonnet 5.5             Most efficient for simpler tasks',
      '    ▸   More models',
      '  s to use this session only · Enter to save · Esc to cancel',
    ];
    const dialog = readDialog(screen);
    expect(dialog.question).toBe(
      'Select model Your pick is the default for new sessions. For other models, use --model.'
    );
    expect(dialog.cursor).toBe(2);
    expect(dialog.options.map((o) => o.n)).toEqual([1, 2, 3]);
  });

  it('never takes a numbered list in the agent prose for a dialog', () => {
    const prose = ['Here is the plan:', '1. Read the file', '2. Fix the bug', '3. Run the tests', ''];
    expect(readDialog(prose)).toBeNull();
    // With the composer on screen there is no dialog, whatever the text says.
    expect(readDialog([...prose, 'Esc to cancel'], true)).toBeNull();
  });
});
