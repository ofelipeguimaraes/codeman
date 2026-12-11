/**
 * @fileoverview The conversation view's autocomplete (reading-pane-complete.js): the word
 * that opens a CLI popup, and the popup read off the screen, on rows measured from Claude
 * Code 2.1.345 and Codex on 2026-12-11.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';

const PUBLIC = resolve(import.meta.dirname, '../src/web/public');
const read = (name: string) => readFileSync(resolve(PUBLIC, name), 'utf8');

type Items = { items: { label: string; description: string; kind: string }[]; selected: number };
function load() {
  const proto: Record<string, any> = {};
  const context = vm.createContext({
    CodemanApp: { prototype: proto },
    document: { documentElement: { dataset: { skin: 'claude-like-dark' } }, getElementById: () => null },
    window: {},
    localStorage: { getItem: () => null },
  });
  vm.runInContext(read('reading-pane.js'), context, { filename: 'reading-pane.js' });
  vm.runInContext(read('reading-pane-complete.js'), context, { filename: 'reading-pane-complete.js' });
  return proto as {
    _rpCompleteToken: (v: string, c: number) => { text: string; start: number; sigil: string } | null;
    _rpCompleteItems: (before: string[], after: string[], sigil: string) => Items;
  };
}
const rule = '─'.repeat(100);
const footer = ['  Opus 5.5  in:0 out:0', '  ⏵⏵ bypass permissions on (shift+tab to cycle)'];

describe('conversation view autocomplete', () => {
  const app = load();

  it('finds the word that opens a popup', () => {
    expect(app._rpCompleteToken('/co', 3)).toMatchObject({ text: '/co', start: 0, sigil: '/' });
    expect(app._rpCompleteToken('fix @src/al', 11)).toMatchObject({ text: '@src/al', start: 4, sigil: '@' });
    expect(app._rpCompleteToken('@', 1)).toMatchObject({ text: '@', sigil: '@' });
    expect(app._rpCompleteToken('say /co', 7)).toBeNull();
    expect(app._rpCompleteToken('/co now', 7)).toBeNull();
    expect(app._rpCompleteToken('mail me@x.com', 13)).toBeNull();
    expect(app._rpCompleteToken('fix @REA', 3)).toBeNull();
  });

  it("reads Claude's slash popup with its cursor row and wrapped descriptions", () => {
    const before = ['Earlier answer text', '', rule, '❯ ', rule, ...footer];
    const after = [
      'Earlier answer text',
      '  ❯ /copy                             Copy the last response to clipboard',
      '    /commit                           Realiza git commit e push com as convenções do projeto. Agrupa as mudanças',
      '                                      pendentes em commits lógicos separados',
      '    /config                           Open settings',
      rule,
      '❯ /co',
      rule,
      ...footer,
    ];
    const read = app._rpCompleteItems(before, after, '/');
    expect(read.items.map((i) => i.label)).toEqual(['/copy', '/commit', '/config']);
    expect(read.items[1].description).toContain('pendentes em commits');
    expect(read.selected).toBe(0);
  });

  it("reads Claude's @ popup of files and agents", () => {
    const before = ['', rule, '❯ ', rule, ...footer];
    const after = [
      '',
      '    + README.md',
      '    + src/',
      '    * claude (agent)              Catch-all for any task',
      rule,
      '❯ fix @',
      rule,
      ...footer,
    ];
    const read = app._rpCompleteItems(before, after, '@');
    expect(read.items.map((i) => [i.label, i.kind])).toEqual([
      ['README.md', 'file'],
      ['src/', 'file'],
      ['claude (agent)', 'agent'],
    ]);
  });

  it("reads Codex's popup and skips its key hints", () => {
    const cfooter = ['  GPT-6.2-Sol high · /tmp/x'];
    const before = ['  /review - review any changes and find issues', rule, '› Ask Codex to do anything', rule, ...cfooter];
    const after = [
      '  /review - review any changes and find issues',
      '  Sites                                 Build and deploy websites               Plugin',
      '› Pages                                 Create and edit pages                   Plugin',
      '↓',
      '  enter/tab insert · esc close · ↑/↓ select · ←/→ filter',
      rule,
      '› check @',
      rule,
      ...cfooter,
    ];
    const read = app._rpCompleteItems(before, after, '@');
    expect(read.items.map((i) => i.label)).toEqual(['Sites', 'Pages']);
    expect(read.selected).toBe(1);
  });

  it('reads nothing when the CLI drew no popup', () => {
    const screen = ['  /review - review any changes and find issues', rule, '› /zz', rule, '  footer'];
    const before = ['  /review - review any changes and find issues', rule, '› ', rule, '  footer'];
    expect(app._rpCompleteItems(before, screen, '/').items).toEqual([]);
  });
});
