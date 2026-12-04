/**
 * The two home screens (phone overview, desktop rail) in Brazilian Portuguese.
 *
 * Their state pills, age stamps and approval buttons carry `data-i18n-skip`, because a
 * bare "idle" or "done" means something else on other surfaces, so the page translator
 * never reached them and a Portuguese page still read "working", "idle", "STARTED 3h
 * ago". They now ask `CodemanI18n.homeText()` where they write, which answers in
 * Brazilian Portuguese only: English and Chinese keep the English words.
 * Port: N/A (JSDOM only).
 */

import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';

const read = (name: string) => readFileSync(new URL(`../src/web/public/${name}`, import.meta.url), 'utf8');

type Api = { start(): void; configure(o: object): void; homeText(t: string): string };

function load() {
  const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', {
    runScripts: 'outside-only',
    url: 'http://localhost/',
  });
  const context = dom.getInternalVMContext();
  vm.runInContext(read('i18n-pt-br.js'), context, { filename: 'i18n-pt-br.js' });
  vm.runInContext(read('i18n.js'), context, { filename: 'i18n.js' });
  vm.runInContext('window.CodemanApp = class CodemanApp {};', context);
  vm.runInContext(read('mobile-overview.js'), context, { filename: 'mobile-overview.js' });
  const window = dom.window as unknown as { CodemanI18n: Api; CodemanApp: new () => Record<string, unknown> };
  window.CodemanI18n.start();
  return { window, api: window.CodemanI18n, app: new window.CodemanApp() };
}

describe('home screens in Brazilian Portuguese', () => {
  it('translates the state pills, stamps and relative times', () => {
    const { api } = load();
    api.configure({ language: 'pt-BR' });
    expect(api.homeText('working')).toBe('trabalhando');
    expect(api.homeText('idle')).toBe('ocioso');
    expect(api.homeText('needs you')).toBe('precisa de você');
    expect(api.homeText('started')).toBe('iniciada');
    expect(api.homeText('resume')).toBe('retomar');
    expect(api.homeText('32m ago')).toBe('há 32 min');
    expect(api.homeText('3h ago')).toBe('há 3 h');
    expect(api.homeText('Approve')).toBe('Aprovar');
  });

  it('keeps the English words in English and Chinese', () => {
    const { api } = load();
    for (const language of ['en', 'zh-CN']) {
      api.configure({ language });
      expect(api.homeText('working')).toBe('working');
      expect(api.homeText('32m ago')).toBe('32m ago');
    }
  });

  it('writes the translated pill and stamp into a phone overview row', () => {
    const { api, app } = load();
    api.configure({ language: 'pt-BR' });
    (app as { formatRelativeTime: () => string }).formatRelativeTime = () => '32m ago';
    const row = (app as { _buildMobileOverviewRow: (r: object) => HTMLElement })._buildMobileOverviewRow({
      id: 's1',
      name: 'w1-codeman',
      state: 'working',
      pill: 'working',
      mode: 'claude',
      dir: '~/Projetos/codeman',
      createdAt: Date.now() - 32 * 60_000,
      since: { key: 'working', at: Date.now() - 60_000 },
    });
    expect(row.querySelector('.mobile-overview-pill')?.textContent).toBe('trabalhando');
    const keys = [...row.querySelectorAll('.mobile-overview-meta-key')].map((n) => n.textContent);
    expect(keys).toEqual(['iniciada', 'trabalhando']);
    expect(row.querySelector('[data-mo-fmt="ago"]')?.textContent).toBe('há 32 min');
  });
});

describe('phone overview row title', () => {
  const build = (name: string) => {
    const { app } = load();
    (app as { formatRelativeTime: () => string }).formatRelativeTime = () => '1m ago';
    return (app as { _buildMobileOverviewRow: (r: object) => HTMLElement })._buildMobileOverviewRow({
      id: 's1',
      name,
      state: 'idle',
      pill: 'idle',
      mode: 'codex',
      dir: '~/Projetos/x',
      caseName: 'x',
      createdAt: Date.now(),
    });
  };

  it('shows the description alone when the session has one', () => {
    const row = build('w1-devolucao-cury: Devolução Cury');
    expect(row.querySelector('.mobile-overview-row-title')?.textContent).toBe('Devolução Cury');
    expect(row.querySelector('.session-name')?.getAttribute('title')).toBe('w1-devolucao-cury: Devolução Cury');
  });

  it('shows the session name, without the case, when there is no description', () => {
    const row = build('w1-codeman');
    expect(row.querySelector('.mobile-overview-row-title')?.textContent).toBe('w1-codeman');
  });
});

describe('desktop home rail', () => {
  it('uses the same description rule as the phone overview', () => {
    const source = readFileSync(new URL('../src/web/public/home-sessions.js', import.meta.url), 'utf8');
    expect(source).toContain('name.textContent = mobileOverviewRowTitle(row.name);');
  });

  it('titles the open tabs list as a heading in Portuguese', () => {
    expect(read('i18n-pt-br.js')).toContain("'Open tabs': 'Abas abertas',");
  });
});
