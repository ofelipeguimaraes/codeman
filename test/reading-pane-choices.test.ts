/**
 * The conversation view's answer buttons (src/web/public/reading-pane-choices.js):
 * the dialog read off the terminal screen, and the prose it must never mistake for one.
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
const readDialog = (lines: string[], composer = false) => proto._readingPaneDialog.call({}, lines, composer);

describe('reading the dialog off the screen', () => {
  it('reads an AskUserQuestion dialog: the question and its options with descriptions between', () => {
    const screen = [
      '⏺ Let me ask first.',
      '',
      '────────────────────────────────────────',
      ' ☐ Color',
      '',
      'Which colour should the button be?',
      '',
      '❯ 1. Red',
      '     Warm and loud',
      '  2. Blue',
      '     Calm',
      '  3. Type something.',
      '────────────────────────────────────────',
      '  4. Chat about this',
      '',
      'Enter to select · ↑/↓ to navigate · Esc to cancel',
    ];
    expect(readDialog(screen)).toEqual({
      question: 'Which colour should the button be?',
      options: [
        { n: 1, label: 'Red' },
        { n: 2, label: 'Blue' },
        { n: 3, label: 'Type something.' },
        { n: 4, label: 'Chat about this' },
      ],
    });
  });

  it('reads a permission dialog inside its box', () => {
    const screen = [
      '╭──────────────────────────────────────────╮',
      '│ Bash command                             │',
      '│   rm -rf build                           │',
      '│ Do you want to proceed?                  │',
      '│ ❯ 1. Yes                                 │',
      '│   2. No, and tell Claude what to do (esc) │',
      '╰──────────────────────────────────────────╯',
      '  Esc to cancel',
    ];
    const dialog = readDialog(screen) as { question: string; options: unknown[] };
    expect(dialog.question).toContain('Do you want to proceed?');
    expect(dialog.options).toEqual([
      { n: 1, label: 'Yes' },
      { n: 2, label: 'No, and tell Claude what to do (esc)' },
    ]);
  });

  it('never takes a numbered list in the agent prose for a dialog', () => {
    const prose = ['Here is the plan:', '1. Read the file', '2. Fix the bug', '3. Run the tests', ''];
    expect(readDialog(prose)).toBeNull();
    // With the composer on screen there is no dialog, whatever the text says.
    expect(readDialog([...prose, 'Esc to cancel'], true)).toBeNull();
  });
});
