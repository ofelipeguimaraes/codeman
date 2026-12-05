/** Speech playback and voice preferences for the conversation view. */
const READ_ALOUD_KEY = 'codeman:readAloud';
const READ_ALOUD_PATH = '/api/voice/read-aloud';
const READ_ALOUD_PLAY_ICON = 'M11 5 6 9H3v6h3l5 4zM15 9a4 4 0 0 1 0 6m3-9a8.5 8.5 0 0 1 0 12';
const READ_ALOUD_STOP_ICON = 'M6 6h12v12H6z';

/** Prefer sentence breaks, then whitespace. Hard breaks are safe for Unicode code points. */
function* readAloudChunks(text, limit) {
  const characters = Array.from(text.trim());
  let start = 0;
  while (start < characters.length) {
    let end = Math.min(start + limit, characters.length);
    if (end < characters.length) {
      const window = characters.slice(start, end).join('');
      const sentences = Array.from(window.matchAll(/[.!?。！？](?:\s+|(?=[^\x00-\x7F]))/gu));
      const sentence = sentences.at(-1);
      const split = sentence ? sentence.index + sentence[0].length : 0;
      const boundary = split > window.length / 2 ? split : Math.max(window.lastIndexOf(' '), window.lastIndexOf('\n'));
      if (boundary > 0) end = start + Array.from(window.slice(0, boundary)).length;
    }
    const chunk = characters.slice(start, end).join('').trim();
    if (chunk) yield chunk;
    start = end;
  }
}

