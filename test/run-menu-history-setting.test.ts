/**
 * @fileoverview The App Settings switch that hides the Run menu's Recent
 * Sessions list (`showRunMenuHistory`, per-device, default on). Pins the
 * markup, the settings wiring, the CSS that hides the block and the guard that
 * skips the history request while it is off.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';

const pub = (f: string) => readFileSync(resolve(import.meta.dirname, '../src/web/public', f), 'utf8');

describe('Recent sessions in the Run menu setting', () => {
  it('has a switch in App Settings and tags the menu block it hides', () => {
    const html = pub('index.html');
    expect(html).toContain('id="appSettingsShowRunMenuHistory"');
    expect(html).toContain('class="run-mode-sep run-mode-history-sep"');
    expect(html).toContain('class="run-mode-header run-mode-history-header"');
  });

  it('is a per-device display key that never reaches the server PUT', () => {
    const js = pub('settings-ui.js');
    expect(js).toContain("settings.showRunMenuHistory !== false");
    expect(js).toContain("showRunMenuHistory: document.getElementById('appSettingsShowRunMenuHistory').checked");
    expect(js).toContain('showRunMenuHistory: _srmh,');
    expect(js).toContain("'showRunMenuHistory',");
    expect(js).toContain("toggle('run-menu-hide-history', settings.showRunMenuHistory === false)");
    const prefs = readFileSync(resolve(import.meta.dirname, '../src/web/user-preferences.ts'), 'utf8');
    expect(prefs).toContain('showRunMenuHistory: z.boolean(),');
  });

  it('hides the separator, header and list with CSS', () => {
    const css = pub('styles.css');
    expect(css).toMatch(/html\.run-menu-hide-history \.run-mode-history-sep,\s*html\.run-menu-hide-history \.run-mode-history-header,\s*html\.run-menu-hide-history #runModeHistory\s*\{\s*display: none;/);
  });

  it('skips the history request while the switch is off', async () => {
    let hidden = true;
    const container = { innerHTML: '', replaceChildren: () => (container.innerHTML = '') };
    const CodemanApp = function CodemanApp(this: any) {};
    const context = vm.createContext({
      CodemanApp,
      VoiceInput: {},
      localStorage: { getItem: () => null, setItem: () => {} },
      document: {
        getElementById: (id: string) => (id === 'runModeHistory' ? container : null),
        documentElement: { classList: { contains: (c: string) => c === 'run-menu-hide-history' && hidden } },
      },
      console,
    });
    vm.runInContext(pub('session-ui.js'), context, { filename: 'session-ui.js' });
    const app: any = new (CodemanApp as any)();
    let fetched = 0;
    app._fetchHistorySessions = async () => {
      fetched++;
      return [];
    };
    await app._loadRunModeHistory();
    expect(fetched).toBe(0);
    hidden = false;
    await app._loadRunModeHistory();
    expect(fetched).toBe(1);
  });

  it('has pt-BR and zh-CN text', () => {
    for (const f of ['i18n-pt-br.js', 'i18n.js']) {
      expect(pub(f)).toContain("'Recent sessions in the Run menu':");
    }
  });
});
