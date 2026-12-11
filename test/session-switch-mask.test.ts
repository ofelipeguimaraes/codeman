/**
 * @fileoverview The session-switch loading mask (app.js `_beginSessionSwitchMask`).
 *
 * Switching to another session used to leave the PREVIOUS session's terminal or
 * conversation view on screen until the new one finished loading, so a slow load
 * read as "the click did nothing". The mask hides the area at once and lifts only
 * when the select that raised it has painted (or given up), and, while the
 * conversation view is on screen, once that view has read the new session.
 *
 * Pins: an overtaken select never lifts a newer mask (A→B→C), the conversation
 * view is waited for, the failsafe timer always lifts it, and the wiring in
 * `selectSession` / `_clearTerminalLoadState` / reading-pane.js stays in place.
 *
 * Loaded via `vm` with a stubbed context (no jsdom), like session-select-ack-gate.test.ts.
 * Port: N/A.
 */
import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { FAVICON_ICONS } from '../src/web/favicon-catalog.js';

const PUBLIC = resolve(import.meta.dirname, '../src/web/public');
const APP_SOURCE = readFileSync(resolve(PUBLIC, 'app.js'), 'utf8');
const READING_PANE_SOURCE = readFileSync(resolve(PUBLIC, 'reading-pane.js'), 'utf8');

class FakeElement {
  id = '';
  className = '';
  hidden = false;
  textContent = '';
  innerHTML = '';
  children: FakeElement[] = [];
  attrs = new Map<string, string>();
  classes = new Set<string>();
  classList = {
    add: (c: string) => this.classes.add(c),
    remove: (c: string) => this.classes.delete(c),
    contains: (c: string) => this.classes.has(c),
  };
  setAttribute(k: string, v: string) {
    this.attrs.set(k, v);
  }
  getAttribute(k: string) {
    return this.attrs.get(k) ?? null;
  }
  append(...els: FakeElement[]) {
    this.children.push(...els);
  }
  appendChild(el: FakeElement) {
    this.children.push(el);
    return el;
  }
  querySelector(sel: string): FakeElement | null {
    const cls = sel.replace(/^\./, '');
    for (const child of this.children) {
      if (child.className === cls) return child;
      const found = child.querySelector(sel);
      if (found) return found;
    }
    return null;
  }
}

function setup() {
  const wrap = new FakeElement();
  const byId = (id: string): FakeElement | null => {
    const walk = (el: FakeElement): FakeElement | null => {
      if (el.id === id) return el;
      for (const c of el.children) {
        const f = walk(c);
        if (f) return f;
      }
      return null;
    };
    return walk(wrap);
  };
  const timers: Array<{ fn: () => void; cleared: boolean }> = [];
  const storage = new Map<string, string>();
  const context = vm.createContext({
    console: { ...console, log: vi.fn(), warn: vi.fn(), error: vi.fn() },
    performance,
    setInterval: vi.fn(),
    clearInterval: vi.fn(),
    setTimeout: (fn: () => void) => {
      timers.push({ fn, cleared: false });
      return timers.length;
    },
    clearTimeout: (id: number) => {
      if (id && timers[id - 1]) timers[id - 1].cleared = true;
    },
    requestAnimationFrame: vi.fn(),
    HTMLCanvasElement: class HTMLCanvasElement {},
    WebSocket: { OPEN: 1 },
    fetch: vi.fn(),
    document: {
      addEventListener: vi.fn(),
      getElementById: byId,
      querySelector: (sel: string) => (sel === '.terminal-wrap' ? wrap : null),
      createElement: () => new FakeElement(),
    },
    localStorage: { getItem: (key: string) => storage.get(key), setItem: (key: string, value: string) => storage.set(key, value) },
    window: { addEventListener: vi.fn(), removeEventListener: vi.fn() },
    MobileDetection: { isTouchDevice: () => false },
  });
  const constants = readFileSync(resolve(PUBLIC, 'constants.js'), 'utf8');
  vm.runInContext(`${constants}\n${APP_SOURCE}\nglobalThis.__CodemanApp = CodemanApp;`, context);
  const CodemanApp = (context as { __CodemanApp: { prototype: object } }).__CodemanApp;
  const app = Object.create(CodemanApp.prototype) as Record<string, any>;
  app.sessions = new Map([
    ['b', { name: 'w2-proj' }],
    ['c', { name: 'w3-proj' }],
    ['d', { name: 'w4-proj: md-demandas' }],
  ]);
  app.getSessionName = (s: { name: string }) => s.name;
  app._readingPaneVisible = () => false;
  const mask = () => byId('sessionSwitchLoading');
  const fireTimers = () => timers.filter((t) => !t.cleared).forEach((t) => t.fn());
  return { app, wrap, mask, fireTimers };
}

