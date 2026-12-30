import { html, mount, icon, ago, fmtDateTime, empty, toast, go, avatar, handleForm, confirmBox, promptBox, modal } from '../ui.js';
import { api, ApiError } from '../api.js';
import { state, user, isCitizen, nation } from '../store.js';
import { openAccessKey } from '../secure.js';
import { createMessagingKey, openMessagingKey, checkKey, safetyCode, encryptMessage, decryptMessage, MAX_TEXT } from '../dmcrypto.js';
import { deviceKeys, saveDeviceKey, pinnedKey, pinKey } from '../dmstore.js';

const setUnread = (n) => { state.dmUnread = n; window.dispatchEvent(new Event('dm-unread')); };
const card = (view, iconName, title, body) => mount(view, html`<div style="max-width:620px;margin:0 auto"><div class="card pad-lg stack" style="padding:28px">
  <span class="dept-icon" style="width:56px;height:56px">${icon(iconName)}</span><h1 style="margin:0">${title}</h1>${body}</div></div>`);

/** Gets messages ready on this device, or shows what has to happen first and returns null. */
async function ready(view, again) {
  const u = user();
  if (!u) { go(`/login?next=${encodeURIComponent(location.hash.slice(1))}`); return null; }
  if (!isCitizen()) { go('/apply'); return null; }
  const s = await api.get('/api/dm/status');
  if (s.needsGuardian) { askGuardian(view, s, again); return null; }
  const keys = await deviceKeys(u.id);
  if (s.key && keys.has(s.key.keyId)) return { status: s, keys, me: { id: u.id, key: keys.get(s.key.keyId) } };
  card(view, 'lock', s.key ? 'Unlock your messages' : 'Set up private messages', html`
    <p class="muted" style="margin:0">${s.key ? 'Open your .access file once to read your messages on this device. They stay unlocked here until you sign out.'
      : `Messages are end-to-end encrypted: only you and the person you write to can read them, not ${nation().short} or its officials. Your .access file is used to create and protect your messaging key.`}</p>
    ${s.key ? '' : html`<div class="callout small">${icon('info')}<div>If your .access key is ever reissued, you get a new messaging key. Older messages can then only be read on devices where you’re already signed in with messages unlocked.</div></div>`}
    <div><button class="btn primary lg" data-open>${icon('key')} ${s.key ? 'Unlock messages' : 'Set up messages'}</button></div>`);
  view.querySelector('[data-open]').onclick = async () => {
    const done = await openAccessKey({
      title: s.key ? 'Unlock messages' : 'Set up messages', okLabel: s.key ? 'Unlock' : 'Set up',
      use: async (access) => {
        let key;
        if (s.key) {
          key = await openMessagingKey(u.id, access, s.key.sealed);
          if (key.keyId !== s.key.keyId) throw new Error('The server listed a messaging key that is not yours. Don’t send messages, and tell the Department of Digital Security.');
        } else {
          const made = await createMessagingKey(u.id, access);
          await api.post('/api/dm/keys', made.publish);
          key = made.device;
        }
        await saveDeviceKey(u.id, key);
        return true;
      },
    });
    if (done) again();
  };
  return null;
}

function askGuardian(view, s, again) {
  card(view, 'users', 'Ask your parent or guardian', html`
    <p class="muted" style="margin:0">Because you’re under 13, private messages stay off until your parent or guardian allows them.</p>
    ${s.guardian?.hasEmail ? html`${s.guardian.asked ? html`<div class="callout small">${icon('clock')}<div>We’ve emailed them. Messages turn on here as soon as they say yes.</div></div>` : ''}
      <div><button class="btn primary" data-ask>${icon('send')} ${s.guardian.asked ? 'Email them again' : 'Email them'}</button></div>`
    : html`<div class="callout small">${icon('info')}<div>We don’t have their email address. Ask them to contact the Department of Citizenship.</div></div>`}`);
  view.querySelector('[data-ask]')?.addEventListener('click', async (e) => {
    e.target.disabled = true;
    try { await api.post('/api/dm/guardian'); toast('Email sent', 'ok'); again(); } catch (err) { toast(err.message, 'bad'); e.target.disabled = false; }
  });
}

