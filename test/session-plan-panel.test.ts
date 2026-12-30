import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { Terminal } from '@xterm/headless';
import { describe, expect, it } from 'vitest';

const context = vm.createContext({ CodemanApp: class {} });
const source = readFileSync(new URL('../src/web/public/session-plan-panel.js', import.meta.url), 'utf8');
const findPlanPanel = vm.runInContext(`${source}\nfindPlanPanel`, context) as (terminal: Terminal) => unknown;
const readPlanRows = vm.runInContext('readPlanRows', context) as (buffer: unknown, bounds: unknown) => unknown;

const footer = '→ to comment · esc to close';

async function renderFrame(terminal: Terminal, panelFooter: string) {
  // A dialog and the transcript use the same terminal. Only the right-hand
  // surface carries the plan's continuous background (with diff colors inside).
  const rows = ['  Release plan', '', '  - Previous wording', '  + Revised wording', '    • Keep indentation', `  ${panelFooter}`, ''];
  const frame = rows.map((text, row) => {
    const content = [
      `\x1b[1m${rows[0]}\x1b[22m`,
      rows[1],
      `\x1b[9;41m${rows[2]}\x1b[29;48;2;36;36;36m`,
      `\x1b[42m  + \x1b[1mRevised\x1b[22m wording\x1b[48;2;36;36;36m`,
    ][row] ?? text;
    const pad = row === 0 ? ' '.repeat(44 - text.length) : '';
    return `\x1b[${row + 3};83H\x1b[48;2;36;36;36m│${content}${pad}\x1b[0m`;
  }).join('');
  await new Promise<void>((resolve) => terminal.write(`\x1b[2J${frame}`, resolve));
}

describe('live plan panel bounds', () => {
  it.each([footer, '→ to comment'])('finds the live plan with the footer "%s"', async (hint) => {
    const terminal = new Terminal({ cols: 128, rows: 12, allowProposedApi: true });
    await renderFrame(terminal, hint);
    expect(findPlanPanel(terminal)).toEqual({ base: 0, start: 82, end: 127, top: 2, bottom: 9, border: true, footer: 7 });
    terminal.dispose();
  });

  it('preserves bold and indentation along with semantic edits in the conversation plan', async () => {
    const terminal = new Terminal({ cols: 128, rows: 12, allowProposedApi: true });
    await renderFrame(terminal, footer);
    expect(readPlanRows(terminal.buffer.active, findPlanPanel(terminal))).toEqual([
      [{ kind: '', bold: true, text: 'Release plan' }],
      [],
      [{ kind: 'removed', bold: false, text: '- Previous wording' }],
      [
        { kind: 'added', bold: false, text: '+ ' },
        { kind: 'added', bold: true, text: 'Revised' },
        { kind: 'added', bold: false, text: ' wording' },
      ],
      [{ kind: '', bold: false, text: '  • Keep indentation' }],
    ]);
    terminal.dispose();
  });

  it('ignores other CLI dialogs and a plan footer quoted on the main screen', async () => {
    const terminal = new Terminal({ cols: 128, rows: 12, allowProposedApi: true });
    await renderFrame(terminal, '↑/↓ to scroll · esc to close');
    await new Promise<void>((resolve) => terminal.write(`\x1b[8;1H${footer}`, resolve));
    expect(findPlanPanel(terminal)).toBeNull();
    terminal.dispose();
  });
});
