/** Speech playback and voice preferences for the conversation view. */
const READ_ALOUD_KEY = 'codeman:readAloud';
const READ_ALOUD_PATH = '/api/voice/read-aloud';
const READ_ALOUD_XAI_PATH = `${READ_ALOUD_PATH}/xai`;
const READ_ALOUD_PLAY_ICON = 'M5 3.5 20 12 5 20.5z';
const READ_ALOUD_RATES = [0.75, 1, 1.25, 1.5, 1.75, 2];
const READ_ALOUD_SKIP = 15;
// Speech synthesis exposes character boundaries, but neither a duration nor a seek API.
const READ_ALOUD_CHARS_PER_SECOND = 15;
const READ_ALOUD_ACTION = {
  loading: 'Cancel audio loading',
  playing: 'Pause reading',
  paused: 'Resume reading',
};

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

function formatReadAloudTime(position) {
  const seconds = Math.floor(position);
  return [Math.floor(seconds / 60), seconds % 60].map((part) => String(part).padStart(2, '0')).join(':');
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
      return (window.speechSynthesis?.getVoices() || []).map((voice) => ({
        id: voice.voiceURI,
        language: voice.lang.replaceAll('_', '-'),
        name: voice.name,
        voice,
      }));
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
    this._xaiReadAloudCatalog = null;
    this._setReadAloudXaiKeyControls(false, '');
    const key = document.getElementById('readAloudXaiKey');
    const save = document.getElementById('readAloudXaiSaveKey');
    key.value = '';
    save.disabled = true;
    key.oninput = () => {
      save.disabled = !key.value.trim() || this._savingReadAloudXaiKey;
    };
    save.onclick = () => this._saveReadAloudXaiKey();
    document.getElementById('readAloudXaiRemoveKey').onclick = () => this._saveReadAloudXaiKey(true);
    provider.onchange = () => this._renderReadAloudChoices(language.value, '');
    language.onchange = () => this._renderReadAloudChoices(language.value, provider.value === 'xai' ? voice.value : '');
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

  _setReadAloudXaiKeyControls(configured, message) {
    document.getElementById('readAloudXaiRemoveKey').hidden = !configured;
    document.getElementById('readAloudXaiKeyStatus').textContent = this._rpT(message);
  },

  _readAloudXaiError(status, fallback) {
    if (status === 422) return 'xAI rejected the API key.';
    if (status === 429) return 'xAI rate limit reached. Try again shortly.';
    if (status === 409) return 'Add an xAI API key in Read aloud settings.';
    return fallback;
  },

  async _saveReadAloudXaiKey(remove = false) {
    if (this._savingReadAloudXaiKey) return false;
    const input = document.getElementById('readAloudXaiKey');
    if (!input || (!remove && !input.value.trim())) return true;
    const save = document.getElementById('readAloudXaiSaveKey');
    const removeButton = document.getElementById('readAloudXaiRemoveKey');
    this._savingReadAloudXaiKey = input.disabled = save.disabled = removeButton.disabled = true;
    try {
      const response = await this._apiPut(`${READ_ALOUD_XAI_PATH}/key`, { apiKey: remove ? null : input.value.trim() });
      if (!response?.ok) {
        this.showToast(
          this._rpT(this._readAloudXaiError(response?.status, 'Could not save the xAI API key.')),
          'error'
        );
        return false;
      }
      const { data } = await response.json();
      input.value = '';
      this._xaiReadAloudCatalog = Promise.resolve(data);
      const language = document.getElementById('readAloudLanguage').value;
      const voice = document.getElementById('readAloudVoice').value;
      await this._renderReadAloudChoices(language, voice);
      return true;
    } catch {
      this.showToast(this._rpT('Could not save the xAI API key.'), 'error');
      return false;
    } finally {
      this._savingReadAloudXaiKey = input.disabled = removeButton.disabled = false;
      save.disabled = !input.value.trim();
    }
  },

  async _renderReadAloudChoices(selectedLanguage, selectedVoice) {
    const revision = (this._readAloudChoicesRevision || 0) + 1;
    this._readAloudChoicesRevision = revision;
    const provider = document.getElementById('readAloudProvider').value;
    const language = document.getElementById('readAloudLanguage');
    const voice = document.getElementById('readAloudVoice');
    const status = document.getElementById('readAloudVoiceStatus');
    const isXai = provider === 'xai';
    document.getElementById('readAloudXaiSettings').hidden = !isXai;
    const describe = new Intl.DisplayNames([window.CodemanI18n?.language || 'en'], { type: 'language' });
    const languageName = (code) => {
      if (code === 'auto') return this._rpT('Detect language automatically');
      try {
        return describe.of(code) || code;
      } catch {
        return code;
      }
    };
    const defaultLanguage = new Option(this._rpT('Use interface language'), '');
    const defaultVoice = new Option(this._rpT('Default voice'), '');
    language.replaceChildren(
      defaultLanguage,
      ...(selectedLanguage ? [new Option(languageName(selectedLanguage), selectedLanguage)] : [])
    );
    voice.replaceChildren(defaultVoice, ...(selectedVoice ? [new Option(selectedVoice, selectedVoice)] : []));
    language.value = selectedLanguage;
    voice.value = selectedVoice;
    language.disabled = voice.disabled = true;
    status.textContent = provider === 'edge' || isXai ? this._rpT('Loading voices…') : '';
    if (provider === 'off') return;

    try {
      let catalog;
      if (isXai) {
        this._xaiReadAloudCatalog ||= this._api(`${READ_ALOUD_XAI_PATH}/voices`).then(async (response) => {
          if (!response?.ok) throw new Error(this._readAloudXaiError(response?.status, 'Could not load voices'));
          return (await response.json()).data;
        });
        catalog = await this._xaiReadAloudCatalog;
      }
      const voices = catalog?.voices ?? (await this._readAloudVoices(provider));
      if (revision !== this._readAloudChoicesRevision) return;
      const languages = catalog
        ? ['auto', ...catalog.languages]
        : [...new Set(voices.map((item) => item.language).filter(Boolean))];
      if (selectedLanguage && !languages.includes(selectedLanguage)) languages.push(selectedLanguage);
      const options = languages.map((code) => new Option(languageName(code), code));
      options.sort((a, b) => a.text.localeCompare(b.text));
      language.replaceChildren(defaultLanguage, ...options);
      language.value = selectedLanguage;
      const locale = this._readAloudLanguage({ language: selectedLanguage });
      const matching = isXai ? [...voices] : voices.filter((item) => item.language === locale);
      matching.sort((a, b) => a.name.localeCompare(b.name));
      voice.replaceChildren(defaultVoice, ...matching.map((item) => new Option(item.name, item.id)));
      voice.value = matching.some((item) => item.id === selectedVoice) ? selectedVoice : '';
      if (isXai && !matching.length && selectedVoice) {
        voice.add(new Option(selectedVoice, selectedVoice));
        voice.value = selectedVoice;
      }
      language.disabled = !languages.length;
      voice.disabled = !matching.length;
      status.textContent = this._rpT(
        !voices.length && catalog?.configured !== false
          ? 'No voices available'
          : voices.length && !matching.length
            ? 'No voices for this language'
            : ''
      );
      if (catalog) {
        this._setReadAloudXaiKeyControls(
          catalog.configured,
          catalog.configured ? 'API key saved' : 'Add an xAI API key to load voices.'
        );
      }
    } catch (error) {
      if (revision !== this._readAloudChoicesRevision) return;
      if (isXai) {
        this._xaiReadAloudCatalog = null;
        this._setReadAloudXaiKeyControls(true, '');
      }
      status.textContent = this._rpT(isXai ? error.message : 'Could not load voices');
    }
  },

  _readAloudSettingsForm() {
    return {
      provider: document.getElementById('readAloudProvider').value,
      language: document.getElementById('readAloudLanguage').value,
      voice: document.getElementById('readAloudVoice').value,
    };
  },

  _saveReadAloudSettings() {
    const config = this._readAloudSettingsForm();
    if (JSON.stringify(config) !== JSON.stringify(this._readAloudConfig())) this._storeReadAloudConfig(config);
    return config;
  },

  _buildReadAloudButton(answer) {
    const { provider } = this._readAloudConfig();
    if (provider === 'off' || (provider === 'browser' && !window.speechSynthesis)) return null;
    const button = this._readingPaneActionButton('Read aloud', READ_ALOUD_PLAY_ICON);
    const icon = button.querySelector('svg');
    const ns = icon.namespaceURI;
    const badge = document.createElementNS(ns, 'g');
    badge.setAttribute('class', 'rp-read-pause');
    const background = document.createElementNS(ns, 'circle');
    background.setAttribute('cx', '18');
    background.setAttribute('cy', '18');
    background.setAttribute('r', '6');
    const pause = document.createElementNS(ns, 'path');
    pause.setAttribute('d', 'M16.5 15.5v5m3-5v5');
    badge.append(background, pause);
    icon.appendChild(badge);
    button.dataset.readAloud = answer.key;
    this._setReadAloudButtonState(button);
    button.addEventListener('click', () => this._toggleReadingPaneSpeech(answer));
    return button;
  },

  _setReadAloudButtonState(button) {
    const playback = this._readingPaneSpeech;
    const state = playback?.key === button.dataset.readAloud ? playback.state : 'idle';
    const label = this._rpT(READ_ALOUD_ACTION[state] || 'Read aloud');
    button.title = label;
    button.setAttribute('aria-label', label);
    button.dataset.readAloudState = state;
    button.classList.toggle('voice-processing', state === 'loading');
    if (state === 'loading') button.setAttribute('aria-busy', 'true');
    else button.removeAttribute('aria-busy');
  },

  _initReadAloudPlayer() {
    const player = document.getElementById('readingPanePlayer');
    if (!player) return;
    this._readAloudPlayer = player;
    this._readAloudTimer = player.querySelector('[data-player-time]');
    player.addEventListener('click', (event) => {
      const action = event.target.closest('button')?.dataset.playerAction;
      const playback = this._readingPaneSpeech;
      if (!playback) return;
      switch (action) {
        case 'toggle':
          this._changeReadingPaneSpeech(playback);
          break;
        case 'speed':
          this._changeReadAloudRate(playback);
          break;
        case 'back':
          this._seekReadAloud(playback, -READ_ALOUD_SKIP);
          break;
        case 'forward':
          this._seekReadAloud(playback, READ_ALOUD_SKIP);
          break;
        case 'close':
          this._stopReadingPaneSpeech();
          break;
      }
    });
  },

  _updateReadAloudControls() {
    document
      .querySelectorAll('#readingPaneBody [data-read-aloud]')
      .forEach((button) => this._setReadAloudButtonState(button));
    const player = this._readAloudPlayer;
    if (!player) return;
    const playback = this._readingPaneSpeech;
    player.hidden = !playback;
    if (!playback) return;
    const { state, rate } = playback;
    const loading = state === 'loading';
    player.dataset.state = state;
    const toggle = player.querySelector('[data-player-action="toggle"]');
    toggle.title = this._rpT(READ_ALOUD_ACTION[state]);
    toggle.setAttribute('aria-label', toggle.title);
    toggle.classList.toggle('voice-processing', loading);
    if (loading) toggle.setAttribute('aria-busy', 'true');
    else toggle.removeAttribute('aria-busy');
    player.querySelector('[data-player-action="back"]').disabled = loading;
    player.querySelector('[data-player-action="forward"]').disabled = loading;
    const speed = player.querySelector('[data-player-action="speed"]');
    speed.textContent = `${rate.toLocaleString(window.CodemanI18n?.language)}×`;
    speed.title = this._rpT('Playback speed {speed}', { speed: speed.textContent });
    speed.setAttribute('aria-label', speed.title);
    this._updateReadAloudTime(playback);
  },

  _updateReadAloudTime(playback) {
    const timer = this._readAloudTimer;
    if (!timer) return;
    const text = formatReadAloudTime(this._readAloudPosition(playback));
    if (timer.textContent !== text) timer.textContent = text;
  },

  _readAloudClock(playback) {
    return playback.context?.currentTime ?? performance.now() / 1000;
  },

  _readAloudPosition(playback) {
    if (playback.startedAt == null) return playback.position;
    const elapsed = this._readAloudClock(playback) - playback.startedAt;
    return Math.min(playback.partEnd, playback.position + elapsed * playback.rate);
  },

  _seekReadAloud(playback, delta) {
    if (playback.state === 'loading') return;
    const position = Math.max(0, this._readAloudPosition(playback) + delta);
    const duration = playback.browser?.duration ?? Infinity;
    playback.position = Math.min(position, duration - 0.01);
    playback.startedAt = null;
    if (playback.context) playback.interrupt?.();
    else this._restartBrowserReading(playback);
    this._updateReadAloudTime(playback);
  },

  _changeReadAloudRate(playback) {
    const next = (READ_ALOUD_RATES.indexOf(playback.rate) + 1) % READ_ALOUD_RATES.length;
    playback.position = this._readAloudPosition(playback);
    if (playback.startedAt != null) playback.startedAt = this._readAloudClock(playback);
    playback.rate = this._readAloudRate = READ_ALOUD_RATES[next];
    if (playback.source) {
      playback.source.playbackRate.value = playback.rate;
    } else if (playback.utterance) {
      this._restartBrowserReading(playback);
    }
    this._updateReadAloudControls();
  },

  _stopReadingPaneSpeech() {
    const playback = this._readingPaneSpeech;
    if (!playback) return;
    const restoreFocus = this._readAloudPlayer?.contains(document.activeElement);
    this._readingPaneSpeech = null;
    clearTimeout(playback.startTimer);
    clearInterval(playback.clockTimer);
    playback.controller.abort();
    if (playback.context) void playback.context.close().catch(() => {});
    if (playback.provider === 'browser') window.speechSynthesis.cancel();
    if (playback.audioSession?.type === 'playback') playback.audioSession.type = playback.previousAudioType;
    this._updateReadAloudControls();
    if (restoreFocus) {
      const button = Array.from(document.querySelectorAll('#readingPaneBody [data-read-aloud]')).find(
        (control) => control.dataset.readAloud === playback.key
      );
      button?.focus({ preventScroll: true });
    }
  },

  _readingPaneSpeechStarted(playback) {
    if (this._readingPaneSpeech !== playback || playback.state !== 'loading') return;
    clearTimeout(playback.startTimer);
    playback.state = 'playing';
    playback.clockTimer = setInterval(() => this._updateReadAloudTime(playback), 250);
    this._updateReadAloudControls();
  },

  _changeReadingPaneSpeech(playback) {
    if (playback.state === 'loading') {
      this._stopReadingPaneSpeech();
      return;
    }
    const paused = playback.state === 'playing';
    playback.position = this._readAloudPosition(playback);
    playback.startedAt = !paused && (playback.source || playback.utterance) ? this._readAloudClock(playback) : null;
    playback.state = paused ? 'paused' : 'playing';
    this._updateReadAloudControls();
    if (playback.context) {
      const change = paused ? playback.context.suspend() : playback.context.resume();
      void change.catch(() => this._readingPaneSpeechFailed(playback));
    } else if (paused) {
      window.speechSynthesis.pause();
    } else if (playback.utterance) {
      window.speechSynthesis.resume();
    } else {
      this._playBrowserReading(playback);
    }
  },

  _readingPaneSpeechFailed(playback, message = 'Could not read the response aloud') {
    if (this._readingPaneSpeech !== playback) return;
    this._stopReadingPaneSpeech();
    this.showToast(this._rpT(message), 'error');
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
    if (typeof VoiceInput !== 'undefined' && VoiceInput.isRecording) {
      this.showToast(this._rpT('Finish dictating before playing a response.'), 'warning');
      return;
    }
    const current = this._readingPaneSpeech;
    if (current?.key === answer.key) {
      this._changeReadingPaneSpeech(current);
      return;
    }
    this._stopReadingPaneSpeech();
    const config = this._readAloudConfig();
    const playback = {
      key: answer.key,
      controller: new AbortController(),
      provider: config.provider,
      state: 'loading',
      rate: this._readAloudRate || 1,
      position: 0,
      startedAt: null,
    };
    this._readingPaneSpeech = playback;
    this._updateReadAloudControls();
    playback.startTimer = setTimeout(
      () => this._readingPaneSpeechFailed(playback),
      { browser: 6_000, edge: 20_000, xai: 27_000 }[config.provider]
    );
    try {
      const text = this._readAloudText(answer.parts);
      if (!text) {
        this._stopReadingPaneSpeech();
        return;
      }
      // Explicit media playback on iOS uses the playback channel even in silent mode.
      // Restore the previous category afterwards so it does not affect the mic.
      if (navigator.audioSession) {
        playback.audioSession = navigator.audioSession;
        playback.previousAudioType = playback.audioSession.type;
        playback.audioSession.type = 'playback';
      }

      const language = this._readAloudLanguage(config);
      if (config.provider !== 'browser') {
        const Audio = window.AudioContext || window.webkitAudioContext;
        playback.context = new Audio();
        // Unlock Web Audio synchronously in the click, while the voice list loads.
        const [voices] = await Promise.all([
          config.provider === 'edge' ? this._readAloudVoices('edge') : [],
          playback.context.resume(),
        ]);
        if (playback.controller.signal.aborted) return;
        const matching = voices.filter((item) => item.language === language);
        const voice = matching.find((item) => item.id === config.voice) || matching[0];
        if (config.provider === 'edge' && !voice) {
          this.showToast(this._rpT('No voices for this language'), 'error');
          this._stopReadingPaneSpeech();
          return;
        }
        const request =
          config.provider === 'xai'
            ? { path: READ_ALOUD_XAI_PATH, body: { language, voice: config.voice || undefined } }
            : { path: READ_ALOUD_PATH, body: { voice: voice.id } };
        await this._playServerReading(text, request, playback);
        if (this._readingPaneSpeech === playback) this._stopReadingPaneSpeech();
      } else {
        const voices = this._readAloudVoices('browser');
        const voice = voices.find((item) => item.id === config.voice && item.language === language)?.voice;
        let start = 0;
        const parts = Array.from(readAloudChunks(text, 200), (chunk) => {
          const end = start + chunk.length;
          const part = { text: chunk, start, end };
          start = end;
          return part;
        });
        playback.browser = { parts, voice, language, duration: start / READ_ALOUD_CHARS_PER_SECOND };
        // Safari needs the first speak() on the original click stack.
        this._playBrowserReading(playback);
      }
    } catch {
      this._readingPaneSpeechFailed(playback);
    }
  },

  _restartBrowserReading(playback) {
    playback.startedAt = null;
    playback.utterance = null;
    window.speechSynthesis.cancel();
    if (playback.state !== 'paused') this._playBrowserReading(playback);
  },

  _playBrowserReading(playback) {
    const { parts, voice, language } = playback.browser;
    const cursor = Math.floor(playback.position * READ_ALOUD_CHARS_PER_SECOND + 1e-6);
    const part = parts.find(({ end }) => end > cursor);
    if (!part) {
      this._stopReadingPaneSpeech();
      return;
    }
    const offset = cursor - part.start;
    // Restart at a word boundary when possible, without rewinding long unspaced text.
    const word = /\S*$/.exec(part.text.slice(0, offset))[0];
    let start = word.length < 24 ? offset - word.length : offset;
    if (/[\uDC00-\uDFFF]/.test(part.text.charAt(start))) start--;
    const utterance = new SpeechSynthesisUtterance(part.text.slice(start));
    const current = () => this._readingPaneSpeech === playback && playback.utterance === utterance;
    // Keep the native utterance alive until the browser calls onend.
    playback.utterance = utterance;
    playback.position = (part.start + start) / READ_ALOUD_CHARS_PER_SECOND;
    playback.partEnd = part.end / READ_ALOUD_CHARS_PER_SECOND;
    utterance.lang = language;
    utterance.rate = playback.rate;
    if (voice) utterance.voice = voice;
    utterance.onstart = () => {
      if (!current()) return;
      if (playback.state !== 'paused') playback.startedAt = this._readAloudClock(playback);
      this._readingPaneSpeechStarted(playback);
    };
    utterance.onboundary = ({ charIndex }) => {
      if (!current() || playback.state !== 'playing') return;
      playback.position = (part.start + start + charIndex) / READ_ALOUD_CHARS_PER_SECOND;
      playback.startedAt = this._readAloudClock(playback);
    };
    utterance.onend = () => {
      if (!current()) return;
      playback.utterance = null;
      playback.position = playback.partEnd;
      playback.startedAt = null;
      if (playback.state === 'playing') this._playBrowserReading(playback);
    };
    utterance.onerror = () => {
      if (current()) this._readingPaneSpeechFailed(playback);
    };
    try {
      if (window.speechSynthesis.paused) window.speechSynthesis.resume();
      window.speechSynthesis.speak(utterance);
    } catch {
      this._readingPaneSpeechFailed(playback);
    }
  },

  async _playServerReading(text, request, playback) {
    const {
      context,
      controller: { signal },
    } = playback;
    const parts = Array.from(readAloudChunks(text, 850), (chunk) => ({ text: chunk, duration: Infinity }));
    // Retain known durations for seeking through long replies and only a few decoded buffers.
    const buffers = new Map();
    while (!signal.aborted) {
      let start = 0;
      const part = parts.find((item) => {
        if (playback.position < start + item.duration) return true;
        start += item.duration;
        return false;
      });
      if (!part) {
        if (playback.state !== 'paused') return;
        // A seek past the last part can still be reversed before playback resumes.
        playback.position = Math.max(0, start - 0.01);
        this._updateReadAloudTime(playback);
        continue;
      }
      let buffer = buffers.get(part);
      if (!buffer) {
        const response = await fetch(`${request.path}/synthesize`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: part.text, ...request.body }),
          signal,
        });
        if (!response.ok) {
          const message = playback.provider === 'xai' ? this._readAloudXaiError(response.status) : undefined;
          this._readingPaneSpeechFailed(playback, message);
          return;
        }
        buffer = await context.decodeAudioData(await response.arrayBuffer());
        if (signal.aborted) return;
        part.duration = buffer.duration;
        if (buffers.size === 3) buffers.delete(buffers.keys().next().value);
        buffers.set(part, buffer);
        // The user may have moved again while this audio was arriving.
        continue;
      }
      await this._playReadAloudBuffer(playback, buffer, start);
    }
  },

  _playReadAloudBuffer(playback, buffer, start) {
    const {
      context,
      controller: { signal },
    } = playback;
    return new Promise((resolve) => {
      const source = context.createBufferSource();
      source.buffer = buffer;
      source.playbackRate.value = playback.rate;
      source.connect(context.destination);
      playback.partEnd = start + buffer.duration;
      source.start(0, playback.position - start);
      playback.source = source;
      playback.startedAt = playback.state === 'paused' ? null : context.currentTime;
      const finish = (ended) => {
        signal.removeEventListener('abort', interrupt);
        source.onended = null;
        if (!ended) source.stop();
        source.disconnect();
        playback.source = null;
        playback.interrupt = null;
        playback.startedAt = null;
        if (ended) playback.position = playback.partEnd;
        resolve();
      };
      const interrupt = () => finish(false);
      signal.addEventListener('abort', interrupt, { once: true });
      playback.interrupt = interrupt;
      source.onended = () => finish(true);
      this._readingPaneSpeechStarted(playback);
    });
  },
});