/** Decrypts one message, or explains why it can't be shown. */
async function read(m, meId, peerId, keys, publicKeys) {
  if (m.removed) return { note: 'Removed by an official' };
  const myKey = keys.get(m.mine ? m.senderKeyId : m.recipientKeyId);
  if (!myKey) return { note: 'Can’t be read on this device: it was sent before your key was reissued' };
  const other = publicKeys.get(m.mine ? m.recipientKeyId : m.senderKeyId);
  if (!other || other.userId !== peerId || !(await checkKey(other, peerId))) return { note: 'Couldn’t confirm who sent this message', bad: true };
  try {
    return await decryptMessage(m, { myKey, otherPublicKey: other.publicKey, senderId: m.mine ? meId : peerId, recipientId: m.mine ? peerId : meId });
  } catch { return { note: 'This message was damaged or altered', bad: true }; }
}

// ---------------------------------------------------------------- inbox
export async function inbox(view) {
  const ctx = await ready(view, () => inbox(view));
  if (!ctx) return;
  const d = await api.get('/api/dm/conversations');
  const publicKeys = new Map(d.keys.map((k) => [k.keyId, k]));
  const items = await Promise.all(d.items.map(async (c) => ({ ...c, body: await read(c.last, ctx.me.id, c.peer.id, ctx.keys, publicKeys) })));
  setUnread(items.reduce((n, c) => n + c.unread, 0));
  mount(view, html`<nav class="crumbs"><a href="#/">Home</a><span>Messages</span></nav>
  <div class="page-head"><h1>Messages</h1><p class="muted">${icon('lock')} End-to-end encrypted. Only you and the person you write to can read them.</p></div>
  <div class="split"><div class="stack">
    ${items.length ? html`<div class="card list">${items.map((c) => html`<a class="list-item" href="#/messages/${c.peer.username}">${avatar(c.peer.displayName)}
      <div class="grow" style="min-width:0"><b>${c.peer.displayName}</b> <span class="muted small">@${c.peer.username}</span>${c.blocked ? html` <span class="badge">Blocked</span>` : ''}
        <div class="small ${c.unread ? '' : 'muted'} truncate">${c.last.mine ? 'You: ' : ''}${c.body.text ?? c.body.note}</div></div>
      <div class="right small muted">${ago(c.last.createdAt)}${c.unread ? html`<div><span class="badge warn" aria-label="${c.unread} unread">${c.unread}</span></div>` : ''}</div></a>`)}</div>`
    : empty('No messages yet. Write to someone from here or from their profile.', 'chat')}</div>
  <aside class="stack"><form class="card pad form" data-new><label class="field"><span>New message to</span><input class="input" name="to" required maxlength="24" placeholder="Account name" autocapitalize="none" autocomplete="off"></label><div><button class="btn primary" type="submit">${icon('edit')} Write</button></div></form>
    <label class="card pad field"><span>Who can start a conversation with me</span><select class="input" data-accept><option value="everyone" ${ctx.status.accept === 'everyone' ? 'selected' : ''}>Any citizen</option><option value="nobody" ${ctx.status.accept === 'nobody' ? 'selected' : ''}>Nobody new</option></select></label></aside></div>`);
  view.querySelector('[data-new]').onsubmit = (e) => { e.preventDefault(); go(`/messages/${encodeURIComponent(e.target.to.value.trim().replace(/^@/, ''))}`); };
  view.querySelector('[data-accept]').onchange = async (e) => { try { await api.post('/api/dm/settings', { accept: e.target.value }); toast('Saved', 'ok'); } catch (err) { toast(err.message, 'bad'); } };
}

