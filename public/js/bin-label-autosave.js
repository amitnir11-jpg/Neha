(function (root) {
  'use strict';
  function create({ write, onError, delay = 200 }) {
    const writer = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    let sequence = 0;
    const drafts = new Map(), pending = new Map(), timers = new Map();
    function flush(dealer) {
      clearTimeout(timers.get(dealer)); timers.delete(dealer);
      const entry = pending.get(dealer);
      if (!entry) return Promise.resolve();
      pending.delete(dealer);
      return Promise.resolve().then(() => write(dealer, entry)).catch(error => {
        // A failed older save must never replace a more recent edit.
        if (!pending.has(dealer) && drafts.get(dealer) === entry) pending.set(dealer, entry);
        onError?.(error);
        if (pending.has(dealer) && !timers.has(dealer)) timers.set(dealer, setTimeout(() => flush(dealer), 5000));
      });
    }
    function queue(dealer, preferences) {
      if (!dealer || dealer === 'ALL') return;
      const entry = { ...JSON.parse(JSON.stringify(preferences)), writer, sequence: ++sequence };
      drafts.set(dealer, entry); pending.set(dealer, entry);
      clearTimeout(timers.get(dealer));
      timers.set(dealer, setTimeout(() => flush(dealer), delay));
    }
    return { queue, flush, flushAll: () => Promise.all([...pending.keys()].map(flush)), peek: dealer => drafts.get(dealer) };
  }
  if (typeof module === 'object' && module.exports) module.exports = { create };
  else root.DAKSH_BIN_LABEL_AUTOSAVE = { create };
})(typeof window === 'object' ? window : globalThis);
