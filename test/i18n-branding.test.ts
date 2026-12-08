/**
 * Regression coverage for the browser i18n layer and custom display-name setting.
 * Port: N/A (JSDOM + direct schema/server render calls only).
 */

import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';
import { SettingsUpdateSchema } from '../src/web/schemas.js';
import { WebServer } from '../src/web/server.js';

const i18nSource = readFileSync(new URL('../src/web/public/i18n.js', import.meta.url), 'utf8');
const ptSource = readFileSync(new URL('../src/web/public/i18n-pt-br.js', import.meta.url), 'utf8');
const indexSource = readFileSync(new URL('../src/web/public/index.html', import.meta.url), 'utf8');
const settingsSource = readFileSync(new URL('../src/web/public/settings-ui.js', import.meta.url), 'utf8');

function makeDom(body = '<span class="logo">Codeman</span><button title="App Settings">App Settings</button>') {
  const dom = new JSDOM(
    `<!doctype html><html><head><title>codeman:test-host</title></head><body>${body}</body></html>`,
    {
      runScripts: 'outside-only',
      url: 'http://localhost/',
    }
  );
  vm.runInContext(ptSource, dom.getInternalVMContext(), { filename: 'i18n-pt-br.js' });
  vm.runInContext(i18nSource, dom.getInternalVMContext(), { filename: 'i18n.js' });
  return dom;
}

