// Direct messages, end-to-end encrypted. Everything secret happens in public/js/dmcrypto.js, in the
// citizens' browsers. The server stores ciphertext, public keys, and each citizen's own messaging
// key sealed under their .access key; it cannot read a message. It does see who writes to whom,
// when, and roughly how much.
import crypto from 'node:crypto';
import { Router } from 'express';
import { q, now, audit } from '../db.js';
import { DEV, NATION, PUBLIC_URL } from '../config.js';
import { requireCitizen } from '../auth.js';
import { h, str, bad, forbidden, notFound, oneOf, rateLimit } from '../util.js';
import { validatePublicKey, verifyUserSignature, keyId, sha256, randomToken } from '../security.js';
import { sendMail } from '../mail.js';

const r = Router();
const PAGE = 50;
const FIRST_CONTACT_LIMIT = 5; // messages you may send someone who has never answered you

/** What a citizen signs with their .access key to publish a messaging key. Same text in dmcrypto.js. */
const keyStatement = (userId, publicKey) => `DOMUS-DM-KEY/1|${userId}|${publicKey}`;

// ---------------------------------------------------------------- who may use messages
/** True if under 13 today, by calendar date. */
function under13(dob) {
  if (!dob) return false;
  const d = new Date(); d.setUTCFullYear(d.getUTCFullYear() - 13);
  return dob > d.toISOString().slice(0, 10);
}
const needsGuardian = (u) => under13(u.dob) && !u.dm_guardian_ok;
const guardianOf = (userId) => q.get('SELECT guardian_name name, guardian_email email FROM applications WHERE user_id = ? AND guardian_email IS NOT NULL ORDER BY id DESC LIMIT 1', userId);
const blocked = (by, who) => !!q.get('SELECT 1 FROM dm_blocks WHERE user_id = ? AND blocked_id = ?', by, who);

const requireDms = (req, res, next) => requireCitizen(req, res, (err) => next(err
  || (needsGuardian(req.user) ? forbidden('Messages are off until your parent or guardian allows them.', { need: 'guardian' }) : undefined)));

// ---------------------------------------------------------------- keys
/** The messaging key signed by the citizen's present .access key, or null (none yet, or key reissued). */
const currentKey = (u) => (u.key_id ? q.get('SELECT * FROM dm_keys WHERE user_id = ? AND signer_key_id = ?', u.id, u.key_id) || null : null);
const publicKeyView = (k) => k && { keyId: k.key_id, publicKey: k.public_key, signature: k.signature, signerPublicKey: k.signer_public_key };

export const unreadCount = (u) => (needsGuardian(u) ? 0 : q.get(`SELECT COUNT(*) c FROM dm_messages m WHERE recipient_id = ? AND read_at IS NULL AND removed = 0
  AND NOT EXISTS (SELECT 1 FROM dm_blocks b WHERE b.user_id = m.recipient_id AND b.blocked_id = m.sender_id)`, u.id).c);

r.get('/unread', requireCitizen, (req, res) => res.json({ unread: unreadCount(req.user) }));

r.get('/status', requireCitizen, (req, res) => {
  const k = currentKey(req.user);
  const minor = under13(req.user.dob);
  res.json({
    needsGuardian: needsGuardian(req.user),
    guardian: minor ? { hasEmail: !!guardianOf(req.user.id), asked: !!req.user.dm_guardian_token } : null,
    key: k && { ...publicKeyView(k), sealed: k.sealed }, // sealed: only their .access key opens it
    accept: req.user.dm_accept,
    unread: unreadCount(req.user),
  });
});

r.post('/keys', requireDms, (req, res) => {
  rateLimit(`dm-keys:${req.user.id}`, 10, 60 * 60e3);
  const u = req.user;
  const publicKey = str(req.body.publicKey, 'Messaging key', { max: 200 });
  const sealed = str(req.body.sealed, 'Sealed key', { max: 2000, pattern: /^[A-Za-z0-9+/=.]+$/ });
  const signature = str(req.body.signature, 'Signature', { max: 200 });
  if (!validatePublicKey(publicKey)) throw bad('Invalid messaging key');
  if (!u.public_key || !verifyUserSignature(u.public_key, keyStatement(u.id, publicKey), signature)) throw forbidden('This messaging key was not signed by your current .access key');
  if (currentKey(u)) throw bad('Messages are already set up. Unlock them with your .access key.');
  q.run('INSERT INTO dm_keys (user_id, key_id, public_key, sealed, signature, signer_key_id, signer_public_key, created_at) VALUES (?,?,?,?,?,?,?,?)',
    u.id, keyId(publicKey), publicKey, sealed, signature, u.key_id, u.public_key, now());
  audit(u.id, 'dm_key_published', { key: keyId(publicKey) });
  res.json({ ok: true, keyId: keyId(publicKey) });
});

