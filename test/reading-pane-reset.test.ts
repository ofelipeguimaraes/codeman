/**
 * @fileoverview `/clear` in the conversation view (reading-pane.js): once the server reports
 * `conversationResetAt`, the messages from before it are hidden at once, even while the reader
 * still serves the old transcript (the CLI writes its new one only with the next prompt).
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { isConversationResetCommand } from '../src/session-auto-name.js';

const source = readFileSync(resolve(import.meta.dirname, '../src/web/public/reading-pane.js'), 'utf8');

type Msg = { role: string; text: string; timestamp?: string };

function load(resetAt: number) {
  const proto: Record<string, any> = {};
  const store = new Map<string, string>();
  const context = vm.createContext({
    CodemanApp: { prototype: proto },
    document: { documentElement: { dataset: { skin: 'claude-like-dark' } }, getElementById: () => null },
    window: {},
    localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v) },
  });
  vm.runInContext(source, context, { filename: 'reading-pane.js' });
  const app = Object.create(proto);
  app.sessions = new Map([['s1', { id: 's1', conversationResetAt: resetAt }]]);
  return app as { _readingPaneAfterReset: (id: string, m: Msg[]) => Msg[]; _readingPaneRawLast?: unknown };
}

describe('conversation view after /clear', () => {
  it('drops stamped messages from before the reset', () => {
    const at = Date.parse('2026-12-11T12:00:00Z');
    const app = load(at);
    const old: Msg[] = [
      { role: 'user', text: 'hi', timestamp: '2026-12-11T11:00:00Z' },
      { role: 'assistant', text: 'hello', timestamp: '2026-12-11T11:00:05Z' },
    ];
    expect(app._readingPaneAfterReset('s1', old)).toEqual([]);
    const next = [...old, { role: 'user', text: 'new', timestamp: '2026-12-11T12:01:00Z' }];
    expect(app._readingPaneAfterReset('s1', next).map((m) => m.text)).toEqual(['new']);
  });

  it('drops the baseline of a transcript without stamps', () => {
    const app = load(1000);
    const old: Msg[] = [
      { role: 'user', text: 'a' },
      { role: 'assistant', text: 'b' },
    ];
    expect(app._readingPaneAfterReset('s1', old)).toEqual([]);
    expect(app._readingPaneAfterReset('s1', [...old, { role: 'user', text: 'c' }]).map((m) => m.text)).toEqual(['c']);
    // A new conversation file that does not start with the old one is shown whole.
    expect(app._readingPaneAfterReset('s1', [{ role: 'user', text: 'x' }]).map((m) => m.text)).toEqual(['x']);
  });

  it('leaves a session without a reset alone', () => {
    const app = load(0);
    const msgs: Msg[] = [{ role: 'user', text: 'a' }];
    expect(app._readingPaneAfterReset('s1', msgs)).toBe(msgs);
  });

  it('translates the divider into Portuguese and Chinese', () => {
    const pub = (name: string) => readFileSync(resolve(import.meta.dirname, '../src/web/public', name), 'utf8');
    expect(pub('i18n-pt-br.js')).toContain("'Session restarted': 'Sessão reiniciada'");
    expect(pub('i18n.js')).toContain("'Session restarted': '会话已重新开始'");
  });

  it('recognises the reset commands only', () => {
    for (const cmd of ['/clear', ' /clear\r', '/new', '/reset', '/CLEAR']) expect(isConversationResetCommand(cmd)).toBe(true);
    for (const cmd of ['/clear now', 'clear', '/compact', '/newer', 'please /clear']) {
      expect(isConversationResetCommand(cmd)).toBe(false);
    }
  });
});
