// End-to-end encryption for direct messages. Runs only in the citizens' browsers.
//
//   key       → each citizen has an ECDH P-256 messaging key pair. The public half is signed with their
//               .access key, so the server can't quietly publish a key of its own for them. The private
//               half is sealed under a key derived from the .access private key, so any device where
//               they open their .access file can use it.
//   message   → ECDH(sender, recipient) → HKDF-SHA256 with a fresh salt → AES-256-GCM. Who sent it, to
//               whom, with which keys, and its id are authenticated, so none can be swapped.
//   commit    → HMAC of the text under a random key carried inside the message. The server keeps the
//               HMAC, so a recipient can prove to officials exactly what was sent if they report it.
//
// Not provided: forward secrecy. Someone who gets a citizen's messaging key can read their past messages.
import { keyIdOf, signChallenge } from './accesskey.js';

const enc = new TextEncoder();
const dec = new TextDecoder();
const b64 = (buf) => { let s = ''; for (const b of new Uint8Array(buf)) s += String.fromCharCode(b); return btoa(s); };
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const random = (n) => crypto.getRandomValues(new Uint8Array(n));
const ECDH = { name: 'ECDH', namedCurve: 'P-256' };
const ECDSA = { name: 'ECDSA', namedCurve: 'P-256' };
export const MAX_TEXT = 4000;

const keyStatement = (userId, publicKey) => `DOMUS-DM-KEY/1|${userId}|${publicKey}`;

async function hkdf(secret, salt, info) {
  const base = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt, info: enc.encode(info) }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
const importPrivate = (pkcs8) => crypto.subtle.importKey('pkcs8', pkcs8, ECDH, false, ['deriveBits']); // can't be exported again

// ---------------------------------------------------------------- keys
/** Make a messaging key. `access` is an unlocked .access file ({ signingKey, pkcs8 }). */
export async function createMessagingKey(userId, access) {
  const kp = await crypto.subtle.generateKey(ECDH, true, ['deriveBits']);
  const pkcs8 = await crypto.subtle.exportKey('pkcs8', kp.privateKey);
  const publicKey = b64(await crypto.subtle.exportKey('spki', kp.publicKey));
  const salt = random(16); const iv = random(12);
  const key = await hkdf(unb64(access.pkcs8), salt, `DOMUS-DM-SEAL/1|${userId}`);
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(JSON.stringify({ pkcs8: b64(pkcs8), publicKey })));
  return {
    publish: { publicKey, sealed: [b64(salt), b64(iv), b64(ct)].join('.'), signature: await signChallenge(access.signingKey, keyStatement(userId, publicKey)) },
    device: { keyId: await keyIdOf(publicKey), publicKey, privateKey: await importPrivate(pkcs8) },
  };
}

/** Open the sealed messaging key with the .access key, for use on this device. */
export async function openMessagingKey(userId, access, sealed) {
  const [salt, iv, ct] = sealed.split('.').map(unb64);
  let inner;
  try {
    const key = await hkdf(unb64(access.pkcs8), salt, `DOMUS-DM-SEAL/1|${userId}`);
    inner = JSON.parse(dec.decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct)));
  } catch { throw new Error('This .access key does not open your messages'); }
  return { keyId: await keyIdOf(inner.publicKey), publicKey: inner.publicKey, privateKey: await importPrivate(unb64(inner.pkcs8)) };
}

/** Is this really `userId`'s messaging key, signed by their .access key (and the one in their passport, if given)? */
export async function checkKey(k, userId, passportKeyId) {
  try {
    if (await keyIdOf(k.publicKey) !== k.keyId) return false;
    if (passportKeyId && await keyIdOf(k.signerPublicKey) !== passportKeyId) return false;
    const signer = await crypto.subtle.importKey('spki', unb64(k.signerPublicKey), ECDSA, false, ['verify']);
    return await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, signer, unb64(k.signature), enc.encode(keyStatement(userId, k.publicKey)));
  } catch { return false; }
}

/** The same 30 digits on both sides if, and only if, both browsers use the same two keys. */
export async function safetyCode(publicKeyA, publicKeyB) {
  const d = new DataView(await crypto.subtle.digest('SHA-256', enc.encode(['DOMUS-DM-CODE/1', ...[publicKeyA, publicKeyB].sort()].join('|'))));
  return Array.from({ length: 6 }, (_, i) => String(d.getUint32(i * 4) % 100000).padStart(5, '0')).join(' ');
}

// ---------------------------------------------------------------- messages
async function messageKey(privateKey, otherPublicKey, salt) {
  const pub = await crypto.subtle.importKey('spki', unb64(otherPublicKey), ECDH, false, []);
  return hkdf(await crypto.subtle.deriveBits({ name: 'ECDH', public: pub }, privateKey, 256), salt, 'DOMUS-DM-MESSAGE/1');
}
const context = (m, senderId, recipientId) => enc.encode(JSON.stringify(['DOMUS-DM/1', senderId, recipientId, m.senderKeyId, m.recipientKeyId, m.clientId]));
const commitKey = (raw, use) => crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, [use]);

/** me: { id, key: device key }, peer: { id, key: { keyId, publicKey } }. Returns what the server stores. */
export async function encryptMessage(me, peer, text) {
  const salt = random(16); const iv = random(12); const proof = random(32);
  const m = { clientId: crypto.randomUUID(), senderKeyId: me.key.keyId, recipientKeyId: peer.key.keyId, salt: b64(salt), iv: b64(iv) };
  const plain = enc.encode(JSON.stringify({ text, proof: b64(proof) }));
  // Padded with spaces (JSON ignores them) to a multiple of 256 bytes, so the size says little about the text.
  const padded = new Uint8Array(Math.ceil(plain.length / 256) * 256).fill(32); padded.set(plain);
  const key = await messageKey(me.key.privateKey, peer.key.publicKey, salt);
  m.ct = b64(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: context(m, me.id, peer.id) }, key, padded));
  m.commitment = b64(await crypto.subtle.sign('HMAC', await commitKey(proof, 'sign'), enc.encode(text)));
  return m;
}

/** Returns { text, proof }. `myKey` is the device key this message used; `otherPublicKey` the other side's. */
export async function decryptMessage(m, { myKey, otherPublicKey, senderId, recipientId }) {
  const key = await messageKey(myKey.privateKey, otherPublicKey, unb64(m.salt));
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(m.iv), additionalData: context(m, senderId, recipientId) }, key, unb64(m.ct));
  const { text, proof } = JSON.parse(dec.decode(plain));
  // A message whose commitment is wrong could never be reported, so it isn't shown.
  if (typeof text !== 'string' || !(await crypto.subtle.verify('HMAC', await commitKey(unb64(proof), 'verify'), unb64(m.commitment), enc.encode(text)))) throw new Error('Bad commitment');
  return { text, proof };
}