describe('custom display name and browser localization', () => {
  const previousDataDir = process.env.CODEMAN_DATA_DIR;

  afterEach(() => {
    if (previousDataDir === undefined) delete process.env.CODEMAN_DATA_DIR;
    else process.env.CODEMAN_DATA_DIR = previousDataDir;
  });

  it('accepts bounded Chinese display names and rejects invalid values', () => {
    expect(SettingsUpdateSchema.safeParse({ displayName: '小码助手' }).success).toBe(true);
    expect(SettingsUpdateSchema.safeParse({ displayName: '  小码助手  ' }).data).toMatchObject({
      displayName: '小码助手',
    });
    expect(SettingsUpdateSchema.safeParse({ displayName: '' }).success).toBe(false);
    expect(SettingsUpdateSchema.safeParse({ displayName: '名'.repeat(41) }).success).toBe(false);
    expect(SettingsUpdateSchema.safeParse({ displayName: 'unsafe\nname' }).success).toBe(false);
  });

  it('localizes the session startup text for one or several sessions', () => {
    const dom = makeDom();
    const context = dom.getInternalVMContext();
    const sessionUi = readFileSync(new URL('../src/web/public/session-ui.js', import.meta.url), 'utf8');
    vm.runInContext(`class CodemanApp {}\n${sessionUi}`, context);
    const app = vm.runInContext('new CodemanApp()', context);
    const api = dom.window.CodemanI18n;
    api.configure({ language: 'pt-BR' });
    expect(app._sessionStartingMessage(1, 'Codex', 'Test app')).toBe('Iniciando uma sessão do Codex em Test app…');
    expect(app._sessionStartingMessage(2, 'Shell', 'Test app', { name: 'branch' })).toBe('Iniciando 2 sessões do Shell em worktree branch de Test app…');
    api.configure({ language: 'zh-CN' });
    expect(app._sessionStartingMessage(1, 'Codex', 'Test app')).toBe('正在 Test app 中启动一个 Codex 会话…');
    expect(api.t('Starting {count} sessions in parallel…', { count: 2 })).toBe('正在并行启动 2 个会话…');
    dom.window.close();
  });

  it('translates static and dynamic UI, restores English, and leaves terminal/user content untouched', async () => {
    const dom = makeDom(`
      <span class="logo">Codeman</span>
      <button id="settings" title="App Settings">App Settings</button>
      <div id="user" class="session-tab-name">Home</div>
      <div class="xterm">Run</div>
      <div class="history-item" title="Run">
        <span class="history-item-title">Run</span>
        <span class="history-item-subtitle">Home</span>
        <span class="history-detail-prompt">Settings saved</span>
        <span class="history-detail-path">Home</span>
      </div>
      <div id="dynamic"></div>
    `);
    const { window } = dom;
    const api = window.CodemanI18n;
    api.start();
    api.configure({ language: 'zh-CN', displayName: '小码助手' });

    expect(window.document.querySelector('.logo')?.textContent).toBe('小码助手');
    expect(window.document.getElementById('settings')?.textContent).toBe('应用设置');
    expect(window.document.getElementById('settings')?.getAttribute('title')).toBe('应用设置');
    expect(window.document.getElementById('user')?.textContent).toBe('Home');
    expect(window.document.querySelector('.xterm')?.textContent).toBe('Run');
    expect(window.document.querySelector('.history-item-title')?.textContent).toBe('Run');
    expect(window.document.querySelector('.history-detail-prompt')?.textContent).toBe('Settings saved');
    expect(window.document.querySelector('.history-item')?.getAttribute('title')).toBe('Run');
    expect(window.document.title).toBe('小码助手:test-host');

    const dynamicButton = window.document.createElement('button');
    dynamicButton.textContent = 'Settings saved';
    dynamicButton.title = 'Open Codeman across all displays';
    window.document.getElementById('dynamic')?.appendChild(dynamicButton);
    await new Promise((resolve) => window.setTimeout(resolve, 0));
    expect(dynamicButton.textContent).toBe('设置已保存');
    expect(dynamicButton.title).toBe('在所有显示器上打开 小码助手');

    api.configure({ language: 'en', displayName: 'Workbench' });
    expect(window.document.getElementById('settings')?.textContent).toBe('App Settings');
    expect(window.document.querySelector('.logo')?.textContent).toBe('Workbench');
    expect(dynamicButton.textContent).toBe('Settings saved');
    expect(window.document.title).toBe('Workbench:test-host');
    dom.window.close();
  });

  it('localizes empty conversations in both skins and preserves the transcript', async () => {
    const pane = JSDOM.fragment(indexSource).querySelector('#readingPane')!;
    const dom = makeDom(pane.outerHTML);
    const { window } = dom;
    const context = dom.getInternalVMContext();
    vm.runInContext('window.CodemanApp = class CodemanApp {};', context);
    const readingPaneSource = readFileSync(new URL('../src/web/public/reading-pane.js', import.meta.url), 'utf8');
    vm.runInContext(readingPaneSource, context, { filename: 'reading-pane.js' });
    const app = new window.CodemanApp();
    app._bindResponseViewerInteractions = () => {};

    const greeting = () => window.document.querySelector('.reading-pane-empty')?.textContent;
    const flush = () => new Promise((resolve) => window.setTimeout(resolve, 0));
    const api = window.CodemanI18n;
    api.start();
    api.configure({ language: 'pt-BR' });
    window.document.documentElement.dataset.skin = 'claude-like-light';
    app._renderReadingPane('session', []);
    await flush();
    expect(greeting()).toBe('Como posso ajudá-lo hoje?');
    api.configure({ language: 'zh-CN' });
    expect(greeting()).toBe('今天我能帮你做什么？');
    api.configure({ language: 'en' });
    expect(greeting()).toBe('How can I help you today?');

    window.document.documentElement.dataset.skin = 'chatgpt-like-dark';
    app._renderReadingPane('session', []);
    expect(greeting()).toBe('What can I help with?');
    api.configure({ language: 'pt-BR' });
    expect(greeting()).toBe('Em que posso ajudar?');
    api.configure({ language: 'zh-CN' });
    expect(greeting()).toBe('有什么我可以帮你的吗？');

    app._renderReadingPane('session', [{ role: 'user', text: 'What can I help with?' }]);
    await flush();
    expect(greeting()).toBeUndefined();
    expect(window.document.querySelector('.reading-pane-bubble')?.textContent).toBe('What can I help with?');
    dom.window.close();
  });

  it('does not walk what a terminal renders: one check per mutation inside a skipped surface', async () => {
    const dom = makeDom('<div class="xterm"><div class="xterm-rows" id="rows"></div></div><div id="app"></div>');
    const { window } = dom;
    const api = window.CodemanI18n;
    api.start();
    api.configure({ language: 'zh-CN' });
    // i18n.js also starts itself on DOMContentLoaded (one walk of the body).
    await new Promise((resolve) => window.setTimeout(resolve, 0));
    let walks = 0;
    const createTreeWalker = window.document.createTreeWalker.bind(window.document);
    window.document.createTreeWalker = (...args: Parameters<Document['createTreeWalker']>) => {
      walks++;
      return createTreeWalker(...args);
    };

    // What xterm's DOM renderer does every frame: replace the rows.
    const rows = window.document.getElementById('rows')!;
    for (let frame = 0; frame < 3; frame++) {
      const fresh = Array.from({ length: 20 }, () => {
        const row = window.document.createElement('div');
        row.innerHTML = '<span>Settings saved</span><span title="Run">Run</span>';
        return row;
      });
      rows.replaceChildren(...fresh);
    }
    rows.firstElementChild!.firstChild!.firstChild!.nodeValue = 'Settings saved';
    await new Promise((resolve) => window.setTimeout(resolve, 0));
    expect(walks).toBe(0);
    expect(rows.firstElementChild?.textContent).toBe('Settings savedRun');
    expect(rows.querySelector('[title]')?.getAttribute('title')).toBe('Run');

    // Application DOM next to it is still translated.
    const button = window.document.createElement('button');
    button.textContent = 'Settings saved';
    window.document.getElementById('app')!.appendChild(button);
    await new Promise((resolve) => window.setTimeout(resolve, 0));
    expect(button.textContent).toBe('设置已保存');
    expect(walks).toBe(1);
    dom.window.close();
  });

  it('decides an xterm row by its rows container, with the verdict closest() gives', async () => {
    // A terminal (rows inside .xterm) and a stray `.xterm-rows` outside any
    // skipped surface, which the full check translates.
    const dom = makeDom(
      '<div class="xterm"><div class="xterm-screen"><div class="xterm-rows" id="rows"></div></div></div>' +
        '<div class="xterm-rows" id="stray"></div>'
    );
    const { window } = dom;
    const api = window.CodemanI18n;
    api.start();
    api.configure({ language: 'zh-CN' });
    await new Promise((resolve) => window.setTimeout(resolve, 0));
    const rowsOf = (id: string) =>
      Array.from({ length: 20 }, () => {
        const row = window.document.createElement('div');
        window.document.getElementById(id)!.appendChild(row);
        return row;
      });
    const rows = rowsOf('rows');
    const stray = rowsOf('stray');
    await new Promise((resolve) => window.setTimeout(resolve, 0));
    let closest = 0;
    const original = window.Element.prototype.closest;
    window.Element.prototype.closest = function (this: Element, selector: string) {
      closest++;
      return original.call(this, selector);
    };

    // What xterm's DOM renderer does every frame: replace each row's children.
    const frames = (list: Element[]) => {
      for (let frame = 0; frame < 3; frame++) {
        for (const row of list) {
          const span = window.document.createElement('span');
          span.textContent = 'Settings saved';
          row.replaceChildren(span);
        }
      }
    };
    frames(rows);
    await new Promise((resolve) => window.setTimeout(resolve, 0));
    // 60 row records, ONE closest(): the container's own verdict, then kept.
    expect(closest).toBe(1);
    expect(rows.every((row) => row.textContent === 'Settings saved')).toBe(true);

    // A rows container outside any skipped surface keeps the full check, and
    // with it the verdict closest() gives: its rows are translated.
    frames(stray);
    await new Promise((resolve) => window.setTimeout(resolve, 0));
    window.Element.prototype.closest = original;
    expect(stray.every((row) => row.textContent === '设置已保存')).toBe(true);
    dom.window.close();
  });

  it('keeps a quoted group name apart from the fixed "Move to" entries in zh-CN', () => {
    const dom = makeDom('');
    const api = dom.window.CodemanI18n;
    api.configure({ language: 'zh-CN' });
    const labels = ['Move to "New group"', 'Move to new group', 'Move to "ungrouped"', 'Move to Ungrouped'].map(
      (label) => api.t(label)
    );
    expect(labels).toEqual(['移到“New group”', '移到新分组', '移到“ungrouped”', '移到未分组']);
    expect(new Set(labels).size).toBe(4);
    dom.window.close();
  });

  it('never translates a tab name, even one that reads like a UI string', async () => {
    const tab = (name: string) =>
      `<div class="session-tab"><span class="tab-info"><span class="tab-name-row">` +
      `<span class="tab-name" data-full-name="${name}">${name}</span></span></span></div>`;
    const dom = makeDom(
      `<div id="sessionTabs">${tab('New session')}${tab('Follows up on bug')}</div><div id="menu"></div>`
    );
    const { window } = dom;
    const api = window.CodemanI18n;
    api.start();
    api.configure({ language: 'zh-CN' });
    const names = () => [...window.document.querySelectorAll('.tab-name')].map((el) => el.textContent);
    expect(names()).toEqual(['New session', 'Follows up on bug']);
    // A tab drawn after the switch stays untranslated too, while the same
    // strings as real UI text still translate.
    window.document.getElementById('sessionTabs')!.insertAdjacentHTML('beforeend', tab('New session'));
    const menu = window.document.getElementById('menu')!;
    menu.innerHTML = '<button>New session</button><div class="tab-rail-action-menu-note">Follows One</div>';
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(names()).toEqual(['New session', 'Follows up on bug', 'New session']);
    expect(menu.querySelector('button')?.textContent).toBe('新建会话');
    expect(menu.querySelector('div')?.textContent).toBe('跟随 One');
    dom.window.close();
  });

  it('renders hostile-looking names as text rather than HTML', () => {
    const dom = makeDom('<span class="logo">Codeman</span>');
    const api = dom.window.CodemanI18n;
    api.start();
    api.configure({ displayName: '<img src=x onerror=alert(1)>', language: 'en' });
    const logo = dom.window.document.querySelector('.logo');
    expect(logo?.textContent).toBe('<img src=x onerror=alert(1)>');
    expect(logo?.querySelector('img')).toBeNull();
    dom.window.close();
  });

  it('wires the two settings with language kept per-device and display name synced', () => {
    expect(indexSource).toContain('id="appSettingsDisplayName"');
    expect(indexSource).toContain('id="appSettingsLanguage"');
    expect(indexSource).toContain('<option value="zh-CN" lang="zh-CN" data-i18n-skip>简体中文</option>');
    expect(indexSource).toContain('<option value="pt-BR" lang="pt-BR" data-i18n-skip>Português (Brasil)</option>');
    expect(indexSource.indexOf('src="i18n-pt-br.js"')).toBeLessThan(indexSource.indexOf('src="i18n.js"'));
    expect(settingsSource).toMatch(/language:\s*_language/);
    expect(settingsSource).toContain("'language',");
    expect(settingsSource).not.toMatch(/displayName:\s*_displayName/);
  });

  it('switches Brazilian Portuguese on and off for both existing and newly rendered controls', async () => {
    const dom = makeDom(`
      <button id="settings" aria-label="App Settings">App Settings</button>
      <span class="session-tab-name">New session</span>
      <div class="xterm">Close</div>
      <code>Copy</code>
      <div id="dynamic"></div>
    `);
    const { window } = dom;
    const api = window.CodemanI18n;
    api.start();
    api.configure({ language: 'pt-BR' });
    expect(window.document.documentElement.lang).toBe('pt-BR');
    expect(api.formatLocale).toBe('pt-BR');
    const settings = window.document.getElementById('settings')!;
    expect(settings.textContent).toBe('Configurações do aplicativo');
    expect(settings.getAttribute('aria-label')).toBe('Configurações do aplicativo');
    expect(window.document.querySelector('.session-tab-name')?.textContent).toBe('New session');
    expect(window.document.querySelector('.xterm')?.textContent).toBe('Close');
    expect(window.document.querySelector('code')?.textContent).toBe('Copy');
    expect(api.t('1 session')).toBe('1 sessão');
    expect(api.t('1200 sessions')).toBe('1.200 sessões');
    expect(api.t('File deleted: /tmp/Codeman/{name}')).toBe('Arquivo excluído: /tmp/Codeman/{name}');
    expect(api.t('A string missing from the catalog')).toBe('A string missing from the catalog');

    const dialog = window.document.getElementById('dynamic')!;
    dialog.innerHTML = '<button title="Close repository window">Close</button>';
    await new Promise((resolve) => window.setTimeout(resolve, 0));
    expect(dialog.querySelector('button')?.textContent).toBe('Fechar');
    expect(dialog.querySelector('button')?.title).toBe('Fechar a janela do repositório');
    api.configure({ language: 'zh-CN' });
    expect(settings.textContent).toBe('应用设置');
    api.configure({ language: 'en' });
    expect(settings.textContent).toBe('App Settings');
    expect(dialog.querySelector('button')?.title).toBe('Close repository window');
    dom.window.close();
  });

  it('keeps the original interpolation variables in the Portuguese catalog', () => {
    const dom = makeDom();
    const catalog = dom.window.CodemanPtBr as Record<string, string>;
    const variables = (text: string) => (text.match(/\{[a-zA-Z]\w*\}/g) || []).sort();
    for (const [source, translated] of Object.entries(catalog)) {
      expect(translated, source).not.toBe('');
      expect(variables(translated), source).toEqual(variables(source));
    }
    dom.window.close();
  });

  it.each([
    [600, false, 'codeman-app-settings'],
    [390, true, 'codeman-app-settings-mobile'],
    [1100, true, 'codeman-app-settings-mobile'],
  ])('restores the saved language at %ipx (handheld=%s) before the UI starts', (width, handheld, key) => {
    const dom = makeDom();
    const { window } = dom;
    Object.defineProperty(window, 'innerWidth', { value: width });
    Object.defineProperty(window.navigator, 'userAgent', { value: handheld ? 'iPhone Mobile Safari' : 'X11 Linux' });
    Object.defineProperty(window.navigator, 'maxTouchPoints', { value: handheld ? 5 : 0 });
    window.localStorage.setItem(key, JSON.stringify({ language: 'pt-BR' }));
    const scripts = new JSDOM(indexSource).window;
    const bootstrap = [...scripts.document.scripts].find((script) => script.textContent?.includes('__codemanLanguage'));
    expect(bootstrap?.textContent).toBeTruthy();
    scripts.close();
    vm.runInContext(bootstrap!.textContent!, dom.getInternalVMContext());
    expect(window.document.documentElement.lang).toBe('pt-BR');
    window.localStorage.setItem(key, JSON.stringify({ language: 'fr' }));
    vm.runInContext(bootstrap!.textContent!, dom.getInternalVMContext());
    expect(window.document.documentElement.lang).toBe('en');
    dom.window.close();
  });

  it('uses the escaped custom name in the server-rendered window title', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'codeman-brand-title-'));
    process.env.CODEMAN_DATA_DIR = dataDir;
    writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({ displayName: '小码<&助手' }));
    const server = new WebServer(0, false, true, '127.0.0.1', 'laptop');
    const html = await (server as unknown as { renderIndexHtml: () => Promise<string> }).renderIndexHtml();
    expect(html).toContain('<title>小码&lt;&amp;助手</title>');
    expect(html).not.toContain('<title>小码<&助手</title>');
    expect(html).not.toContain(':laptop</title>');
  });
});
