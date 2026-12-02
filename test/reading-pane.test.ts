/**
 * @fileoverview The reading pane (src/web/public/reading-pane.js): the active
 * session's conversation drawn like the ChatGPT / Claude web apps beside the
 * terminal, under the product-inspired skins only.
 *
 * Pins the wiring a static read can prove: the pane and its header button are in
 * the page, the button starts hidden and stays off phones, the script loads after
 * app.js, the SSE map and the session hooks reach it, the skins it answers to are
 * exactly the four product-inspired ones, and model text goes through the
 * sanitizing markdown path while prompts go in as textContent.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';

const PUBLIC = resolve(import.meta.dirname, '../src/web/public');
const read = (name: string) => readFileSync(resolve(PUBLIC, name), 'utf8');
const html = read('index.html');
const source = read('reading-pane.js');
const app = read('app.js');

function loadMixin(skin: string) {
  const proto: Record<string, unknown> = {};
  const context = vm.createContext({
    CodemanApp: { prototype: proto },
    document: { documentElement: { dataset: { skin } } },
    window: { innerWidth: 1440 },
    localStorage: { getItem: () => null },
  });
  vm.runInContext(source, context, { filename: 'reading-pane.js' });
  return proto as { _readingPaneSkin: () => string; _readingPaneEligible: (this: unknown) => boolean };
}

describe('reading pane', () => {
  it('answers to the four product-inspired skins and to no other', () => {
    expect(loadMixin('chatgpt-like-light')._readingPaneSkin()).toBe('chatgpt');
    expect(loadMixin('chatgpt-like-dark')._readingPaneSkin()).toBe('chatgpt');
    expect(loadMixin('claude-like-light')._readingPaneSkin()).toBe('claude');
    expect(loadMixin('claude-like-dark')._readingPaneSkin()).toBe('claude');
    for (const skin of ['daylight-blue', 'og', 'paper-gray', 'rose-pine-dawn', '', 'toString']) {
      expect(loadMixin(skin)._readingPaneSkin()).toBe('');
    }
  });

  it('never shows for a shell session', () => {
    const mixin = loadMixin('claude-like-dark');
    const self = (mode: string) => ({
      ...mixin,
      activeSessionId: 's',
      sessions: new Map([['s', { mode }]]),
    });
    expect(mixin._readingPaneEligible.call(self('claude'))).toBe(true);
    expect(mixin._readingPaneEligible.call(self('shell'))).toBe(false);
  });

  it('is in the page, hidden until a skin asks for it, loaded after app.js', () => {
    expect(html).toMatch(/<aside class="reading-pane" id="readingPane"[^>]*hidden>/);
    expect(html).toContain('class="btn-icon-header btn-reading-pane btn-reading-pane--hidden"');
    expect(html.indexOf('src="reading-pane.js"')).toBeGreaterThan(html.indexOf('src="app.js"'));
    expect(read('mobile.css')).toContain('.btn-icon-header.btn-reading-pane,');
  });

  it('is fed by the transcript events, turn ends and session switches', () => {
    expect(app).toContain("[SSE_EVENTS.TRANSCRIPT_TOOL_START, '_onReadingPaneTranscriptEvent']");
    expect(app).toContain("[SSE_EVENTS.TRANSCRIPT_COMPLETE, '_onReadingPaneTranscriptEvent']");
    expect(app).toContain("[SSE_EVENTS.TRANSCRIPT_TOOL_END, '_onTranscriptToolEnd']");
    expect(app).toContain('this.onReadingPaneSessionEvent?.(data.id)');
    expect(app).toContain('this.onReadingPaneActiveSession?.(sessionId)');
    expect(read('settings-ui.js')).toContain('this.onReadingPaneSessionEvent?.(data.sessionId)');
  });

  it('renders model text only through the sanitizing markdown path', () => {
    expect(source).not.toMatch(/\.innerHTML\s*=/);
    expect(source).toContain('_buildResponseViewerMessage(');
    expect(source).toContain('bubble.textContent = text');
  });

  it('sends a prompt as one mux paste plus Enter', () => {
    expect(source).toContain('JSON.stringify({ input: `${text}\\r`, useMux: true })');
  });
});
