/**
 * @fileoverview The mic keeps a "processing" ring from the end of a recording
 * until its words reach the screen, and the conversation view hides the bottom
 * bar's own mic and attach buttons.
 *
 * Groq dictation saves the clip first and transcribes it afterwards, sometimes
 * much later (the queue retries after a network failure). The recording state
 * ended when the clip was saved, so the mic looked idle while nothing had been
 * typed yet. `_refreshGroqDraftUi()` now keeps `voice-processing` on every mic
 * while a recording of the shown session still waits for its text.
 *
 * Loaded via `vm` with stubbed DOM (no jsdom), like voice-input-target.test.ts.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';

const publicDir = resolve(import.meta.dirname, '../src/web/public');
const voiceSource = readFileSync(resolve(publicDir, 'voice-input.js'), 'utf8');

type Draft = { id: string; sessionId: string; text?: string };
type Voice = {
  _updateButtons: (state: string) => void;
  _refreshGroqDraftUi: () => Promise<void>;
  _groqDraftOwner: () => string | null;
  _groqDraftErrors?: Map<string, string>;
  _voiceProcessing: boolean;
};

function fakeButton() {
  const classes = new Set<string>();
  const attrs = new Map<string, string>();
  return {
    classes,
    attrs,
    title: '',
    classList: { toggle: (name: string, on: boolean) => (on ? classes.add(name) : classes.delete(name)) },
    setAttribute: (k: string, v: string) => attrs.set(k, v),
    removeAttribute: (k: string) => attrs.delete(k),
  };
}

function load(drafts: Draft[]) {
  const buttons = {
    voiceInputBtn: fakeButton(),
    readingPaneMic: fakeButton(),
    voiceInputBtnMobile: fakeButton(),
  };
  const app = { activeSessionId: 'session-a', sessions: new Map(), showToast: () => ({ dismiss() {} }) };
  const context = vm.createContext({
    console,
    setTimeout: () => 0,
    clearTimeout: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
    app,
    localStorage: { getItem: () => null, setItem: () => {} },
    document: {
      getElementById: (id: string) => (buttons as Record<string, unknown>)[id] ?? null,
      querySelector: () => null,
    },
    window: {},
    navigator: {},
    VoiceRecordingStore: { list: async () => drafts },
  });
  vm.runInContext(`${voiceSource}\nglobalThis.__VoiceInput = VoiceInput;`, context);
  const voice = (context as unknown as { __VoiceInput: Voice }).__VoiceInput;
  voice._groqDraftOwner = () => 'owner';
  return { voice, buttons, app };
}

const ringOn = (b: ReturnType<typeof fakeButton>) => b.classes.has('voice-processing');

describe('voice processing ring', () => {
  it('shows while a recording is saved and turns off once its text is gone from the queue', async () => {
    const drafts: Draft[] = [{ id: 'd1', sessionId: 'session-a' }];
    const { voice, buttons } = load(drafts);

    voice._voiceProcessing = true;
    voice._updateButtons('transcribing');
    voice._updateButtons('idle');
    expect(ringOn(buttons.readingPaneMic)).toBe(true);
    expect(ringOn(buttons.voiceInputBtnMobile)).toBe(true);
    expect(buttons.readingPaneMic.attrs.get('aria-busy')).toBe('true');

    // Still queued (no text yet): the ring stays.
    await voice._refreshGroqDraftUi();
    expect(ringOn(buttons.voiceInputBtn)).toBe(true);

    // The text was typed and the draft removed: the ring goes.
    drafts.length = 0;
    await voice._refreshGroqDraftUi();
    expect(ringOn(buttons.readingPaneMic)).toBe(false);
    expect(buttons.readingPaneMic.attrs.has('aria-busy')).toBe(false);
  });

  it('never shows while recording, and ignores other sessions and failed drafts', async () => {
    const { voice, buttons } = load([
      { id: 'other', sessionId: 'session-b' },
      { id: 'failed', sessionId: 'session-a' },
    ]);
    voice._groqDraftErrors = new Map([['failed', 'No speech detected.']]);

    voice._voiceProcessing = true;
    voice._updateButtons('recording');
    expect(ringOn(buttons.readingPaneMic)).toBe(false);

    voice._updateButtons('idle');
    await voice._refreshGroqDraftUi();
    expect(ringOn(buttons.readingPaneMic)).toBe(false);
  });
});

describe('bottom bar under the conversation view', () => {
  const css = readFileSync(resolve(publicDir, 'styles.css'), 'utf8');
  const pane = readFileSync(resolve(publicDir, 'reading-pane.js'), 'utf8');

  it('hides the bar mic and attach buttons while the view is shown', () => {
    expect(pane).toContain("classList.toggle('reading-pane-shown', show)");
    expect(css).toMatch(
      /html\.reading-pane-shown \.toolbar :is\(#voiceInputBtn, #voiceInputBtnMobile, \.btn-attach-mobile-wrap\)\s*\{\s*display: none !important;/
    );
  });
});
