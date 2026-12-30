// What this device remembers for direct messages: unlocked messaging keys (stored so that the browser
// can use them but no script can read them out), and which key each contact had last time.
const open = () => new Promise((ok, fail) => {
  const r = indexedDB.open('nation-dm', 1);
  r.onupgradeneeded = () => r.result.createObjectStore('keys', { keyPath: 'id' });
  r.onsuccess = () => ok(r.result); r.onerror = () => fail(r.error);
});
async function run(mode, fn) {
  const db = await open();
  try {
    return await new Promise((ok, fail) => { const t = db.transaction('keys', mode); const r = fn(t.objectStore('keys')); t.oncomplete = () => ok(r.result); t.onerror = t.onabort = () => fail(t.error); });
  } finally { db.close(); }
}

/** Map of key id → device key, for this citizen. Older keys stay, to read messages from before a reissue. */
export async function deviceKeys(userId) {
  const all = await run('readonly', (s) => s.getAll()).catch(() => []);
  return new Map(all.filter((k) => k.userId === userId).map((k) => [k.keyId, k]));
}
export const saveDeviceKey = (userId, key) => run('readwrite', (s) => s.put({ id: `${userId}:${key.keyId}`, userId, ...key }));
/** On sign-out, so the next person at this computer can't read anything. */
export const forgetDeviceKeys = () => run('readwrite', (s) => s.clear()).catch(() => {});

const PINS = 'nation.dm.pins';
const pins = () => { try { return JSON.parse(localStorage.getItem(PINS) || '{}'); } catch { return {}; } };
export const pinnedKey = (userId, peerId) => pins()[`${userId}:${peerId}`] || null;
export function pinKey(userId, peerId, keyId) {
  try { localStorage.setItem(PINS, JSON.stringify({ ...pins(), [`${userId}:${peerId}`]: keyId })); } catch { /* storage blocked */ }
}