r.post('/settings', requireCitizen, (req, res) => {
  q.run('UPDATE users SET dm_accept = ? WHERE id = ?', oneOf(req.body.accept, 'Setting', ['everyone', 'nobody']), req.user.id);
  res.json({ ok: true });
});

// ---------------------------------------------------------------- conversations
const shape = (m, uid) => ({
  id: m.id, clientId: m.client_id, mine: m.sender_id === uid, senderKeyId: m.sender_key_id, recipientKeyId: m.recipient_key_id,
  salt: m.salt, iv: m.iv, ct: m.ct, commitment: m.commitment, createdAt: m.created_at, read: !!m.read_at, removed: !!m.removed,
});
function peerOf(req) {
  const p = q.get("SELECT * FROM users WHERE username = ? AND status IN ('citizen','suspended')", String(req.params.username));
  if (!p) throw notFound('Citizen not found');
  if (p.id === req.user.id) throw bad('You cannot message yourself');
  return p;
}
/** Every messaging key these messages used, so old ones can still be opened after a key reissue. */
function keysFor(messages, ...more) {
  const ids = [...new Set([...messages.flatMap((m) => [m.sender_key_id, m.recipient_key_id]), ...more.filter(Boolean)])];
  return ids.map((id) => q.get('SELECT * FROM dm_keys WHERE key_id = ?', id)).filter(Boolean).map((k) => ({ ...publicKeyView(k), userId: k.user_id }));
}

r.get('/conversations', requireDms, (req, res) => {
  const me = req.user.id;
  const last = q.all(`SELECT m.* FROM dm_messages m JOIN (SELECT MAX(id) id FROM dm_messages WHERE sender_id = ? OR recipient_id = ?
    GROUP BY CASE WHEN sender_id = ? THEN recipient_id ELSE sender_id END) x ON x.id = m.id ORDER BY m.id DESC LIMIT 200`, me, me, me);
  res.json({
    keys: keysFor(last),
    items: last.map((m) => {
      const other = m.sender_id === me ? m.recipient_id : m.sender_id;
      const u = q.get('SELECT username, display_name FROM users WHERE id = ?', other);
      const isBlocked = blocked(me, other);
      return {
        peer: { id: other, username: u.username, displayName: u.display_name }, last: shape(m, me), blocked: isBlocked,
        unread: isBlocked ? 0 : q.get('SELECT COUNT(*) c FROM dm_messages WHERE recipient_id = ? AND sender_id = ? AND read_at IS NULL AND removed = 0', me, other).c,
      };
    }),
  });
});

r.get('/with/:username', requireDms, (req, res) => {
  const me = req.user.id; const p = peerOf(req);
  const after = Number(req.query.after) || 0; const before = Number(req.query.before) || Number.MAX_SAFE_INTEGER;
  const between = '((sender_id = ? AND recipient_id = ?) OR (sender_id = ? AND recipient_id = ?))';
  const rows = after
    ? q.all(`SELECT * FROM dm_messages WHERE ${between} AND id > ? ORDER BY id LIMIT ${PAGE}`, me, p.id, p.id, me, after)
    : q.all(`SELECT * FROM dm_messages WHERE ${between} AND id < ? ORDER BY id DESC LIMIT ${PAGE}`, me, p.id, p.id, me, before).reverse();
  const mine = currentKey(req.user); const theirs = currentKey(p);
  res.json({
    peer: { id: p.id, username: p.username, displayName: p.display_name, keyId: theirs?.key_id || null, passportKeyId: p.key_id },
    blocked: blocked(me, p.id), messages: rows.map((m) => shape(m, me)), full: rows.length === PAGE,
    keys: keysFor(rows, mine?.key_id, theirs?.key_id),
  });
});

const B64 = /^[A-Za-z0-9+/]+={0,2}$/;
r.post('/with/:username', requireDms, (req, res) => {
  const me = req.user; const p = peerOf(req); const b = req.body;
  rateLimit(`dm:${me.id}`, 40, 60e3);
  if (blocked(me.id, p.id)) throw forbidden('You blocked this citizen. Unblock them to send a message.');
  const answered = q.get('SELECT 1 FROM dm_messages WHERE sender_id = ? AND recipient_id = ? LIMIT 1', p.id, me.id);
  // One answer for every reason, so it doesn't reveal a block or a child's age.
  if (p.status !== 'citizen' || needsGuardian(p) || blocked(p.id, me.id) || (p.dm_accept === 'nobody' && !answered)) throw forbidden(`@${p.username} isn't accepting messages from you`);
  if (!answered && q.get('SELECT COUNT(*) c FROM dm_messages WHERE sender_id = ? AND recipient_id = ?', me.id, p.id).c >= FIRST_CONTACT_LIMIT) {
    throw forbidden(`You've sent ${FIRST_CONTACT_LIMIT} messages. You can send more once @${p.username} replies.`);
  }
  const mine = currentKey(me); const theirs = currentKey(p);
  if (!mine) throw forbidden('Set up messages with your .access key first');
  if (!theirs) throw bad(`@${p.username} hasn't set up messages yet`);
  // The browser encrypted for particular keys: refuse if either has been replaced since.
  if (b.senderKeyId !== mine.key_id || b.recipientKeyId !== theirs.key_id) throw bad('A messaging key has changed. Reload the page and try again.');
  const field = (v, name, max) => str(v, name, { max, pattern: B64 });
  const clientId = str(b.clientId, 'Message id', { max: 40, pattern: /^[0-9a-f-]{36}$/ });
  if (q.get('SELECT 1 FROM dm_messages WHERE client_id = ?', clientId)) throw bad('This message was already sent');
  const info = q.run(`INSERT INTO dm_messages (client_id, sender_id, recipient_id, sender_key_id, recipient_key_id, salt, iv, ct, commitment, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)`,
    clientId, me.id, p.id, mine.key_id, theirs.key_id, field(b.salt, 'Salt', 24), field(b.iv, 'IV', 16), field(b.ct, 'Message', 40000), field(b.commitment, 'Commitment', 44), now());
  res.json({ ok: true, message: shape(q.get('SELECT * FROM dm_messages WHERE id = ?', info.lastInsertRowid), me.id) });
});