// ---------------------------------------------------------------- one conversation
export async function conversation(view, { username }) {
  const again = () => conversation(view, { username });
  const ctx = await ready(view, again);
  if (!ctx) return;
  const { me, keys } = ctx;
  const url = `/api/dm/with/${encodeURIComponent(username)}`;
  const d = await api.get(url);
  const peer = d.peer;
  const publicKeys = new Map();
  const learn = (list) => list.forEach((k) => publicKeys.set(k.keyId, k));
  learn(d.keys);

  const theirs = peer.keyId ? publicKeys.get(peer.keyId) : null;
  const trusted = !!theirs && theirs.userId === peer.id && await checkKey(theirs, peer.id, peer.passportKeyId);
  const pinned = pinnedKey(me.id, peer.id);
  const changed = trusted && pinned && pinned !== peer.keyId;
  if (trusted && !pinned) pinKey(me.id, peer.id, peer.keyId);

  const problem = d.blocked ? html`You blocked @${peer.username}. Unblock them to write.`
    : !theirs ? html`@${peer.username} hasn’t set up private messages yet, so you can’t write to them. They can do it from the Messages page.`
      : !trusted ? html`<b>The key listed for @${peer.username} isn’t signed by their passport key.</b> Messages can’t be sent safely, so writing is off. Tell the Department of Digital Security.`
        : '';
  mount(view, html`<nav class="crumbs"><a href="#/messages">Messages</a><span>@${peer.username}</span></nav>
  <div class="card" style="max-width:820px;margin:0 auto"><div class="card-head"><a class="row" href="#/citizen/${peer.username}" style="color:inherit">${avatar(peer.displayName)}<div><h1 style="margin:0;font-size:1.15rem">${peer.displayName}</h1><div class="small muted">@${peer.username}</div></div></a>
      <div class="row tight">${trusted ? html`<button class="btn ghost sm" data-code>${icon('shield')} Safety code</button>` : ''}<button class="btn ghost sm" data-block>${d.blocked ? 'Unblock' : 'Block'}</button></div></div>
    <div class="messages dm" data-list aria-live="polite"></div>
    ${changed ? html`<div class="callout warn small" style="margin:0 16px 12px" data-changed>${icon('alert')}<div><b>@${peer.username}’s messaging key has changed.</b> This happens when their .access key is reissued. To be sure it’s them, compare safety codes in person or by phone.<div style="margin-top:8px"><button class="btn sm" data-accept-key>Continue with the new key</button></div></div></div>` : ''}
    ${problem ? html`<div class="callout small" style="margin:0 16px 16px">${icon('info')}<div>${problem}</div></div>`
      : html`<form class="row pad dm-form ${changed ? 'hide' : ''}" data-form style="border-top:1px solid var(--border);align-items:flex-end;flex-wrap:nowrap"><textarea class="input grow" name="text" rows="1" required maxlength="${MAX_TEXT}" placeholder="Write a message…" aria-label="Message"></textarea><button class="btn primary" type="submit" aria-label="Send">${icon('send')}</button></form>`}</div>`);

  const list = view.querySelector('[data-list]');
  const shown = new Map(); // message id → { m, body }
  let more = d.full;
  // Everything up to here has been fetched. Our own sends don't move it: they may overtake one of theirs.
  let seen = Math.max(0, ...d.messages.map((m) => m.id));
  const draw = (stick) => {
    const rows = [...shown.values()].sort((a, b) => a.m.id - b.m.id);
    const fromBottom = list.scrollHeight - list.scrollTop;
    const atBottom = fromBottom - list.clientHeight < 60;
    mount(list, html`${more ? html`<button class="btn sm" data-more style="justify-self:center">Show earlier messages</button>` : ''}
      ${rows.length ? rows.map(({ m, body }) => html`<div class="msg ${m.mine ? 'me' : ''}"><div class="tiny muted" title="${fmtDateTime(m.createdAt)}">${ago(m.createdAt)}${!m.mine && body.text ? html` · <button type="button" class="linkish" data-report="${m.id}">Report</button>` : ''}</div>${body.text != null ? html`<div class="dm-text">${body.text}</div>` : html`<i class="${body.bad ? '' : 'muted'}">${body.note}</i>`}</div>`)
        : html`<div class="small muted">No messages yet. Never share your password or .access file with anyone.</div>`}`);
    list.scrollTop = stick || atBottom ? list.scrollHeight : list.scrollHeight - fromBottom;
    list.querySelector('[data-more]')?.addEventListener('click', async () => {
      try {
        const x = await api.get(`${url}?before=${rows[0].m.id}`);
        learn(x.keys); more = x.full; await add(x.messages);
      } catch (e) { toast(e.message, 'bad'); }
    });
    list.querySelectorAll('[data-report]').forEach((b) => b.onclick = () => report(shown.get(Number(b.dataset.report))));
  };
  const add = async (messages, stick) => {
    const bodies = await Promise.all(messages.map((m) => read(m, me.id, peer.id, keys, publicKeys)));
    messages.forEach((m, i) => shown.set(m.id, { m, body: bodies[i] }));
    draw(stick);
  };
  const markRead = async () => {
    const newest = Math.max(0, ...[...shown.values()].filter((x) => !x.m.mine && !x.m.read).map((x) => x.m.id));
    if (!newest || document.hidden) return;
    const r = await api.post(`${url}/read`, { upTo: newest });
    for (const x of shown.values()) if (x.m.id <= newest) x.m.read = true;
    setUnread(r.unread);
  };
  const report = async ({ m, body }) => {
    const reason = await promptBox('Report this message', { label: 'What’s wrong with it? Officials will see this message and your reason, but nothing else from this conversation.', multiline: true, min: 5, okLabel: 'Report' });
    if (!reason) return;
    try { await api.post(`/api/dm/messages/${m.id}/report`, { reason, text: body.text, proofKey: body.proof }); toast('Reported. You can also block them.', 'ok'); } catch (e) { toast(e.message, 'bad'); }
  };
  await add(d.messages, true);
  markRead().catch(() => {});

  view.querySelector('[data-block]').onclick = async () => {
    if (!d.blocked && !(await confirmBox(`Block @${peer.username}?`, 'They won’t be able to message you, and won’t be told why.', { okLabel: 'Block', danger: true }))) return;
    try { await api.post(`${url}/block`, { blocked: !d.blocked }); again(); } catch (e) { toast(e.message, 'bad'); }
  };
  view.querySelector('[data-code]')?.addEventListener('click', async () => {
    const code = await safetyCode(me.key.publicKey, theirs.publicKey);
    modal({ title: 'Safety code', iconName: 'shield' }, (body) => mount(body, html`<p class="muted">Ask @${peer.username} to open this on their side, and compare in person or by phone. If the codes match, nobody is between you.</p><div class="secure-summary mono center" style="font-size:1.25rem" data-digits>${code}</div>`));
  });
  const form = view.querySelector('[data-form]');
  view.querySelector('[data-accept-key]')?.addEventListener('click', () => { pinKey(me.id, peer.id, peer.keyId); view.querySelector('[data-changed]').remove(); form?.classList.remove('hide'); });
  if (form) {
    form.text.onkeydown = (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); form.requestSubmit(); } };
    form.text.oninput = () => { form.text.style.height = 'auto'; form.text.style.height = `${Math.min(form.text.scrollHeight + 2, 160)}px`; };
    let sending = false;
    handleForm(form, async () => {
      const text = form.text.value.trim();
      if (!text || sending) return;
      sending = true;
      let r;
      try { r = await api.post(url, await encryptMessage(me, { id: peer.id, key: theirs }, text)); } finally { sending = false; }
      if (form.text.value.trim() === text) form.text.value = ''; // keep anything typed meanwhile
      form.text.style.height = 'auto';
      await add([r.message], true);
    });
  }

  // New messages, while this conversation is open.
  (async () => {
    while (list.isConnected) {
      await new Promise((ok) => setTimeout(ok, 4000));
      if (!list.isConnected) return;
      if (document.hidden) continue;
      try {
        const x = await api.get(seen ? `${url}?after=${seen}` : url);
        learn(x.keys);
        seen = Math.max(seen, ...x.messages.map((m) => m.id));
        const fresh = x.messages.filter((m) => !shown.has(m.id));
        if (fresh.length) await add(fresh);
        await markRead();
      } catch (e) { if (e instanceof ApiError && [401, 403].includes(e.status)) return; }
    }
  })();
}
