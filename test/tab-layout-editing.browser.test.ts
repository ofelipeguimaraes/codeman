/**
 * @fileoverview Real-Chromium coverage for editing the grouped vertical rail.
 *
 * What DOM emulation cannot answer: a pointer drag (hit testing, capture, the
 * click that ends a drag), whether the inline group editor actually paints
 * inside the rail's nowrap/ellipsis header, and whether Escape on an open group
 * menu reaches the menu first. The shipping app.js, tab-layout-browser.js,
 * tab-rail-resize.js, api-client.js, webview-tabs.js and styles.css are loaded
 * into a page; PUT /api/tab-layout is answered by a route that records bodies.
 *
 * Port: none (page.route on a fake origin, no server).
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { chromium, type Browser, type Page } from 'playwright';

const publicDir = resolve(import.meta.dirname, '../src/web/public');
const read = (name: string) => readFileSync(resolve(publicDir, name), 'utf8');

const LAYOUT = {
  version: 4,
  updatedAt: '2026-10-01T00:00:00.000Z',
  groups: [
    {
      id: 'gx',
      name: 'Core',
      refs: [
        { kind: 'session', id: 'two' },
        { kind: 'webview', id: 'web' },
      ],
    },
    { id: 'gy', name: 'Later', refs: [{ kind: 'session', id: 'three' }] },
  ],
  ungrouped: [{ kind: 'session', id: 'one' }],
};

describe('grouped rail editing in Chromium', () => {
  let browser: Browser;
  let page: Page;
  let puts: any[] = [];

  beforeAll(async () => {
    browser = await chromium.launch({ headless: true });
    page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 });
    await page.route('http://codeman.test/', (route) =>
      route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body></body></html>' })
    );
    await page.route('http://codeman.test/api/tab-layout', async (route) => {
      const request = route.request();
      if (request.method() !== 'PUT') return route.fulfill({ status: 404, body: '' });
      const body = JSON.parse(request.postData() || '{}');
      puts.push(body);
      await route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({ success: true, data: { layout: { ...body.layout, version: body.baseVersion + 1 } } }),
      });
    });
    await page.goto('http://codeman.test/');
    await page.setContent(`<!doctype html>
      <html data-tab-orientation="vertical" data-tab-rail-sort="manual">
        <head><style>${read('styles.css')}</style></head>
        <body>
          <main class="main" style="width:100%;height:760px">
            <aside class="tab-rail" id="tabRail" aria-label="Session navigation" style="width:280px"></aside>
            <button id="elsewhere">elsewhere</button>
            <textarea id="term" aria-label="stand-in for the terminal" style="position:absolute;left:700px;top:300px"></textarea>
          </main>
        </body>
      </html>`);
    await page.addScriptTag({
      content:
        'var MobileDetection = { isTouchDevice: () => false, getDeviceType: () => "desktop" }, KeyboardHandler = {}, ' +
        'SwipeHandler = {}, VoiceInput = {}, DeepgramProvider = {}, NotificationManager = function(){};\n' +
        read('constants.js') +
        '\n' +
        read('tab-layout-browser.js') +
        '\n' +
        read('app.js') +
        '\nwindow.CodemanApp = CodemanApp; window.__setApp = (value) => { app = value; };',
    });
    await page.addScriptTag({ content: read('tab-rail-resize.js') });
    await page.addScriptTag({ content: read('api-client.js') });
    await page.addScriptTag({ content: read('webview-tabs.js') });
    await page.addScriptTag({ content: read('mobile-overview.js') });
    await page.evaluate(() => {
      const w = window as any;
      const app = Object.create(w.CodemanApp.prototype);
      app.$ = (id: string) => document.getElementById(id);
      app.sessions = new Map([
        ['one', { id: 'one', name: 'One', status: 'idle' }],
        ['two', { id: 'two', name: 'Two', status: 'idle' }],
        ['three', { id: 'three', name: 'Three', status: 'idle' }],
      ]);
      app.sessionOrder = ['one', 'two', 'three'];
      app.webviews = new Map([['web', { id: 'web', name: 'Web', url: 'https://example.test', icon: 'W' }]]);
      app.webviewOrder = ['web'];
      app.collapsedTabGroupIds = new Set();
      app._hiddenTabGroupByRef = new Map();
      app._inlineRenameActive = false;
      app.tabAlerts = new Map();
      app.terminalLoadStates = new Map();
      app.minimizedSubagents = new Map();
      app.hasTabDetachOverride = () => false;
      app.renderSubagentTabBadge = () => '';
      app.cancelHideSubagentDropdown = () => undefined;
      app.updateTabOverflowMode = () => undefined;
      app.updateConnectionLines = () => undefined;
      app._applyTabEntrances = () => undefined;
      app._scrollActiveTabIntoView = () => undefined;
      app.applySidebarFilter = () => undefined;
      app.isSessionSidebarActive = () => false;
      app._startSidebarRichClock = () => undefined;
      app._stopSidebarRichClock = () => undefined;
      app.loadAppSettingsFromStorage = () => ({});
      app.showToast = () => undefined;
      app.closeAllPanels = () => {
        w.__panelsClosed = true;
      };
      app.selectSession = (id: string) => {
        w.__activation = `session:${id}`;
      };
      app.openWebview = (id: string) => {
        w.__activation = `webview:${id}`;
      };
      w.__setApp(app);
      w.__app = app;
      // Escapes that reach the stand-in terminal (xterm listens on its textarea).
      w.__termEscapes = 0;
      document.getElementById('term')!.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') w.__termEscapes++;
      });
    });
  });

  afterAll(async () => browser.close());

  beforeEach(async () => {
    puts = [];
    await page.evaluate((layout) => {
      const w = window as any;
      document.documentElement.setAttribute('data-tab-orientation', 'vertical');
      document.getElementById('sessionTabs')?.remove();
      document.getElementById('sessionTabsHost')?.remove();
      document
        .getElementById('tabRail')!
        .insertAdjacentHTML(
          'afterbegin',
          '<div class="session-tabs" id="sessionTabs" role="tablist" aria-label="Session tabs"></div>'
        );
      w.__app._tabKeydownHandler = null;
      w.__app._tabLayoutEditor?.dispose();
      w.__app._tabLayoutEditor = null;
      w.__app.tabLayout = null;
      w.__app.activeSessionId = 'one';
      w.__app.activeWebviewId = null;
      w.__app.pendingHooks = new Map();
      // The rail was just replaced: force the rebuild a skipped no-op would miss.
      w.__app._lastTabGroupStructureKey = null;
      w.__app._applyTabLayout(layout);
      w.__activation = null;
      w.__panelsClosed = false;
      w.__termEscapes = 0;
    }, LAYOUT);
    await page.mouse.move(1, 1);
  });

  const box = async (selector: string) => (await page.locator(selector).boundingBox())!;
  async function drag(from: string, to: string, yFraction = 0.5) {
    const a = await box(from);
    const b = await box(to);
    await page.mouse.move(a.x + 20, a.y + a.height / 2);
    await page.mouse.down();
    await page.mouse.move(a.x + 24, a.y + a.height / 2 + 8, { steps: 3 });
    await page.mouse.move(b.x + 30, b.y + b.height * yFraction, { steps: 6 });
    await page.mouse.up();
  }
  const settled = async () => {
    await page.waitForTimeout(80);
    await page.evaluate(() => new Promise((r) => setTimeout(r, 20)));
  };

  it('drags a row from Ungrouped onto a group header: one PUT appending it there', async () => {
    await drag('.session-tab[data-id="one"]', '[data-tab-group-header="gy"]');
    await settled();
    expect(puts).toHaveLength(1);
    expect(puts[0].baseVersion).toBe(4);
    expect(puts[0].layout.groups[1].refs).toEqual([
      { kind: 'session', id: 'three' },
      { kind: 'session', id: 'one' },
    ]);
    expect(puts[0].layout.ungrouped).toEqual([]);
    // The click that ends a drag neither selected the row nor toggled the header.
    expect(await page.evaluate(() => (window as any).__activation)).toBeNull();
    expect(await page.evaluate(() => (window as any).__app.collapsedTabGroupIds.size)).toBe(0);
    expect(await page.locator('.tab-layout-dragging, .tab-layout-drop-into').count()).toBe(0);
  });

  it('drops a header tab into a group and selects it from the group menu', async () => {
    await page.evaluate(() => {
      document.documentElement.setAttribute('data-tab-orientation', 'horizontal');
      document.querySelector('main')!.insertAdjacentHTML('afterbegin', '<div class="session-tabs-host" id="sessionTabsHost"></div>');
      document.getElementById('sessionTabsHost')!.append(document.getElementById('sessionTabs')!);
      const app = (window as any).__app;
      app.sessions.get('one').mode = 'antigravity';
      app.sessions.get('three').mode = 'codex';
      app._fullRenderSessionTabs();
    });
    const group = page.locator('.session-tab-group[data-tab-group-header="gy"]');
    const individualTab = page.locator('.session-tab[data-id="one"]');
    const labelAlignment = (tab: typeof group) =>
      tab.evaluate((el) => {
        const label = el.querySelector('.tab-name, .tab-layout-group-name')!;
        const bounds = el.getBoundingClientRect();
        const text = label.getBoundingClientRect();
        return { gapDifference: bounds.bottom - text.bottom - (text.top - bounds.top), weight: getComputedStyle(label).fontWeight };
      });
    expect(await individualTab.getAttribute('aria-selected')).toBe('true');
    expect((await individualTab.boundingBox())!.height).toBeCloseTo((await group.boundingBox())!.height, 1);
    expect(await individualTab.evaluate((el) => getComputedStyle(el).boxShadow)).toContain('0px 1px 2px');
    expect(await individualTab.evaluate((el) => getComputedStyle(el).boxShadow)).not.toContain('-3px');
    expect(await labelAlignment(individualTab)).toEqual({ gapDifference: 0, weight: '700' });
    await individualTab.dragTo(group);
    await settled();
    expect(puts).toHaveLength(1);
    expect(puts[0].layout.groups[1].refs.map((ref: { id: string }) => ref.id)).toEqual(['three', 'one']);
    expect(await page.locator('.session-tab[data-id="one"]').count()).toBe(0);
    expect(await group.getAttribute('aria-selected')).toBe('true');
    expect(await group.evaluate((el) => getComputedStyle(el).boxShadow)).not.toContain('-3px');
    expect(await labelAlignment(group)).toEqual({ gapDifference: 0, weight: '700' });
    const darkAndLightEdges = await group.evaluate((el) => {
      const html = document.documentElement;
      const tab = el as HTMLElement;
      const edge = () => getComputedStyle(el).boxShadow;
      tab.style.transition = 'none';
      html.dataset.skin = 'chatgpt-like-dark';
      const dark = edge();
      html.dataset.skin = 'chatgpt-like-light';
      const light = edge();
      delete html.dataset.skin;
      tab.style.removeProperty('transition');
      return { dark, light };
    });
    // A soft lift and the group's 1px ring, never a heavy underline, in both skins.
    for (const edge of [darkAndLightEdges.dark, darkAndLightEdges.light]) {
      expect(edge).toMatch(/0px 1px 2px 0px, .* 0px 0px 0px 1px inset$/);
      expect(edge).not.toContain('-3px');
    }
    const inactiveGroup = page.locator('[data-tab-group-header="gx"]');
    expect(await inactiveGroup.getAttribute('aria-selected')).toBe('false');
    expect(await inactiveGroup.evaluate((el) => getComputedStyle(el).boxShadow)).not.toContain('inset');
    const logo = group.locator('.tab-group-logos .antigravity');
    expect(await logo.evaluate((el) => getComputedStyle(el).boxShadow)).toBe('none');
    expect(await logo.evaluate((el) => el.getBoundingClientRect().left)).toBeLessThan(
      await group.locator('.tab-group-logos .codex').evaluate((el) => el.getBoundingClientRect().right)
    );
    await page.evaluate(() => {
      const app = (window as any).__app;
      app.sessions.get('one').status = 'busy';
      app._syncHeaderTabGroups(document.getElementById('sessionTabs'), app._headerTabGroups());
    });
    const groupStatus = group.locator('.tab-status');
    const groupIndicator = () => groupStatus.evaluate((el) => [
      getComputedStyle(el).visibility,
      getComputedStyle(el, '::after').content,
    ]);
    expect(await groupIndicator()).toEqual(['visible', '""']);
    await group.click({ button: 'right' });
    expect(await groupIndicator()).toEqual(['visible', '""']);
    await page.keyboard.press('Escape');
    await group.click();
    const member = page.getByRole('menuitem', { name: 'One', exact: true });
    const otherMember = page.getByRole('menuitem', { name: 'Three', exact: true });
    expect(await member.getAttribute('aria-current')).toBe('true');
    expect(await otherMember.getAttribute('aria-current')).toBe('false');
    expect(await member.evaluate((el) => el === document.activeElement)).toBe(true);
    await otherMember.hover();
    expect(await member.evaluate((el) => getComputedStyle(el, '::after').content)).toBe('""');
    expect(await member.evaluate((el) => getComputedStyle(el, '::after').borderRightColor)).toBe('rgb(22, 163, 74)');
    const rowBackground = (button: typeof member) =>
      button.evaluate((el) => getComputedStyle(el.parentElement!).backgroundColor);
    const selectedBackground = await rowBackground(member);
    expect(selectedBackground).not.toBe(await rowBackground(otherMember));
    await member.hover();
    expect(await rowBackground(member)).toBe(selectedBackground);
    const setCompletionNotice = (attention: { id: string; kind: string; createdAt: number } | null) =>
      page.evaluate((notice) => {
        const app = (window as any).__app;
        app.sessions.get('three').attention = notice;
        app._syncHeaderGroupMenu();
      }, attention);
    await setCompletionNotice({ id: 'three-complete', kind: 'complete', createdAt: 1000 });
    const completedRow = otherMember.locator('..');
    const completionBackground = await rowBackground(otherMember);
    expect(await completedRow.getAttribute('data-attention-id')).toBe('three-complete');
    expect(await completedRow.evaluate((el) => getComputedStyle(el).boxShadow)).toContain('rgb(34, 197, 94)');
    expect(await rowBackground(member)).toBe(selectedBackground);
    const renameCompleted = completedRow.getByRole('menuitem', { name: 'Rename Three' });
    await renameCompleted.hover();
    expect(await rowBackground(otherMember)).toBe(completionBackground);
    await page.keyboard.press('ArrowDown');
    await renameCompleted.focus();
    expect(await renameCompleted.evaluate((el) => getComputedStyle(el).outlineStyle)).toBe('solid');
    for (const button of await completedRow.getByRole('menuitem').all()) {
      expect(await button.evaluate((el) => getComputedStyle(el).backgroundColor)).toBe('rgba(0, 0, 0, 0)');
    }
    await setCompletionNotice(null);
    expect(await completedRow.getAttribute('data-attention-id')).toBeNull();
    const menuLogo = member.locator('.run-mode-dot.antigravity');
    expect(await menuLogo.evaluate((el) => el.getBoundingClientRect().width)).toBeGreaterThan(8);
    expect(await menuLogo.evaluate((el) => getComputedStyle(el).backgroundImage)).toMatch(/^url\(/);
    const status = member.locator('.tab-group-status');
    expect(await groupIndicator()).toEqual(['hidden', 'none']);
    expect(await status.evaluate((el) => getComputedStyle(el, '::after').animationName)).toBe('tab-load-spin');
    for (const [sessionStatus, hook, alert, state] of [
      ['idle', '', '', 'idle'],
      ['error', '', '', 'error'],
      ['busy', 'idle_prompt', 'idle', 'waiting'],
      ['busy', 'permission_prompt', 'action', 'needs'],
    ]) {
      await page.evaluate(({ sessionStatus, hook, alert }) => {
        const app = (window as any).__app;
        app.sessions.get('one').status = sessionStatus;
        if (hook) app.pendingHooks.set('one', new Set([hook]));
        if (alert) app.tabAlerts.set('one', alert);
        app._syncHeaderTabGroups(document.getElementById('sessionTabs'), app._headerTabGroups());
      }, { sessionStatus, hook, alert });
      expect(await status.getAttribute('class')).toContain(`home-sessions-dot--${state}`);
      expect(await groupIndicator()).toEqual(['hidden', 'none']);
      expect(await group.evaluate((el) => getComputedStyle(el, '::before').content)).toBe('none');
    }
    await page.evaluate(() => document.getElementById('sessionTabs')!.classList.add('tabs-ledger'));
    const ledgerBars = () => group.evaluate((el) => {
      const style = getComputedStyle(el);
      return ['--ledger-bar', '--ledger-active-bar'].map((property) => style.getPropertyValue(property).trim());
    });
    expect(await ledgerBars()).toEqual(['transparent', 'transparent']);
    await member.click();
    expect(await page.evaluate(() => (window as any).__activation)).toBe('session:one');
    expect(await groupIndicator()).toEqual(['visible', '""']);
    expect(await group.evaluate((el) => getComputedStyle(el, '::before').animationName)).toBe('tab-blink-red');
    expect((await ledgerBars())[0]).not.toBe('transparent');
    await page.evaluate(() => {
      document.getElementById('sessionTabs')!.classList.remove('tabs-ledger');
      const app = (window as any).__app;
      app.tabAlerts.delete('one');
      app.activeSessionId = 'three';
    });
    await group.click();
    expect(await otherMember.getAttribute('aria-current')).toBe('true');
    expect(await member.getAttribute('aria-current')).toBe('false');
    expect(await page.getByRole('separator').count()).toBe(1);
    const remove = page.getByRole('menuitem', { name: 'Remove One from group', exact: true });
    const row = page.locator('.tab-group-member').filter({ has: member });
    const background = await row.evaluate((el) => getComputedStyle(el).backgroundColor);
    await member.hover();
    const highlight = await row.evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(highlight).not.toBe(background);
    for (const button of [member, remove]) {
      await button.hover();
      expect(await row.evaluate((el) => getComputedStyle(el).backgroundColor)).toBe(highlight);
      expect(await button.evaluate((el) => getComputedStyle(el).outlineStyle)).toBe('none');
      expect(await button.evaluate((el) => getComputedStyle(el).backgroundColor)).toBe('rgba(0, 0, 0, 0)');
    }
    await remove.click();
    await settled();
    expect(puts.at(-1).layout.groups[1].refs.map((ref: { id: string }) => ref.id)).toEqual(['three']);
    expect(puts.at(-1).layout.ungrouped).toEqual([{ kind: 'session', id: 'one' }]);
    expect(await page.locator('.session-tab[data-id="one"]').count()).toBe(1);
    await group.click();
    await page.getByRole('menuitem', { name: 'Remove Three from group' }).click();
    await settled();
    expect(await group.count()).toBe(0);
    expect(puts.at(-1).layout.groups.map((item: { id: string }) => item.id)).toEqual(['gx']);
    expect(puts.at(-1).layout.ungrouped.map((ref: { id: string }) => ref.id)).toEqual(['one', 'three']);
    expect(await page.locator('.session-tab[data-id="three"]').isVisible()).toBe(true);
  });

  it('drags a row between two rows of another group (upper half = before)', async () => {
    await drag('.session-tab[data-id="three"]', '.session-tab[data-webview-id="web"]', 0.25);
    await settled();
    expect(puts).toHaveLength(1);
    expect(puts[0].layout.groups[0].refs.map((r: any) => r.id)).toEqual(['two', 'three', 'web']);
    expect(puts[0].layout.groups.map((group: { id: string }) => group.id)).toEqual(['gx']);
  });

  it('drags a group header above another group: a reorder', async () => {
    await drag('[data-tab-group-header="gy"]', '[data-tab-group-header="gx"]');
    await settled();
    expect(puts).toHaveLength(1);
    expect(puts[0].layout.groups.map((g: any) => g.id)).toEqual(['gy', 'gx']);
    expect(await page.locator('.tab-layout-group').first().getAttribute('data-tab-group-id')).toBe('gy');
  });

  it('Escape mid-drag cancels it without a write; a plain click still selects', async () => {
    const a = await box('.session-tab[data-id="one"]');
    const b = await box('[data-tab-group-header="gy"]');
    await page.mouse.move(a.x + 20, a.y + a.height / 2);
    await page.mouse.down();
    await page.mouse.move(b.x + 30, b.y + b.height / 2, { steps: 6 });
    expect(await page.locator('.tab-layout-drop-into').count()).toBe(1);
    await page.keyboard.press('Escape');
    await page.mouse.up();
    await settled();
    expect(puts).toHaveLength(0);

    await page.locator('.session-tab[data-id="two"] .tab-name').click();
    expect(await page.evaluate(() => (window as any).__activation)).toBe('session:two');
  });

  it('a press released outside the rail leaves nothing behind, and Escape still reaches the terminal', async () => {
    const a = await box('.session-tab[data-id="one"]');
    // Press on a row and flick out of the rail in ONE move, releasing out there:
    // the rail never sees the move or the release.
    await page.mouse.move(a.x + 20, a.y + a.height / 2);
    await page.mouse.down();
    await page.mouse.move(760, 600);
    await page.mouse.up();
    // The release was heard on window: the press is gone before any hover.
    expect(await page.evaluate(() => (window as any).__app._tabLayoutDrag)).toBeNull();
    // Hovering back with no button down must not turn into a phantom drag.
    const b = await box('[data-tab-group-header="gy"]');
    await page.mouse.move(b.x + 30, b.y + b.height / 2, { steps: 6 });
    expect(await page.locator('.tab-layout-dragging, .tab-layout-drop-into, .tab-layout-drag-active').count()).toBe(0);
    expect(await page.evaluate(() => (window as any).__app._tabLayoutDrag)).toBeNull();

    // A real drag after that, cancelled with Escape, then one more completed.
    await page.mouse.move(a.x + 20, a.y + a.height / 2);
    await page.mouse.down();
    await page.mouse.move(b.x + 30, b.y + b.height / 2, { steps: 6 });
    await page.keyboard.press('Escape');
    await page.mouse.up();
    await drag('.session-tab[data-id="one"]', '[data-tab-group-header="gy"]');
    await settled();
    expect(puts).toHaveLength(1);

    // No drag listener is left in document capture swallowing Escape.
    await page.locator('#term').focus();
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    expect(await page.evaluate(() => (window as any).__termEscapes)).toBe(2);
    expect(await page.evaluate(() => (window as any).__app._tabLayoutDragKeydown)).toBeNull();
  });

  it('each guard holds on its own: buttons-up move, a second press, no stacked Escape listener', async () => {
    // Synthetic pointer events reach the cases a real mouse cannot isolate (a
    // release outside the WINDOW never reaches any listener of ours).
    const result = await page.evaluate(() => {
      const w = window as any;
      const rail = document.getElementById('sessionTabs')!;
      const at = (el: Element) => {
        const r = el.getBoundingClientRect();
        return { clientX: r.left + 20, clientY: r.top + r.height / 2 };
      };
      const fire = (target: Element, type: string, init: PointerEventInit) =>
        target.dispatchEvent(
          new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 7, pointerType: 'mouse', ...init })
        );
      const one = rail.querySelector('.session-tab[data-id="one"] .tab-name')!;
      const three = rail.querySelector('.session-tab[data-id="three"] .tab-name')!;
      const out: Record<string, unknown> = {};

      // 1. A pending press, then a move with no button down: cancelled, no drag.
      fire(one, 'pointerdown', { button: 0, buttons: 1, ...at(one) });
      fire(three, 'pointermove', { buttons: 0, ...at(three) });
      out.afterButtonsUp = w.__app._tabLayoutDrag;
      out.dragClass = rail.querySelectorAll('.tab-layout-dragging').length;

      // 2. An active drag whose release never arrived, then a new press.
      fire(one, 'pointerdown', { button: 0, buttons: 1, ...at(one) });
      fire(three, 'pointermove', { buttons: 1, ...at(three) });
      out.firstActive = w.__app._tabLayoutDrag?.active === true;
      const firstListener = w.__app._tabLayoutDragKeydown;
      fire(three, 'pointerdown', { button: 0, buttons: 1, ...at(three) });
      out.staleOrigin = rail.querySelectorAll('.tab-layout-dragging').length;
      out.firstListenerKept = w.__app._tabLayoutDragKeydown === firstListener;
      fire(one, 'pointermove', { buttons: 1, ...at(one) });
      fire(one, 'pointerup', { button: 0, buttons: 0, ...at(one) });
      out.leftover = w.__app._tabLayoutDragKeydown;
      return out;
    });
    expect(result.afterButtonsUp).toBeNull();
    expect(result.dragClass).toBe(0);
    expect(result.firstActive).toBe(true);
    expect(result.staleOrigin).toBe(0);
    expect(result.firstListenerKept).toBe(false);
    expect(result.leftover).toBeNull();
    await page.locator('#term').focus();
    await page.keyboard.press('Escape');
    expect(await page.evaluate(() => (window as any).__termEscapes)).toBe(1);
    await settled();
  });

  it('committing a group rename by clicking elsewhere leaves focus where the click put it', async () => {
    await page.evaluate(() => (window as any).__app.startTabGroupRename('gy'));
    const input = page.locator('.tab-layout-group-rename-input');
    await expect.poll(() => input.evaluate((el) => el === document.activeElement)).toBe(true);
    await page.keyboard.press('ControlOrMeta+A');
    await page.keyboard.type('Elsewhere');
    await page.locator('#term').click();
    await settled();
    expect(puts.at(-1).layout.groups[1].name).toBe('Elsewhere');
    expect(await page.evaluate(() => document.activeElement?.id)).toBe('term');
    // So Enter goes to the terminal, not to the header (which would collapse it).
    await page.keyboard.press('Enter');
    expect(await page.evaluate(() => (window as any).__app.collapsedTabGroupIds.size)).toBe(0);
  });

  it('paints the inline group editor as you type, then saves the trimmed name', async () => {
    await page.evaluate(() => (window as any).__app.startTabGroupRename('gx'));
    const input = page.locator('.tab-layout-group-rename-input');
    await expect.poll(() => input.evaluate((el) => el === document.activeElement)).toBe(true);
    await page.keyboard.press('ControlOrMeta+A');
    await page.keyboard.type('Front end');
    const paint = await input.evaluate((el: HTMLInputElement) => ({
      value: el.value,
      width: el.getBoundingClientRect().width,
      label: getComputedStyle(el.parentElement!).display,
      scrollWidth: el.scrollWidth,
    }));
    expect(paint.value).toBe('Front end');
    // The editor gets the header's free width, not a collapsed ellipsis slot.
    expect(paint.width).toBeGreaterThan(120);
    expect(paint.label).toBe('flex');
    await page.keyboard.press('Enter');
    await settled();
    expect(puts.at(-1).layout.groups[0].name).toBe('Front end');
    expect(await page.locator('[data-tab-group-header="gx"] .tab-layout-group-name').textContent()).toBe('Front end');
    expect(await page.evaluate(() => (document.activeElement as HTMLElement)?.dataset?.tabGroupHeader)).toBe('gx');
  });

  it('opens the group menu from the header glyph and Escape closes only it', async () => {
    await page.locator('[data-tab-group-header="gy"]').hover();
    await page.locator('[data-tab-group-header="gy"] .tab-layout-group-menu').click();
    expect(await page.locator('.tab-layout-group-action-menu').count()).toBe(1);
    // The glyph opened the menu without toggling the group.
    expect(await page.evaluate(() => (window as any).__app.collapsedTabGroupIds.size)).toBe(0);
    await page.keyboard.press('Escape');
    expect(await page.locator('.tab-layout-group-action-menu').count()).toBe(0);
    expect(await page.evaluate(() => (document.activeElement as HTMLElement)?.dataset?.tabGroupHeader)).toBe('gy');

    await page.locator('[data-tab-group-header="gy"]').click({ button: 'right' });
    expect(await page.locator('.tab-layout-group-action-menu').count()).toBe(1);
    await page.locator('#elsewhere').click();
    expect(await page.locator('.tab-layout-group-action-menu').count()).toBe(0);
  });
});
