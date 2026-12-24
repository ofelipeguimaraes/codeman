/**
 * @fileoverview App Settings → Telegram in Chinese and Portuguese: the rows, the messages the page writes and
 * the errors the server answers with. The server's English strings are read from its source, so a new one
 * without a translation fails here.
 *
 * Port: N/A.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';
import { afterAll, expect, it } from 'vitest';

const ROOT = resolve(import.meta.dirname, '..');
const read = (path: string) => readFileSync(resolve(ROOT, path), 'utf8');
const dom = new JSDOM(read('src/web/public/index.html'), { runScripts: 'outside-only', url: 'http://localhost/' });
for (const file of ['i18n-pt-br.js', 'i18n.js']) {
  vm.runInContext(read(`src/web/public/${file}`), dom.getInternalVMContext(), { filename: file });
}
const api = (dom.window as any).CodemanI18n;
const group = dom.window.document.getElementById('telegramAlertsGroup')!;
const rows = [...group.querySelectorAll('.set-row-label, .set-row-desc')].map((e) => e.textContent!.trim());

const source = ['src/telegram-alerts.ts', 'src/telegram-topics.ts', 'src/web/routes/telegram-routes.ts'].map((path) =>
  // What the bot itself writes has its own tables, in the alert language.
  read(path).replace(/^const (?:ALERT_)?TEXT: [\s\S]*?^};$/m, '')
);
const server = source.flatMap((text) =>
  [...text.matchAll(/(['"`])((?:Telegram|Topic|Could not|Invalid|The Telegram|The message was|Enter|Fill|Save|Another|Only)[^\n]*?\.)\1/g)].map((m) =>
    m[2].replace(/\$\{[^}]+\}/g, '429')
  )
);
const page = ['Saved.', 'Sending…', 'Bot token saved.', 'Bot token removed.', 'Could not send the test.', 'Test sent. Check Telegram.'];

afterAll(() => dom.window.close());

it('finds the messages of the server', () => {
  expect(server.length).toBeGreaterThanOrEqual(19);
  expect(source.join('\n')).not.toMatch(/error: .*[ãõçáéíóú]/);
});

it.each(['pt-BR', 'zh-CN'])('has every text in %s', (language) => {
  api.configure({ language });
  const translate = api.t ?? (dom.window as any).codemanT;
  for (const text of [...rows, ...page, ...server]) expect(translate(text), text).not.toBe(text);
});