r.post('/with/:username/read', requireDms, (req, res) => {
  q.run('UPDATE dm_messages SET read_at = ? WHERE recipient_id = ? AND sender_id = ? AND id <= ? AND read_at IS NULL', now(), req.user.id, peerOf(req).id, Number(req.body.upTo) || 0);
  res.json({ ok: true, unread: unreadCount(req.user) });
});

r.post('/with/:username/block', requireCitizen, (req, res) => {
  const p = peerOf(req);
  if (req.body.blocked) q.run('INSERT OR IGNORE INTO dm_blocks (user_id, blocked_id, created_at) VALUES (?,?,?)', req.user.id, p.id, now());
  else q.run('DELETE FROM dm_blocks WHERE user_id = ? AND blocked_id = ?', req.user.id, p.id);
  res.json({ ok: true });
});

// ---------------------------------------------------------------- reports
// Officials can't open a message, so the person who received it reveals its text. The commitment the
// sender stored with it (HMAC of the text under a key only the two of them have) proves the text is
// exactly what was sent, and nobody can report words that weren't.
r.post('/messages/:id/report', requireCitizen, (req, res) => {
  rateLimit(`report:${req.user.id}`, 10, 60 * 60e3);
  const m = q.get('SELECT * FROM dm_messages WHERE id = ? AND recipient_id = ? AND removed = 0', Number(req.params.id), req.user.id);
  if (!m) throw notFound('Message not found');
  const reason = str(req.body.reason, 'Reason', { min: 5, max: 1000 });
  const text = req.body.text; const proof = Buffer.from(String(req.body.proofKey || ''), 'base64');
  if (typeof text !== 'string' || !text || text.length > 4000 || proof.length !== 32) throw bad('The message to report is missing');
  const mac = crypto.createHmac('sha256', proof).update(text).digest();
  const want = Buffer.from(m.commitment, 'base64');
  if (want.length !== mac.length || !crypto.timingSafeEqual(want, mac)) throw bad('This text does not match the message that was sent');
  if (q.get("SELECT 1 FROM reports WHERE kind = 'dm' AND target_id = ? AND user_id = ? AND resolved_at IS NULL", m.id, req.user.id)) throw bad('You already reported this message');
  q.run("INSERT INTO reports (kind, target_id, user_id, reason, evidence, created_at) VALUES ('dm',?,?,?,?,?)", m.id, req.user.id, reason, text, now());
  res.json({ ok: true });
});

// ---------------------------------------------------------------- under 13: a guardian decides
r.post('/guardian', requireCitizen, h(async (req, res) => {
  const u = req.user;
  if (!needsGuardian(u)) throw bad('You do not need permission to use messages');
  const g = guardianOf(u.id);
  if (!g) throw bad('We have no email address for your parent or guardian. Ask them to contact the Department of Citizenship.');
  rateLimit(`dm-guardian:${u.id}`, 2, 24 * 60 * 60e3);
  const token = randomToken(24);
  q.run('UPDATE users SET dm_guardian_token = ? WHERE id = ?', sha256(token), u.id);
  const link = `${PUBLIC_URL}/guardian/messages/${token}`;
  await sendMail(g.email, `${u.legal_name} would like to use private messages on ${NATION.short}`,
    `Hello ${g.name},

${u.legal_name} (account @${u.username}) is a citizen of ${NATION.name} and has asked to use private messages with other citizens. Because they are under 13, messages stay off unless you allow them.

Please read what this means, then allow or refuse it here:
${link}

Keep this email: you can use the same link later to change your mind. If you do nothing, messages stay off.`);
  audit(u.id, 'dm_guardian_asked', null);
  res.json({ ok: true, devLink: DEV ? link : undefined });
}));

export default r;
