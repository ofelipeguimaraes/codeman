/**
 * @fileoverview Local Groq dictation queue. IndexedDB stores the audio Blob
 * without base64 expansion, scoped to the server mount and signed-in owner.
 * @loadorder Before voice-input.js.
 */
const VoiceRecordingStore = {
  _db: null,
  _unsaved: new Map(),

  _open() {
    if (!this._db) {
      this._db = new Promise((resolve, reject) => {
        const request = window.indexedDB.open('codeman-voice-recordings', 1);
        request.onupgradeneeded = () => {
          request.result.createObjectStore('recordings', { keyPath: 'id' }).createIndex('owner', 'owner');
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      }).catch((error) => {
        this._db = null;
        throw error;
      });
    }
    return this._db;
  },

  async _transaction(mode, operation) {
    const db = await this._open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('recordings', mode);
      const request = operation(tx.objectStore('recordings'));
      tx.oncomplete = () => resolve(request.result);
      tx.onabort = () => reject(tx.error);
    });
  },

  async save(recording) {
    try {
      await this._transaction('readwrite', (store) => store.put(recording));
      this._unsaved.delete(recording.id);
      return true;
    } catch {
      // Quota or private browsing can prevent disk writes. Keep the clip
      // usable in this tab, and let the caller tell the user to keep it open.
      this._unsaved.set(recording.id, recording);
      return false;
    }
  },

  async list(owner) {
    const records = await this._transaction('readonly', (store) => store.index('owner').getAll(owner)).catch(() => []);
    const byId = new Map(records.map((record) => [record.id, record]));
    for (const [id, record] of this._unsaved) {
      if (record.owner === owner) byId.set(id, record);
    }
    return [...byId.values()].sort((a, b) => a.createdAt - b.createdAt);
  },

  async remove(id) {
    await this._transaction('readwrite', (store) => store.delete(id)).catch((error) => {
      if (!this._unsaved.has(id)) throw error;
    });
    this._unsaved.delete(id);
  },
};