Object.assign(CodemanApp.prototype, {
  _readAloudConfig() {
    if (this._readAloudPreferences) return this._readAloudPreferences;
    try {
      const config = JSON.parse(localStorage.getItem(READ_ALOUD_KEY));
      if (config) return (this._readAloudPreferences = config);
    } catch {
      // The defaults also work when device storage is unavailable.
    }
    return { provider: 'browser', language: '', voice: '' };
  },

  _storeReadAloudConfig(config) {
    this._readAloudPreferences = config;
    try {
      localStorage.setItem(READ_ALOUD_KEY, JSON.stringify(config));
    } catch {
      // Keep the preference for this page.
    }
    this._stopReadingPaneSpeech();
    this._readingPaneSignature = '';
    this._scheduleReadingPaneLoad(0);
  },

  _seedReadAloudConfig(config) {
    if (!config) return;
    this._readAloudConfig();
    if (!this._readAloudPreferences) this._storeReadAloudConfig(config);
  },

  _readAloudLanguage(config) {
    const ui = window.CodemanI18n?.language || document.documentElement.lang || 'en';
    return config.language || (ui === 'en' ? 'en-US' : ui);
  },

  _readAloudVoices(provider) {
    if (provider === 'browser') {
      return Promise.resolve(
        (window.speechSynthesis?.getVoices() || []).map((voice) => ({
          id: voice.voiceURI,
          language: voice.lang.replaceAll('_', '-'),
          name: voice.name,
          voice,
        }))
      );
    }
    this._edgeVoiceCatalog ||= fetch(`${READ_ALOUD_PATH}/voices`)
      .then(async (response) => {
        if (!response.ok) throw new Error('Edge voices unavailable');
        return (await response.json()).data;
      })
      .catch((error) => {
        this._edgeVoiceCatalog = null;
        throw error;
      });
    return this._edgeVoiceCatalog;
  },

  _openReadAloudSettings() {
    const config = this._readAloudConfig();
    const provider = document.getElementById('readAloudProvider');
    const language = document.getElementById('readAloudLanguage');
    const voice = document.getElementById('readAloudVoice');
    if (!provider || !language || !voice) return;
    provider.value = config.provider;
    provider.onchange = () => this._renderReadAloudChoices(language.value, '');
    language.onchange = () => this._renderReadAloudChoices(language.value, '');
    if (!this._readAloudVoicesListener && window.speechSynthesis) {
      this._readAloudVoicesListener = () => {
        if (provider.value === 'browser' && provider.closest('#appSettingsModal')?.classList.contains('active')) {
          this._renderReadAloudChoices(language.value, voice.value);
        }
      };
      window.speechSynthesis.addEventListener('voiceschanged', this._readAloudVoicesListener);
    }
    this._renderReadAloudChoices(config.language, config.voice);
  },

  async _renderReadAloudChoices(selectedLanguage, selectedVoice) {
    const revision = (this._readAloudChoicesRevision || 0) + 1;
    this._readAloudChoicesRevision = revision;
    const provider = document.getElementById('readAloudProvider').value;
    const language = document.getElementById('readAloudLanguage');
    const voice = document.getElementById('readAloudVoice');
    const status = document.getElementById('readAloudVoiceStatus');
    const describe = new Intl.DisplayNames([window.CodemanI18n?.language || 'en'], { type: 'language' });
    const languageName = (code) => {
      try {
        return describe.of(code) || code;
      } catch {
        return code;
      }
    };
    const defaultLanguage = new Option('Use interface language', '');
    const defaultVoice = new Option('Default voice', '');
    language.replaceChildren(
      defaultLanguage,
      ...(selectedLanguage ? [new Option(languageName(selectedLanguage), selectedLanguage)] : [])
    );
    voice.replaceChildren(defaultVoice, ...(selectedVoice ? [new Option(selectedVoice, selectedVoice)] : []));
    language.value = selectedLanguage;
    voice.value = selectedVoice;
    language.disabled = voice.disabled = true;
    status.textContent = provider === 'edge' ? 'Loading voices…' : '';
    if (provider === 'off') return;

    try {
      const voices = await this._readAloudVoices(provider);
      if (revision !== this._readAloudChoicesRevision) return;
      const languages = [...new Set(voices.map((item) => item.language).filter(Boolean))];
      if (selectedLanguage && !languages.includes(selectedLanguage)) languages.push(selectedLanguage);
      const options = languages.map((code) => new Option(languageName(code), code));
      options.sort((a, b) => a.text.localeCompare(b.text));
      language.replaceChildren(defaultLanguage, ...options);
      language.value = selectedLanguage;
      const locale = this._readAloudLanguage({ language: selectedLanguage });
      const matching = voices.filter((item) => item.language === locale);
      matching.sort((a, b) => a.name.localeCompare(b.name));
      voice.replaceChildren(defaultVoice, ...matching.map((item) => new Option(item.name, item.id)));
      voice.value = matching.some((item) => item.id === selectedVoice) ? selectedVoice : '';
      language.disabled = !languages.length;
      voice.disabled = !matching.length;
      status.textContent = !voices.length
        ? 'No voices available'
        : !matching.length
          ? 'No voices for this language'
          : '';
    } catch {
      if (revision === this._readAloudChoicesRevision) status.textContent = 'Could not load voices';
    }
  },

  _saveReadAloudSettings() {
    const config = {
      provider: document.getElementById('readAloudProvider').value,
      language: document.getElementById('readAloudLanguage').value,
      voice: document.getElementById('readAloudVoice').value,
    };
    if (JSON.stringify(config) !== JSON.stringify(this._readAloudConfig())) this._storeReadAloudConfig(config);
    return config;
  },

  _buildReadAloudButton(answer) {
    const { provider } = this._readAloudConfig();
    if (provider === 'off' || (provider === 'browser' && !window.speechSynthesis)) return null;
    const button = this._readingPaneActionButton('Read aloud', READ_ALOUD_PLAY_ICON);
    button.dataset.readAloud = answer.key;
    this._setReadAloudButtonState(button);
    button.addEventListener('click', () => this._toggleReadingPaneSpeech(answer));
    return button;
  },

  _setReadAloudButtonState(button) {
    const playing = this._readingPaneSpeech?.key === button.dataset.readAloud;
    const label = this._rpT(playing ? 'Stop reading' : 'Read aloud');
    button.title = label;
    button.setAttribute('aria-label', label);
    button.classList.toggle('rp-reading', playing);
    button.querySelector('path').setAttribute('d', playing ? READ_ALOUD_STOP_ICON : READ_ALOUD_PLAY_ICON);
  },

  _updateReadAloudButtons() {
    document
      .querySelectorAll('#readingPaneBody [data-read-aloud]')
      .forEach((button) => this._setReadAloudButtonState(button));
  },

  _stopReadingPaneSpeech() {
    const playback = this._readingPaneSpeech;
    if (!playback) return;
    this._readingPaneSpeech = null;
    playback.controller.abort();
    if (playback.context) void playback.context.close().catch(() => {});
    if (playback.provider === 'browser') window.speechSynthesis.cancel();
    this._updateReadAloudButtons();
  },

  _readAloudText(parts) {
    const template = document.createElement('template');
    // Use the same sanitized Markdown renderer as the transcript itself.
    template.innerHTML = this._renderMarkdown(parts.join('\n\n'));
    template.content.querySelectorAll('button').forEach((element) => element.remove());
    template.content.querySelectorAll('br').forEach((element) => element.replaceWith('\n'));
    template.content
      .querySelectorAll('p, h1, h2, h3, h4, h5, h6, li, blockquote, pre, tr, td, th')
      .forEach((element) => element.append('\n'));
    return template.content.textContent.trim();
  },

  async _toggleReadingPaneSpeech(answer) {
    const wasPlaying = this._readingPaneSpeech?.key === answer.key;
    this._stopReadingPaneSpeech();
    if (wasPlaying) return;
    const config = this._readAloudConfig();
    const playback = { key: answer.key, controller: new AbortController(), provider: config.provider };
    this._readingPaneSpeech = playback;
    this._updateReadAloudButtons();
    try {
      if (config.provider === 'edge') {
        const Audio = window.AudioContext || window.webkitAudioContext;
        playback.context = new Audio();
        // Unlock audio while handling the click, before waiting for Microsoft.
        await playback.context.resume();
      }
      const text = this._readAloudText(answer.parts);
      if (!text || playback.controller.signal.aborted) return;
      const voices = await this._readAloudVoices(config.provider);
      if (playback.controller.signal.aborted) return;
      const language = this._readAloudLanguage(config);
      const matching = voices.filter((item) => item.language === language);
      const voice = matching.find((item) => item.id === config.voice) || matching[0];
      if (config.provider === 'edge') {
        if (!voice) {
          this.showToast(this._rpT('No voices for this language'), 'error');
          return;
        }
        await this._playEdgeReading(text, voice.id, playback);
      } else {
        await this._playBrowserReading(text, voice?.voice, language, playback.controller.signal);
      }
    } catch {
      if (!playback.controller.signal.aborted) this.showToast(this._rpT('Could not read the response aloud'), 'error');
    } finally {
      if (this._readingPaneSpeech === playback) this._stopReadingPaneSpeech();
    }
  },

  async _playBrowserReading(text, voice, language, signal) {
    for (const chunk of readAloudChunks(text, 200)) {
      if (signal.aborted) return;
      await new Promise((resolve, reject) => {
        const utterance = new SpeechSynthesisUtterance(chunk);
        utterance.lang = language;
        if (voice) utterance.voice = voice;
        const done = () => {
          signal.removeEventListener('abort', done);
          resolve();
        };
        signal.addEventListener('abort', done, { once: true });
        utterance.onend = done;
        utterance.onerror = () => {
          signal.removeEventListener('abort', done);
          reject(new Error('Browser speech failed'));
        };
        window.speechSynthesis.speak(utterance);
      });
    }
  },

  async _playEdgeReading(text, voice, { context, controller: { signal } }) {
    for (const chunk of readAloudChunks(text, 1800)) {
      const response = await fetch(`${READ_ALOUD_PATH}/synthesize`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: chunk, voice }),
        signal,
      });
      if (!response.ok) throw new Error('Speech synthesis failed');
      const buffer = await context.decodeAudioData(await response.arrayBuffer());
      if (signal.aborted) return;
      await new Promise((resolve) => {
        const source = context.createBufferSource();
        source.buffer = buffer;
        source.connect(context.destination);
        const done = () => {
          signal.removeEventListener('abort', done);
          source.disconnect();
          resolve();
        };
        signal.addEventListener('abort', done, { once: true });
        source.onended = done;
        source.start();
      });
    }
  },
});
