const { LRUCache } = require('lru-cache');

// On Vercel many function instances run side by side, and a write only clears
// the cache of the instance that handled it. Another instance would keep
// serving a just-completed task as not done for up to 60s ("I marked it done
// and it shows Delayed again") and tasks/doers edits for up to 6h. So
// serverless never caches; in one long-lived process (local / Render) the
// eager invalidation below is reliable and the caches stay on.
const CACHING = !process.env.VERCEL;
const noCache = { get: () => undefined, set: () => {}, delete: () => {}, clear: () => {} };

const masterCache = CACHING ? new LRUCache({ max: 500, ttl: 60 * 1000 }) : noCache;          // 60s
const refCache    = CACHING ? new LRUCache({ max: 50,  ttl: 6 * 60 * 60 * 1000 }) : noCache; // 6h

function masterKey(userEmail) {
  const today = new Date().toISOString().slice(0, 10);
  return `master:${userEmail || 'all'}:${today}`;
}

function invalidateMaster() { masterCache.clear(); }
function invalidateDoers()  { refCache.delete('doers'); }
function invalidateTasks()  { refCache.delete('tasks'); }
function invalidateAll()    { masterCache.clear(); refCache.clear(); }

module.exports = {
  masterCache, refCache, masterKey,
  invalidateMaster, invalidateDoers, invalidateTasks, invalidateAll,
};