describe('session switch mask', () => {
  it('uses the saved Code loader and keeps each stroke of the favicon independently animatable', () => {
    const { app, mask } = setup();
    app.setSwitchLoaderKind('code');
    app._beginSessionSwitchMask('b', 5);
    const art = mask()?.querySelector('.session-switch-loading-spinner');
    expect(art?.getAttribute('data-kind')).toBe('code');
    const strokes = [...(art?.innerHTML ?? '').matchAll(/<path class="ssl-code-(left|right|slash)" d="([^"]+)"/g)];
    expect(strokes.map((stroke) => stroke[1])).toEqual(['left', 'right', 'slash']);
    expect(FAVICON_ICONS.find((icon) => icon.id === 'code')?.svg).toContain(
      `d="${strokes.map((stroke) => stroke[2]).join('')}"`
    );
  });

  it('hides the area at once and lifts when that select painted', () => {
    const { app, wrap, mask } = setup();
    app._beginSessionSwitchMask('b', 5);
    expect(mask()?.hidden).toBe(false);
    expect(wrap.classList.contains('session-switching')).toBe(true);
    expect(mask()?.querySelector('.session-switch-loading-name')?.textContent).toBe('w2-proj');
    app._noteSessionSwitchPainted('b', 5);
    expect(mask()?.hidden).toBe(true);
    expect(wrap.classList.contains('session-switching')).toBe(false);
  });

  it('shows the description alone for a described name, never both', () => {
    const { app, mask } = setup();
    app._beginSessionSwitchMask('d', 7);
    expect(mask()?.querySelector('.session-switch-loading-name')?.textContent).toBe('md-demandas');
    expect(mask()?.querySelector('.session-switch-loading-label')).toBeNull();
  });

  it('an overtaken select never lifts the newer mask (A→B→C)', () => {
    const { app, mask } = setup();
    app._beginSessionSwitchMask('b', 5);
    app._beginSessionSwitchMask('c', 6);
    app._noteSessionSwitchPainted('b', 5);
    expect(mask()?.hidden).toBe(false);
    app._noteSessionSwitchPainted('c', 5);
    expect(mask()?.hidden).toBe(false);
    app._noteSessionSwitchPainted('c', 6);
    expect(mask()?.hidden).toBe(true);
  });

  it('waits for the conversation view to read the new session while it shows', () => {
    const { app, mask } = setup();
    app._readingPaneVisible = () => true;
    app._readingPaneLoadedFor = 'a';
    app._beginSessionSwitchMask('b', 7);
    app._noteSessionSwitchPainted('b', 7);
    expect(mask()?.hidden).toBe(false);
    app._readingPaneLoadedFor = 'b';
    app._maybeEndSessionSwitchMask();
    expect(mask()?.hidden).toBe(true);
  });

  it('a conversation read alone does not lift it before the terminal painted', () => {
    const { app, mask } = setup();
    app._readingPaneVisible = () => true;
    app._beginSessionSwitchMask('b', 8);
    app._readingPaneLoadedFor = 'b';
    app._maybeEndSessionSwitchMask();
    expect(mask()?.hidden).toBe(false);
  });

  it('the failsafe always lifts it', () => {
    const { app, mask, fireTimers } = setup();
    app._beginSessionSwitchMask('b', 9);
    fireTimers();
    expect(mask()?.hidden).toBe(true);
    expect(app._sessionSwitchMask).toBeNull();
  });

  it('clearing the terminal load state of that select lifts it', () => {
    const { app, mask } = setup();
    app.terminalLoadStates = new Map();
    app._updateTerminalLoadTab = vi.fn();
    app._syncHistoryReloadAction = vi.fn();
    app._beginSessionSwitchMask('b', 10);
    app._setTerminalLoadState('b', 10, 'fetching');
    app._clearTerminalLoadState('b', 10);
    expect(mask()?.hidden).toBe(true);
  });
});

describe('session switch mask wiring', () => {
  const select = APP_SOURCE.slice(
    APP_SOURCE.indexOf('  async selectSession(sessionId, options = {}) {'),
    APP_SOURCE.indexOf('    // Check if this is a restored session that needs to be attached')
  );

  it('selectSession raises it for a real switch only', () => {
    expect(select).toMatch(/if \(!reloadingSameSession\) \{\s*this\._beginSessionSwitchMask\(sessionId, selectGen\);/);
  });

  it('going home lifts it', () => {
    const home = APP_SOURCE.slice(APP_SOURCE.indexOf('  goHome() {'));
    expect(home.slice(0, home.indexOf('this.showWelcome();'))).toContain('this._endSessionSwitchMask();');
  });

  it('the conversation view reports its first read and re-reads after a switch mid-read', () => {
    expect(READING_PANE_SOURCE).toContain('this._readingPaneLoadedFor = sessionId;');
    expect(READING_PANE_SOURCE).toContain('this._maybeEndSessionSwitchMask?.();');
    expect(READING_PANE_SOURCE).toMatch(/onReadingPaneActiveSession\(\) \{\s*\/\/[^\n]*\n\s*this\._readingPaneLoadedFor = null;/);
  });
});
