import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WebServer } from '../../src/web/server.js';
import { REPRESENTATIVE_DEVICES, STANDARD_PHONES } from './devices.js';
import { closeAllBrowsers, createDeviceContext, getBrowser } from './helpers/browser.js';
import { hideKeyboardViaMock, setupViewportMock, showKeyboardViaMock } from './helpers/keyboard-sim.js';
import { createTestServer, stopTestServer } from './helpers/server.js';

vi.mock('../../src/utils/cli-launcher.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/utils/cli-launcher.js')>();
  return { ...actual, resolveCliLaunchError: vi.fn().mockResolvedValue(null) };
});

describe('Conversation layout', () => {
  let server: WebServer;
  let baseUrl: string;

  beforeAll(async () => {
    server = await createTestServer();
    baseUrl = `http://localhost:${server.boundPort}`;
  });

  afterAll(async () => {
    await closeAllBrowsers();
    await stopTestServer(server);
  });

  it.each([
    ['chatgpt-like-light', 'webkit', REPRESENTATIVE_DEVICES['standard-phone']],
    ['claude-like-light', 'webkit', REPRESENTATIVE_DEVICES['standard-phone']],
    ['gemini-like-light', 'chromium', STANDARD_PHONES.find((device) => device.name === 'Pixel 7')!],
  ] as const)('opens the terminal in %s without focusing input until a tap', async (skin, engine, device) => {
    const context = await createDeviceContext(device, engine);
    const workingDir = await mkdtemp(join(tmpdir(), 'codeman-terminal-focus-'));
    let sessionId: string | undefined;
    try {
      const response = await context.request.post(`${baseUrl}/api/sessions`, {
        data: { mode: 'claude', name: 'Terminal focus fixture', workingDir },
      });
      expect(response.ok()).toBe(true);
      sessionId = (await response.json()).data.session.id;
      const profile = await context.request.put(`${baseUrl}/api/settings/preferences`, {
        data: { settings: { skin, language: 'en' } },
      });
      expect(profile.ok()).toBe(true);

      const page = await context.newPage();
      await page.emulateMedia({ colorScheme: 'light' });
      await page.route('**/sw.js*', (route) => route.abort());
      await page.route('**/api/sessions/*/interactive', (route) => route.fulfill({ json: { success: true } }));
      await page.goto(`${baseUrl}/#session=${sessionId}`, { waitUntil: 'domcontentloaded' });
      await page.locator('#readingPaneTerminal').tap();
      await page.locator('#readingPaneReturn').waitFor();
      const inputFocused = () => page.evaluate(() => (window as any).app._isMobileTerminalInputFocused());
      expect(await inputFocused()).toBe(false);

      const prompt = await page.evaluate(async () => {
        const terminal = (window as any).app.terminal;
        terminal.reset();
        await new Promise<void>((resolve) => terminal.write('❯ ', resolve));
        const screen = terminal.element.querySelector('.xterm-screen').getBoundingClientRect();
        const cell = terminal._core._renderService.dimensions.css.cell;
        return { x: screen.left + 2.5 * cell.width, y: screen.top + 0.5 * cell.height };
      });
      await page.touchscreen.tap(prompt.x, prompt.y);
      await expect.poll(inputFocused).toBe(true);
    } finally {
      if (sessionId) await context.request.delete(`${baseUrl}/api/sessions/${sessionId}`);
      await context.close();
      await rm(workingDir, { recursive: true, force: true });
    }
  });

  it('keeps the conversation draft while the upstream chat composer takes over', async () => {
    const context = await (await getBrowser()).newContext({ viewport: { width: 1440, height: 900 } });
    const workDir = await mkdtemp(join(tmpdir(), 'codeman-chat-switch-'));
    let sessionId: string | undefined;
    try {
      const response = await context.request.post(`${baseUrl}/api/sessions`, {
        data: { mode: 'claude', name: 'Chat switch fixture', workingDir: workDir },
      });
      expect(response.ok()).toBe(true);
      sessionId = (await response.json()).data.session.id;
      await context.request.put(`${baseUrl}/api/settings/preferences`, {
        data: { settings: { skin: 'claude-like-light', chatViewDefault: false, showChatViewSwitch: true } },
      });
      const page = await context.newPage();
      await page.route('**/sw.js*', (route) => route.abort());
      await page.route('**/api/sessions/*/interactive', (route) => route.fulfill({ json: { success: true } }));
      await page.goto(`${baseUrl}/#session=${sessionId}`, { waitUntil: 'domcontentloaded' });
      const reading = page.locator('#readingPane');
      const draft = reading.locator('#readingPaneInput');
      await draft.fill('Draft in the conversation view');
      await page.getByRole('button', { name: 'Chat', exact: true }).click();
      await page.locator('.chat-view-input').waitFor();
      await reading.waitFor({ state: 'hidden' });

      await page.locator('.chat-view-toggle').getByRole('button', { name: 'Terminal', exact: true }).click();
      await reading.waitFor();
      expect(await draft.inputValue()).toBe('Draft in the conversation view');
      expect(await page.locator('.chat-view-input').isVisible()).toBe(false);
    } finally {
      if (sessionId) await context.request.delete(`${baseUrl}/api/sessions/${sessionId}`);
      await context.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it('shows full live activity and localized working status in the ChatGPT, Claude and Gemini skins', async () => {
    const context = await (await getBrowser()).newContext({ viewport: { width: 1440, height: 900 } });
    const workDir = await mkdtemp(join(tmpdir(), 'codeman-activity-locale-'));
    let sessionId: string | undefined;
    try {
      const response = await context.request.post(`${baseUrl}/api/sessions`, { data: {
        mode: 'codex', name: 'Conversation activity fixture', workingDir: workDir,
      } });
      expect(response.ok()).toBe(true);
      sessionId = (await response.json()).data.session.id;
      await context.request.put(`${baseUrl}/api/settings/preferences`, { data: { settings: { skin: 'chatgpt-like-light', language: 'pt-BR' } } });
      const page = await context.newPage();
      await page.route('**/sw.js*', (route) => route.abort());
      await page.route('**/api/sessions/*/interactive', (route) => route.fulfill({ json: { success: true } }));
      await page.route('**/last-response?*', (route) => route.fulfill({ json: { data: { messages: [{ role: 'assistant', text: 'Fixture response' }] } } }));
      await page.goto(`${baseUrl}/#session=${sessionId}`, { waitUntil: 'domcontentloaded' });
      await page.locator('body.app-loaded').waitFor();
      await page.locator('#readingPane:not([hidden])').waitFor();
      await page.evaluate(async (id) => {
        const app = (window as any).app;
        app.sessions.get(id).status = 'busy';
        app.terminal.reset();
        const lines = Array.from({ length: 60 }, (_, i) => `Command progress ${i + 1}`);
        await new Promise<void>((resolve) => app.terminal.write([...lines, '• Working (24s • esc to interrupt)', '', '› '].join('\r\n'), resolve));
        app._readingPaneLiveOpen = true;
      }, sessionId);
      for (const skin of ['chatgpt-like-light', 'claude-like-dark', 'gemini-like-light']) {
        await page.evaluate((skin) => { document.documentElement.dataset.skin = skin; }, skin);
        for (const language of ['pt-BR', 'en']) {
          await page.evaluate((language) => {
            (window as any).CodemanI18n.configure({ language });
            (window as any).app._renderReadingPaneChrome();
          }, language);
          const label = page.locator('#readingPaneBody .rp-activity-text');
          await label.waitFor();
          expect(await label.textContent()).toContain(language === 'pt-BR' ? 'Trabalhando…' : 'Working');
          expect(await label.textContent()).toContain(language === 'pt-BR' ? 'Esc para interromper' : 'esc to interrupt');
          const live = page.locator('#readingPaneBody .rp-live-screen');
          expect(await live.isVisible()).toBe(true);
          expect(await live.textContent()).toContain('Command progress 1');
          expect(await live.textContent()).toContain('Command progress 60');
        }
      }
    } finally {
      if (sessionId) await context.request.delete(`${baseUrl}/api/sessions/${sessionId}`);
      await context.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it('carries a clipped Codex work indicator from the server to conversation and home', async () => {
    const context = await (await getBrowser()).newContext({ viewport: { width: 1440, height: 900 } });
    const workDir = await mkdtemp(join(tmpdir(), 'codeman-clipped-work-'));
    let sessionId: string | undefined;
    let session: any;
    let originalMux: any;
    let originalMuxSession: any;
    try {
      const response = await context.request.post(`${baseUrl}/api/sessions`, { data: {
        mode: 'codex', name: 'Clipped work indicator fixture', workingDir: workDir,
      } });
      expect(response.ok()).toBe(true);
      sessionId = (await response.json()).data.session.id;
      await context.request.put(`${baseUrl}/api/settings/preferences`, { data: { settings: { skin: 'chatgpt-like-light', language: 'pt-BR' } } });
      const page = await context.newPage();
      await page.route('**/sw.js*', (route) => route.abort());
      await page.route('**/api/sessions/*/interactive', (route) => route.fulfill({ json: { success: true } }));
      await page.route('**/last-response?*', (route) => route.fulfill({ json: { data: { messages: [{ role: 'assistant', text: 'Fixture response' }] } } }));
      await page.goto(`${baseUrl}/#session=${sessionId}`, { waitUntil: 'domcontentloaded' });
      await page.locator('body.app-loaded').waitFor();
      await page.locator('#readingPane:not([hidden])').waitFor();

      // Feed the real Session detector; do not set the browser's working state by hand.
      session = (server as any).sessions.get(sessionId);
      originalMux = session._mux;
      originalMuxSession = session._muxSession;
      const rule = '─'.repeat(44);
      const title = 'Checking post-restart session fields (11m 0…';
      const frame = [title, '  └ Tip: Use ^x p to open presets.', '', rule, '› Ask Codex to do anything', rule, '  GPT-6.1-Sol high · ~/project'].join('\n');
      session._mux = { capturePaneText: () => frame, isAvailable: () => true };
      session._muxSession = { muxName: 'fixture-clipped', sessionId, createdAt: Date.now() };
      for (let i = 0; i < 3; i++) {
        session._handleTerminalOutput('\x1b[2J\x1b[H' + frame.replace(/\n/g, '\r\n'));
        session._detectInteractiveActivity('›');
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
      await page.waitForTimeout(5000);
      expect(session.status).toBe('busy');
      const activity = page.locator('#readingPaneBody .rp-activity-text');
      await activity.waitFor();
      expect(await activity.textContent()).toContain('Trabalhando');
      expect(await activity.textContent()).toContain('11m 0…');
      await page.evaluate(() => (window as any).app.goHome());
      const row = page.locator(`.home-sessions-row[data-hs-session="${sessionId}"]`);
      await row.waitFor();
      expect(await row.evaluate((el) => el.classList.contains('home-sessions-row--working'))).toBe(true);
      expect(await page.locator(`.session-tab[data-id="${sessionId}"]`).evaluate((el) => el.classList.contains('tab-working'))).toBe(true);
    } finally {
      if (session) { session._mux = originalMux; session._muxSession = originalMuxSession; }
      if (sessionId) await context.request.delete(`${baseUrl}/api/sessions/${sessionId}`);
      await context.close();
      await rm(workDir, { recursive: true, force: true });
    }
  }, 60000);

  it.each([390, 1440])('renders saved Codex question replies as readable bubbles at %ipx', async (width) => {
    const context = await (await getBrowser()).newContext({ viewport: { width, height: 820 } });
    const workingDir = await mkdtemp(join(tmpdir(), 'codeman-codex-replies-'));
    let sessionId: string | undefined;
    try {
      const session = await context.request.post(`${baseUrl}/api/sessions`, {
        data: { mode: 'codex', name: 'Codex question replies', workingDir },
      });
      const result = await session.json();
      expect(session.ok(), result.error).toBe(true);
      sessionId = result.data.session.id;
      const questions = [
        { question: 'Onde devo avisar?', answer: 'Pode responder por aqui.', questionItemId: 'call_fixture' },
        { question: 'Qual texto devo usar?', answer: 'Confirmado.\n<b>Até amanhã!</b>', questionItemId: 'call_fixture_2' },
      ];
      await context.request.put(`${baseUrl}/api/settings/preferences`, {
        data: { settings: { skin: 'chatgpt-like-light', language: 'pt-BR' } },
      });
      const page = await context.newPage();
      await page.route('**/api/sessions/*/interactive', (route) => route.fulfill({ json: { success: true } }));
      await page.route('**/sw.js*', (route) => route.abort());
      await page.route(
        (url) => url.pathname === `/api/sessions/${sessionId}/last-response`,
        (route) => route.fulfill({ json: { data: { messages: [
          { role: 'user', text: `<send_user_message_question_reply>\n${JSON.stringify(questions)}\n</send_user_message_question_reply>` },
        ] } } })
      );
      await page.goto(`${baseUrl}/#session=${sessionId}`, { waitUntil: 'domcontentloaded' });

      const reply = page.locator('#readingPaneBody .reading-pane-bubble--replies');
      await reply.waitFor();
      expect(await reply.locator('.rp-reply-question').allTextContents()).toEqual(questions.map(({ question }) => question));
      expect(await reply.locator(':scope > div > div:last-child').allTextContents()).toEqual(questions.map(({ answer }) => answer));
      expect(await reply.locator('b').count()).toBe(0);
      expect(await reply.textContent()).not.toMatch(/call_fixture|send_user_message/);
      expect(await reply.evaluate((node) => node.getBoundingClientRect().right)).toBeLessThanOrEqual(width);
    } finally {
      if (sessionId) await context.request.delete(`${baseUrl}/api/sessions/${sessionId}`);
      await context.close();
      await rm(workingDir, { recursive: true, force: true });
    }
  });

  it('attaches images and TXT, INI and Markdown through the mobile conversation picker', async () => {
    const context = await createDeviceContext(REPRESENTATIVE_DEVICES['standard-phone'], 'webkit');
    const workDir = await mkdtemp(join(tmpdir(), 'codeman-mobile-upload-'));
    let sessionId: string | undefined;
    try {
      const session = await context.request.post(`${baseUrl}/api/sessions`, {
        data: { mode: 'claude', name: 'Attachment picker test', workingDir: workDir },
      });
      expect(session.ok()).toBe(true);
      sessionId = (await session.json()).data.session.id;
      const profile = await context.request.put(`${baseUrl}/api/settings/preferences`, {
        data: { settings: { skin: 'chatgpt-like-light', language: 'en' } },
      });
      expect(profile.ok()).toBe(true);
      const page = await context.newPage();
      await page.route('**/api/sessions/*/interactive', (route) => route.fulfill({ json: { success: true } }));
      await page.route('**/sw.js*', (route) => route.abort());
      await page.goto(`${baseUrl}/#session=${sessionId}`, { waitUntil: 'domcontentloaded' });
      const chooser = page.waitForEvent('filechooser');
      await page.locator('#readingPaneAttach').click();
      const picker = await chooser;
      expect(await picker.element().getAttribute('accept')).toContain('.ini');
      await picker.setFiles([
        { name: 'config.ini', mimeType: 'application/octet-stream', buffer: Buffer.from('[Rótulo]\r\nNome=João\r\n', 'latin1') },
        { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('\ufeffOlá\r\n', 'utf16le') },
        { name: 'context.md', mimeType: 'text/markdown', buffer: Buffer.from('# Contexto\n') },
        { name: 'sample.png', mimeType: 'image/png', buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGP4DwQACfsD/fteaysAAAAASUVORK5CYII=', 'base64') },
      ]);
      for (const name of ['config.ini', 'notes.txt', 'context.md', 'sample.png']) {
        await page.locator('#readingPaneAttachments').getByText(name, { exact: true }).waitFor();
      }
      const uploads = join(workDir, '.codeman-uploads');
      const files = await readdir(uploads);
      const config = files.find((file) => file.endsWith('-config.ini'))!;
      expect(await readFile(join(uploads, config), 'utf8')).toBe('[Rótulo]\r\nNome=João\r\n');
    } finally {
      if (sessionId) await context.request.delete(`${baseUrl}/api/sessions/${sessionId}`);
      await context.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it('shows the jump arrow next to Terminal on desktop when reading earlier messages', async () => {
    const context = await (await getBrowser()).newContext({ viewport: { width: 1365, height: 820 } });
    const workDir = await mkdtemp(join(tmpdir(), 'codeman-desktop-conversation-'));
    let sessionId: string | undefined;
    try {
      const session = await context.request.post(`${baseUrl}/api/sessions`, {
        data: { mode: 'claude', name: 'w1-desktop: Desktop conversation scroll test', workingDir: workDir },
      });
      expect(session.ok()).toBe(true);
      sessionId = (await session.json()).data.session.id;
      const profile = await context.request.put(`${baseUrl}/api/settings/preferences`, {
        data: { settings: { skin: 'chatgpt-like-light', language: 'en' } },
      });
      expect(profile.ok()).toBe(true);
      const page = await context.newPage();
      const messages = Array.from({ length: 40 }, (_, index) => ({
        role: index % 2 === 0 ? 'user' : 'assistant',
        text: `Desktop conversation message ${index + 1}`,
      }));
      await page.route(
        (url) => url.pathname === `/api/sessions/${sessionId}/last-response`,
        (route) => route.fulfill({ json: { success: true, data: { messages } } })
      );
      await page.route('**/api/sessions/*/interactive', (route) => route.fulfill({ json: { success: true } }));
      await page.route('**/sw.js*', (route) => route.abort());
      await page.goto(`${baseUrl}/#session=${sessionId}`, { waitUntil: 'domcontentloaded' });
      await page.locator('body.app-loaded').waitFor();

      const history = page.locator('#readingPaneBody');
      const jump = page.locator('#readingPaneJump');
      const terminalSwitch = page.locator('#readingPaneTerminal');
      const distanceFromEnd = () => history.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
      await history.getByText('Desktop conversation message 40', { exact: true }).waitFor();
      await page.locator(`.session-tab.active[data-id="${sessionId}"][aria-busy="false"]`).waitFor();
      const heading = page.locator('#activeSessionHeading');
      expect(await heading.isVisible()).toBe(true);
      expect(await heading.textContent()).toBe('Desktop conversation scroll test');
      expect(await heading.locator('.run-mode-dot.claude').isVisible()).toBe(true);
      const headingBounds = (await heading.boundingBox())!;
      const historyBounds = (await history.boundingBox())!;
      expect(headingBounds.y).toBeGreaterThanOrEqual(historyBounds.y);
      expect(headingBounds.width).toBeLessThan(historyBounds.width / 2);
      expect(headingBounds.x + headingBounds.width / 2).toBeCloseTo(historyBounds.x + historyBounds.width / 2, 0);
      expect(headingBounds.height).toBeCloseTo((await terminalSwitch.boundingBox())!.height, 0);
      const actionLayout = await history.locator('.reading-pane-column > .rp-answer-actions').first().evaluate((row) => {
        const buttons = [...row.querySelectorAll('button')];
        const bounds = row.getBoundingClientRect();
        return {
          buttonHeights: buttons.map((button) => button.getBoundingClientRect().height),
          iconHeights: buttons.map((button) => button.querySelector('svg')?.getBoundingClientRect().height),
          distanceFromText: bounds.top - row.previousElementSibling!.getBoundingClientRect().bottom,
          distanceToNextMessage: row.nextElementSibling!.getBoundingClientRect().top - bounds.bottom,
          indent: buttons[0].getBoundingClientRect().left - bounds.left,
        };
      });
      expect(actionLayout.buttonHeights).toEqual([28, 28]);
      expect(actionLayout.iconHeights).toEqual([14, 14]);
      expect(actionLayout.distanceFromText).toBeCloseTo(4, 0);
      expect(actionLayout.distanceToNextMessage).toBeCloseTo(16, 0);
      expect(actionLayout.indent).toBeCloseTo(8, 0);
      const copyInset = await history.locator('.reading-pane-user').first().evaluate((message) => {
        const bubble = message.querySelector('.reading-pane-bubble')!.getBoundingClientRect();
        const copy = message.querySelector('.rp-answer-actions button')!.getBoundingClientRect();
        return bubble.right - copy.right;
      });
      expect(copyInset).toBeCloseTo(8, 0);
      const actionColors = await history.locator('.reading-pane-column > .rp-answer-actions').first().evaluate((row) => {
        const html = document.documentElement;
        const skin = html.dataset.skin!;
        const icons = [...row.querySelectorAll('svg')];
        const iconColors = () => icons.map((icon) => getComputedStyle(icon).stroke);
        const light = iconColors();
        html.dataset.skin = 'chatgpt-like-dark';
        const dark = iconColors();
        html.dataset.skin = skin;
        return { light, dark };
      });
      expect(actionColors).toEqual({
        light: ['rgb(111, 111, 111)', 'rgb(111, 111, 111)'],
        dark: ['rgb(143, 143, 143)', 'rgb(143, 143, 143)'],
      });
      await expect.poll(distanceFromEnd).toBeLessThanOrEqual(1);
      await jump.waitFor({ state: 'hidden' });
      const composer = (await page.locator('#readingPaneEditor').boundingBox())!;
      expect(await page.locator('#readingPaneEditor #readingPaneModel').isVisible()).toBe(true);
      const terminalAlone = (await terminalSwitch.boundingBox())!;
      expect(terminalAlone.x + terminalAlone.width).toBeCloseTo(composer.x + composer.width, 0);
      expect(terminalAlone.y + terminalAlone.height).toBeLessThan(composer.y);
      await history.evaluate((el) => (el.scrollTop = 0));
      await jump.waitFor();
      const arrow = (await jump.boundingBox())!;
      const terminal = (await terminalSwitch.boundingBox())!;
      expect(arrow.x).toBeGreaterThan(terminal.x + terminal.width);
      expect(arrow.x + arrow.width).toBeCloseTo(composer.x + composer.width, 0);
      expect(arrow.y + arrow.height).toBeCloseTo(terminal.y + terminal.height, 0);
      await jump.click();
      await expect.poll(distanceFromEnd).toBeLessThanOrEqual(1);
      await jump.waitFor({ state: 'hidden' });
      await page.evaluate('app.goHome()');
      expect(await heading.isVisible()).toBe(false);
    } finally {
      if (sessionId) await context.request.delete(`${baseUrl}/api/sessions/${sessionId}`);
      await context.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it.each([
    ['claude-like-light', 'webkit'],
    ['chatgpt-like-light', 'webkit'],
    ['chatgpt-like-dark', 'chromium'],
    ['chatgpt-like-dark', 'webkit'],
    ['gemini-like-light', 'webkit'],
    ['gemini-like-dark', 'chromium'],
  ] as const)('keeps the transcript and composer usable in %s on %s', async (skin, engine) => {
    const context = await createDeviceContext(REPRESENTATIVE_DEVICES['standard-phone'], engine);
    const workDir = await mkdtemp(join(tmpdir(), 'codeman-mobile-conversation-'));
    let sessionId: string | undefined;
    try {
      const response = await context.request.post(`${baseUrl}/api/sessions`, {
        data: { mode: 'claude', name: 'Conversation scroll test', workingDir: workDir },
      });
      const result = await response.json();
      expect(result.success).toBe(true);
      sessionId = result.data.session.id;
      const profile = await context.request.put(`${baseUrl}/api/settings/preferences`, {
        data: { settings: { skin, language: 'pt-BR' } },
      });
      expect(profile.ok()).toBe(true);

      const page = await context.newPage();
      await page.emulateMedia({ colorScheme: skin.endsWith('-dark') ? 'dark' : 'light' });
      await setupViewportMock(page);
      const messages = Array.from({ length: 30 }, (_, index) => ({
        role: index % 2 === 0 ? 'user' : 'assistant',
        text: `Mensagem de teste número ${index + 1}`,
      }));
      await page.route(
        (url) => url.pathname === `/api/sessions/${sessionId}/last-response`,
        (route) => route.fulfill({ json: { success: true, data: { messages } } })
      );
      await page.route('**/api/sessions/*/interactive', (route) => route.fulfill({ json: { success: true } }));
      await page.route('**/sw.js*', (route) => route.abort());
      await page.goto(`${baseUrl}/#session=${sessionId}`, { waitUntil: 'domcontentloaded' });
      await page.locator('body.app-loaded').waitFor();

      const history = page.locator('#readingPaneBody');
      const jump = page.getByRole('button', { name: 'Ir para o fim da conversa' });
      const distanceFromEnd = () => history.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);

      await history.getByText('Mensagem de teste número 30', { exact: true }).waitFor();
      expect(await page.locator('html').getAttribute('data-skin')).toBe(skin);
      expect(await page.locator('#activeSessionHeading').textContent()).toBe('Conversation scroll test');
      const headingLayout = await page.evaluate(`(() => {
        const agents = app._readingPaneAgentsHost();
        const card = document.createElement('div');
        card.className = 'rp-agent-card';
        card.textContent = 'Example agent';
        agents.querySelector('.rp-agents-rail--left').append(card);
        agents.hidden = false;
        const cardBounds = card.getBoundingClientRect();
        const name = document.getElementById('activeSessionHeading').getBoundingClientRect();
        const terminal = document.getElementById('readingPaneTerminal').getBoundingClientRect();
        const center = document.getElementById('readingPane').getBoundingClientRect().width / 2;
        card.remove();
        agents.hidden = true;
        return { clearance: name.top - cardBounds.bottom, centerOffset: name.left + name.width / 2 - center,
          nameHeight: name.height, terminalHeight: terminal.height };
      })()`);
      expect(headingLayout.clearance).toBeGreaterThanOrEqual(0);
      expect(headingLayout.centerOffset).toBeCloseTo(0, 0);
      // The name is a label: shorter than the button, which keeps its touch height.
      expect(headingLayout.nameHeight).toBe(26);
      expect(headingLayout.terminalHeight).toBe(44);
      const actions = await history.locator('.reading-pane-column > .rp-answer-actions').first().evaluate((row) => {
        const [copy, play] = [...row.querySelectorAll('button')];
        const bounds = row.getBoundingClientRect();
        return {
          copy: copy.offsetHeight,
          play: play.offsetHeight,
          icon: copy.querySelector('svg')!.getBoundingClientRect().width,
          indent: copy.getBoundingClientRect().left - bounds.left,
          gap: bounds.top - row.previousElementSibling!.getBoundingClientRect().bottom,
        };
      });
      expect(actions).toEqual({ copy: 34, play: 34, icon: 14, indent: 8, gap: 4 });
      if (skin.startsWith('gemini-like')) {
        const pane = page.locator('#readingPane');
        expect(await pane.getAttribute('data-site')).toBe('gemini');
        expect(await pane.evaluate((el) => getComputedStyle(el).backgroundImage)).toContain('radial-gradient');
        const tone = skin.endsWith('-dark') ? 'rgb(28, 34, 51)' : 'rgb(255, 255, 255)';
        expect(await page.locator('#readingPaneEditor').evaluate((el) => getComputedStyle(el).backgroundColor)).toBe(tone);
      }
      if (skin.startsWith('chatgpt-like')) {
        const dark = skin.endsWith('-dark');
        const bubble = history.locator('.reading-pane-bubble').last();
        const colors = await bubble.evaluate((el) => {
          const { backgroundColor, color } = getComputedStyle(el);
          return { backgroundColor, color };
        });
        expect(colors).toEqual(
          dark
            ? { backgroundColor: 'rgb(7, 44, 66)', color: 'rgb(165, 221, 245)' }
            : { backgroundColor: 'rgb(225, 243, 252)', color: 'rgb(12, 99, 137)' }
        );
        const surfaces = await page.locator('#readingPane').evaluate((pane) => ({
          transcript: getComputedStyle(pane).backgroundColor,
          editor: getComputedStyle(pane.querySelector('#readingPaneEditor')!).backgroundColor,
          send: getComputedStyle(pane.querySelector('#readingPaneSend')!).backgroundColor,
        }));
        expect(surfaces).toEqual(
          dark
            ? { transcript: 'rgb(11, 11, 11)', editor: 'rgb(32, 32, 32)', send: 'rgb(53, 181, 237)' }
            : { transcript: 'rgb(248, 248, 248)', editor: 'rgb(255, 255, 255)', send: 'rgb(0, 117, 168)' }
        );
      }
      await expect.poll(distanceFromEnd).toBeLessThanOrEqual(1);
      await jump.waitFor({ state: 'hidden' });
      const lastRow = (await history.locator('.rp-answer-actions:last-child, .rp-live:not([hidden])').last().boundingBox())!;
      const terminalSwitch = (await page.locator('#readingPaneTerminal').boundingBox())!;
      const composerAtEnd = (await page.locator('.reading-pane-composer-box').boundingBox())!;
      expect(composerAtEnd.y - (lastRow.y + lastRow.height)).toBeLessThanOrEqual(12);
      expect(terminalSwitch.y).toBeLessThan(lastRow.y + lastRow.height);
      expect(terminalSwitch.y + terminalSwitch.height).toBeGreaterThan(lastRow.y);

      await history.evaluate((el) => (el.scrollTop = 0));
      await expect.poll(distanceFromEnd).toBeGreaterThan(50);
      await jump.waitFor();
      const buttonBounds = (await jump.boundingBox())!;
      const composerBounds = (await page.locator('.reading-pane-composer-box').boundingBox())!;
      expect(buttonBounds.y + buttonBounds.height).toBeLessThan(composerBounds.y);
      expect(buttonBounds.x + buttonBounds.width).toBeCloseTo(composerBounds.x + composerBounds.width, 0);

      await jump.tap();
      await expect.poll(distanceFromEnd).toBeLessThanOrEqual(1);
      await jump.waitFor({ state: 'hidden' });
      await history.evaluate((el) => (el.scrollTop = 0));
      await jump.waitFor();

      const input = page.locator('#readingPaneInput');
      const preview = page.locator('#readingPaneDraftPreview');
      const editorOptions = page.getByRole('button', { name: 'Opções de digitação' });
      const keyboard = page.getByRole('button', { name: 'Abrir teclado' });
      await preview.tap();
      expect(await preview.evaluate((field: HTMLTextAreaElement) => field.readOnly)).toBe(true);
      expect(await input.isVisible()).toBe(false);
      await editorOptions.tap();
      expect(await page.getByRole('button', { name: 'Expandir editor' }).isVisible()).toBe(true);
      expect(await input.isVisible()).toBe(false);
      await keyboard.tap();
      expect(await preview.isVisible()).toBe(false);
      expect(await input.evaluate((field: HTMLTextAreaElement) => ({
        focused: field === document.activeElement,
        editable: !field.readOnly,
        inputMode: field.inputMode,
      }))).toEqual({ focused: true, editable: true, inputMode: '' });
      const composerSize = () =>
        input.evaluate((textarea: HTMLTextAreaElement) => ({
          lineHeight: parseFloat(getComputedStyle(textarea).lineHeight),
          height: textarea.clientHeight,
          fullHeight: textarea.scrollHeight,
          top: textarea.scrollTop,
          cardHeight: textarea.closest('dialog')!.getBoundingClientRect().height,
          viewportHeight: window.visualViewport!.height,
        }));

      const empty = await composerSize();
      expect(empty.height).toBe(empty.lineHeight);
      expect(empty.cardHeight).toBeLessThanOrEqual(48);
      const model = page.locator('#readingPaneModel');
      await model.waitFor();
      await model.locator('.rp-model-name').evaluate((el) => (el.textContent = 'Claude Sonnet 4.6'));
      const inputBounds = (await input.boundingBox())!;
      const attach = (await page.locator('#readingPaneAttach').boundingBox())!;
      const send = (await page.locator('#readingPaneSend').boundingBox())!;
      const modelBounds = (await model.boundingBox())!;
      const terminalBounds = (await page.locator('#readingPaneTerminal').boundingBox())!;
      expect(attach.x + attach.width).toBeLessThan(inputBounds.x);
      expect(inputBounds.width).toBeGreaterThan(composerBounds.width / 2);
      expect(modelBounds.y + modelBounds.height).toBeLessThan(inputBounds.y);
      expect(modelBounds.x + modelBounds.width).toBeLessThan(terminalBounds.x);
      expect(modelBounds.height).toBeCloseTo(terminalBounds.height, 0);
      expect(attach.y + attach.height / 2).toBeCloseTo(inputBounds.y + inputBounds.height / 2, 0);
      expect(inputBounds.y + inputBounds.height / 2).toBeCloseTo(send.y + send.height / 2, 0);
      await page.keyboard.type('Line one');
      await input.press('End');
      await input.press('Enter');
      expect(await input.inputValue()).toBe('Line one\n');
      expect((await composerSize()).height).toBe(2 * empty.lineHeight);
      await input.fill('Short draft');
      expect((await composerSize()).height).toBe(empty.height);

      const draft = 'Texto longo para o campo de mensagem. '.repeat(50);
      await input.fill(draft);
      const composer = await composerSize();
      expect(composer.height).toBe(2 * composer.lineHeight);
      expect(composer.cardHeight).toBeLessThanOrEqual(60);
      expect(composer.cardHeight).toBeLessThanOrEqual(composer.viewportHeight / 4 + 1);
      expect(composer.fullHeight).toBeGreaterThan(composer.height);
      expect(composer.fullHeight - composer.height - composer.top).toBeLessThanOrEqual(1);
      const terminal = page.getByRole('button', { name: 'Terminal', exact: true });
      await terminal.waitFor();
      expect(await terminal.locator('span').isVisible()).toBe(false);

      await jump.tap();
      await expect.poll(distanceFromEnd).toBeLessThanOrEqual(1);
      await input.focus();
      const laidOutHeight = (await history.boundingBox())!.height;
      expect(await showKeyboardViaMock(page, empty.viewportHeight - 495)).toBe(true);
      expect((await history.boundingBox())!.height).toBeLessThan(laidOutHeight);
      expect((await history.boundingBox())!.height).toBeGreaterThan(150);
      expect(await page.locator('.keyboard-accessory-bar').isVisible()).toBe(false);
      await expect.poll(distanceFromEnd).toBeLessThanOrEqual(1);

      const keyboardComposer = await composerSize();
      expect(keyboardComposer.cardHeight).toBeLessThanOrEqual(keyboardComposer.viewportHeight / 4 + 1);
      expect(keyboardComposer.height).toBe(2 * keyboardComposer.lineHeight);
      expect(keyboardComposer.fullHeight - keyboardComposer.height - keyboardComposer.top).toBeLessThanOrEqual(1);

      const expand = page.getByRole('button', { name: 'Expandir editor' });
      const collapse = page.getByRole('button', { name: 'Recolher editor' });
      const editor = page.locator('#readingPaneEditor');
      const cursor = 64;
      await input.evaluate((textarea, cursor) => textarea.setSelectionRange(cursor, cursor), cursor);
      await editorOptions.tap();
      await expand.tap();
      await collapse.waitFor();
      expect(await editor.evaluate((el) => el.matches(':modal'))).toBe(true);
      expect((await editor.boundingBox())!.height).toBeCloseTo(keyboardComposer.viewportHeight, 0);
      expect(await input.evaluate((textarea: HTMLTextAreaElement) => textarea.selectionStart)).toBe(cursor);
      await input.press('Enter');
      const edited = draft.slice(0, cursor) + '\n' + draft.slice(cursor);
      expect(await input.inputValue()).toBe(edited);

      await collapse.tap();
      await editorOptions.waitFor();
      expect(await editor.evaluate((el) => el.matches(':modal'))).toBe(false);
      expect(await input.inputValue()).toBe(edited);
      await expect.poll(distanceFromEnd).toBeLessThanOrEqual(1);

      await editorOptions.tap();
      await expand.tap();
      await collapse.waitFor();
      await input.press('Escape');
      await editorOptions.waitFor();
      expect(await input.inputValue()).toBe(edited);

      // The keyboard and its accessory UI can leave only about 400 CSS px.
      const keyboardHeight = await page.evaluate(() => window.innerHeight - 398);
      expect(await showKeyboardViaMock(page, keyboardHeight)).toBe(true);
      await expect.poll(async () => (await composerSize()).height).toBe(2 * empty.lineHeight);
      const shortViewport = await composerSize();
      expect(shortViewport.viewportHeight).toBe(398);
      expect(shortViewport.cardHeight).toBeLessThanOrEqual(shortViewport.viewportHeight / 4 + 1);

      const readPosition = await history.evaluate((el) => {
        el.scrollTop = 300;
        return el.scrollTop;
      });
      expect(await hideKeyboardViaMock(page)).toBe(true);
      await expect.poll(() => history.evaluate((el) => el.scrollTop)).toBe(readPosition);
      expect(await input.isVisible()).toBe(false);
      expect(await preview.inputValue()).toBe(edited);
      expect(await editorOptions.isVisible()).toBe(true);
      await editorOptions.tap();
      await expand.tap();
      expect(await editor.evaluate((el) => el.matches(':modal'))).toBe(true);
      expect(await input.inputValue()).toBe(edited);
    } finally {
      if (sessionId) await context.request.delete(`${baseUrl}/api/sessions/${sessionId}`);
      await context.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });
});
