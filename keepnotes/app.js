(() => {
'use strict';
const $ = (s) => document.querySelector(s);
const el = (tag, props = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') e.className = v; else if (k === 'text') e.textContent = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v); else e.setAttribute(k, v);
  }
  kids.forEach((c) => c && e.append(c));
  return e;
};

// ---------- state ----------
const S = { ready: false, tree: { notebooks: [], sections: [], pages: [] },
  nb: null, sec: null, page: null, data: null, tool: 'text', lastBox: null, timer: null, saving: false,
  unlocks: {} /* 'kind:id' -> unlock token; memory only, so a reload or auto-lock re-locks everything */ };
const closedIds = () => { try { return JSON.parse(localStorage.getItem('kn-closed')) || []; } catch { return []; } };
const setClosed = (id, on) => { const l = closedIds().filter((x) => x !== id); if (on) l.push(id); try { localStorage.setItem('kn-closed', JSON.stringify(l)); } catch {} };
const openNotebooks = () => { const c = closedIds(); return S.tree.notebooks.filter((n) => !c.includes(n.id)); };
const uid = () => Math.random().toString(36).slice(2, 9);

// ---------- api ----------
// Everything runs on this device: Store (store.js) is the notebook database, encryption included.
let autoHook = null;   // set by the "autosave to a file" code below
let autoFlushing = false;   // true while autosave itself is saving the open page: that is not a new change
async function api(method, url, body) {
  // a deleted or newly locked page must not leave readable copies behind
  if (method === 'DELETE' || url === '/lock') { const out = await apiCall(method, url, body); await purgeHistory().catch(() => {}); return out; }
  return apiCall(method, url, body);
}
async function apiCall(method, url, body) {
  if (method !== 'GET' && url !== '/unlock' && url !== '/import' && autoHook && !autoFlushing) autoHook();
  return Store.call(method, url, body, Object.values(S.unlocks));
}

// ---------- sanitizer (strip scripts / handlers from pasted or loaded HTML) ----------
const OK_PROPS = /^(color|background(-color)?|font-(weight|style|size|family)|text-(align|decoration(-line)?)|vertical-align|width|height|min-width|min-height|max-width|margin-(left|right)|padding(-(top|right|bottom|left))?|border(-(top|right|bottom|left))?(-(width|style|color))?|border-collapse|table-layout|line-height|white-space|--(bw|bs|bc|pad|band))$/;
function safeStyle(css, keep) {
  return css.split(';').map((d) => {
    const i = d.indexOf(':'); if (i < 0) return '';
    const p = d.slice(0, i).trim().toLowerCase(), v = d.slice(i + 1).trim();
    if (!OK_PROPS.test(p) || /url\s*\(|expression|javascript|@import|[<>]/i.test(v) || (keep && !keep.test(p))) return '';
    return p + ':' + v;
  }).filter(Boolean).join(';');
}
function sanitizeDoc(html) {
  const doc = new DOMParser().parseFromString('<body>' + html + '</body>', 'text/html');
  doc.querySelectorAll('script,style,iframe,object,embed,link,meta,form,base').forEach((n) => n.remove());
  doc.body.querySelectorAll('*').forEach((n) => {
    [...n.attributes].forEach((a) => {
      const name = a.name.toLowerCase(), val = a.value.slice(0, 40).trim().toLowerCase();   // only the start matters; attachments are huge data: URLs
      if (name.startsWith('on') || ((name === 'href' || name === 'src' || name === 'xlink:href') && /^(javascript|vbscript|data:text\/html)/.test(val))) n.removeAttribute(a.name);
    });
    if (n.hasAttribute('style')) { const st = safeStyle(n.getAttribute('style')); if (st) n.setAttribute('style', st); else n.removeAttribute('style'); }
  });
  return doc;
}
const sanitize = (html) => sanitizeDoc(html).body.innerHTML;
const sanitizeNodes = (html) => [...sanitizeDoc(html).body.childNodes];   // for loading a page: no second serialise and parse of big pages

// ---------- password dialogs & locks ----------
// Generic modal. `submit(values, buttonValue)` may return an error string to keep the dialog open.
function modal({ title, text = '', fields = [], buttons }) {
  return new Promise((resolve) => {
    const m = $('#modal'), f = $('#mFields'), bt = $('#mBtns'), err = $('#mErr');
    $('#mTitle').textContent = title; $('#mText').textContent = text; err.textContent = '';
    f.replaceChildren(); bt.replaceChildren();
    const inputs = fields.map((x) => { const i = el('input', { type: 'password', placeholder: x.label, 'aria-label': x.label, autocomplete: 'off' }); f.append(i); return i; });
    const close = (v) => { m.classList.add('hidden'); m.onkeydown = null; resolve(v); };
    let busy = false;
    buttons.forEach((b) => bt.append(el('button', { type: 'button', class: [b.primary && 'primary', b.typed && 'typed'].filter(Boolean).join(' '), text: b.label, onclick: async () => {
      if (busy) return;
      const values = inputs.map((i) => i.value);
      if (b.submit) { busy = true; const e = await b.submit(values); busy = false; if (e) { err.textContent = e; inputs[0]?.focus(); return; } }
      close({ value: b.value, values });
    } })));
    $('#modalForm').onsubmit = (e) => { e.preventDefault(); ((inputs[0]?.value && bt.querySelector('.typed')) || bt.querySelector('.primary'))?.click(); };
    m.onkeydown = (e) => { if (e.key === 'Escape') close(null); };
    m.classList.remove('hidden'); ((bt.querySelector('.typed:not(.primary)') && bt.querySelector('.primary')) || inputs[0] || bt.querySelector('.primary') || bt.querySelector('button')).focus();
  });
}
const CANCEL = { label: 'Cancel', value: 'cancel' };
const KIND = { notebook: 'notebook', section: 'group', page: 'page' };   // what each level is called on screen
const apiKind = { notebook: 'notebooks', section: 'sections', page: 'pages' };
// A lock change can be blocked because another lock above or below must be open to (re-)encrypt the notes involved.
const lockErr = (e, kind) => (e.locked ? `First unlock ${e.locked.name ? `"${e.locked.name}"` : `the locked ${KIND[e.locked.kind]}`} (it protects notes inside or above this ${KIND[kind]}), then try again.` : e.message);
const lockIcon = (it) => (it && it.locked ? (it.open ? '🔓 ' : '🔒 ') : '');

// ---------- read-only mode: stops accidental edits until it is switched off ----------
function RO() { return document.body.classList.contains('readonly'); }
let roToastAt = 0;
let pzk = 1;   // page zoom (0.5 to 1): only the page is drawn smaller; pointer positions are divided by it
function roNote() {
  if (Date.now() - roToastAt < 3000) return; roToastAt = Date.now();
  showRoBanner();   // the same bar, with its "Turn off to edit" button, for a moment
}
function toast(text, action) {   // action = { label, run }: a button on the toast (for example Undo)
  document.querySelectorAll('.kn-toast').forEach((x) => x.remove());
  const t = el('div', { class: 'kn-toast' }, el('span', { text }));
  if (action) t.append(el('button', { type: 'button', class: 'kn-toast-act', text: action.label, onclick: () => { t.remove(); action.run(); } }));
  document.body.append(t); setTimeout(() => t.remove(), action ? 9000 : 3200);
}
function setUnlock(kind, id, token) { S.unlocks[kind + ':' + id] = token; bumpIdle(true); if (typeof updateLockAll === 'function') try { updateLockAll(); } catch { } }
function dropUnlock(kind, id) { delete S.unlocks[kind + ':' + id]; }

// ---------- fingerprint / passkey unlock ----------
// The password stays the real key. This only keeps a copy of it that the fingerprint (Android) or a passkey (computer) can open.
const Bio = (() => {
  const app = window.AndroidBridge, store = () => { try { return JSON.parse(localStorage.getItem('kn-bio') || '{}'); } catch { return {}; } };
  const save = (o) => { try { localStorage.setItem('kn-bio', JSON.stringify(o)); } catch { } };
  const b64 = (u) => btoa(String.fromCharCode(...u)), unb64 = (t) => Uint8Array.from(atob(t), (c) => c.charCodeAt(0));
  const enc = new TextEncoder(), fail = (m) => Object.assign(new Error(m), { bioMsg: m });
  const pending = new Map();
  window.keepnoteBio = (req, ok, data) => { const p = pending.get(req); pending.delete(req); if (p) ok ? p.res(data) : p.rej(fail(data)); };
  const call = (fn) => new Promise((res, rej) => { const req = uid() + uid(); pending.set(req, { res, rej }); try { fn(req); } catch (e) { pending.delete(req); rej(fail('Fingerprint unlock is not available.')); } });
  const phone = !!(app && app.bioAvailable && app.bioAvailable());
  const web = !app && window.isSecureContext && !!window.PublicKeyCredential && !!navigator.credentials;
  async function prfKey(credId, salt) {
    const a = await navigator.credentials.get({ publicKey: { challenge: crypto.getRandomValues(new Uint8Array(32)), allowCredentials: [{ type: 'public-key', id: credId }],
      userVerification: 'required', timeout: 60000, extensions: { prf: { eval: { first: salt } } } } });
    const r = a.getClientExtensionResults().prf?.results?.first;
    if (!r) throw fail('This passkey cannot be used to unlock notes. Use your password.');
    const base = await crypto.subtle.importKey('raw', r, 'HKDF', false, ['deriveKey']);
    return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: enc.encode('keepnotes-passkey') }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  }
  const wrap = (e) => (e.bioMsg ? e : fail(e.name === 'NotAllowedError' ? 'Cancelled, or not allowed by the device.' : e.message || 'Unlock with passkey did not work.'));
  return {
    kind: phone ? 'phone' : web ? 'web' : null,
    name: phone ? 'fingerprint' : 'passkey',
    label: phone ? '👆 Use fingerprint' : '👆 Use passkey',
    who: phone ? 'anyone whose fingerprint is registered on this phone' : 'anyone who can unlock this computer (or holds the passkey)',
    has: (key) => (phone ? !!app.bioHas(key) : !!store()[key]),
    forget(key) { if (phone) app.bioForget(key); else { const o = store(); delete o[key]; save(o); } },
    async enroll(key, password, label) {
      if (phone) return call((req) => app.bioEnroll(req, key, password));
      try {
        const cred = await navigator.credentials.create({ publicKey: { rp: { name: 'KeepNotes' }, user: { id: crypto.getRandomValues(new Uint8Array(16)), name: 'keepnotes', displayName: 'KeepNotes: ' + label },
          challenge: crypto.getRandomValues(new Uint8Array(32)), pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }], timeout: 60000,
          authenticatorSelection: { userVerification: 'required', residentKey: 'preferred' }, extensions: { prf: {} } } });
        if (!cred.getClientExtensionResults().prf?.enabled) throw fail('This browser or device does not support unlocking with a passkey (it needs the PRF feature). Use your password.');
        const salt = crypto.getRandomValues(new Uint8Array(32)), id = new Uint8Array(cred.rawId), key2 = await prfKey(id, salt), iv = crypto.getRandomValues(new Uint8Array(12));
        const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key2, enc.encode(password)));
        const o = store(); o[key] = { id: b64(id), salt: b64(salt), iv: b64(iv), ct: b64(ct) }; save(o);
      } catch (e) { throw wrap(e); }
    },
    async get(key) {
      if (phone) return call((req) => app.bioUnlock(req, key));
      const e = store()[key]; if (!e) throw fail('Passkey unlock is not set up for this item on this browser.');
      try {
        const k = await prfKey(unb64(e.id), unb64(e.salt));
        return new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(e.iv) }, k, unb64(e.ct)));
      } catch (err) { throw wrap(err); }
    },
  };
})();
// Filed under the item's permanent id, so it survives reopening the notebook from its file.
function bioKey(kind, item) {
  const aad = item.aad || S.tree[kind + 's']?.find((x) => x.id === item.id)?.aad, old = kind + ':' + item.id, key = aad ? kind + ':' + aad : old;
  return Bio.kind && !Bio.has(key) && Bio.has(old) ? old : key;   // set up by an earlier version
}
async function bioUnlockItem(kind, item) {   // returns an error text, or nothing when it worked
  const key = bioKey(kind, item);
  try {
    const pw = await Bio.get(key);
    const j = await api('POST', '/unlock', { kind, id: item.id, password: pw });
    if (j.token) setUnlock(kind, item.id, j.token);
  } catch (e) {
    if (e.status === 403) { Bio.forget(key); return 'The password was changed since fingerprint unlock was set up, so it was turned off. Type the password.'; }
    if (e.locked) return 'An outer notebook or group must be unlocked first.';
    return e.bioMsg || e.message || 'That did not work. Type the password.';
  }
}
async function bioSetup(kind, item, label) {
  const key = bioKey(kind, item);
  const r = await modal({ title: `👆 Unlock with ${Bio.name} — ${label}`, fields: [{ label: 'Password (needed once to set this up)' }],
    text: `After this, ${Bio.who} will be able to open this ${KIND[kind]} on this device without typing the password. Your password still works, and you need it on another device or if this is turned off.`,
    buttons: [CANCEL, { label: 'Turn on', value: 'ok', primary: true, submit: async ([pw]) => {
      try {
        const j = await api('POST', '/unlock', { kind, id: item.id, password: pw }); if (j.token) setUnlock(kind, item.id, j.token);
        await Bio.enroll(key, pw, label);
      } catch (e) { return e.locked ? 'An outer notebook or group must be unlocked first.' : e.bioMsg || e.message; }
    } }] });
  if (r?.value === 'ok') { await loadTree(); renderAll(); alert(`Done. Next time you open "${label}" you can use the ${Bio.name} button.`); }
}

// Ask for the password of a locked item. Resolves true when the item is (now) open.
// With fingerprint/passkey unlock on, that prompt comes first; the password box is the fallback.
const bioNoKey = 'kn-bio-no';
const bioDeclined = (k) => { try { return !!JSON.parse(localStorage.getItem(bioNoKey) || '{}')[k]; } catch { return false; } };
const bioDecline = (k) => { try { const o = JSON.parse(localStorage.getItem(bioNoKey) || '{}'); o[k] = 1; localStorage.setItem(bioNoKey, JSON.stringify(o)); } catch {} };
async function ensureOpen(kind, item) {
  if (!item || !item.locked || item.open) return true;
  const key = bioKey(kind, item), label = item.name || item.title || 'Locked ' + KIND[kind];
  let note = '';
  if (Bio.kind && Bio.has(key)) {
    const err = await bioUnlockItem(kind, item);
    if (!err) { await loadTree(); return true; }
    note = ' ' + err;
  }
  let typed = '';
  const r = await modal({ title: '🔒 ' + label, text: `Enter the password to open this ${KIND[kind]}.${note}`, fields: [{ label: 'Password' }],
    buttons: [CANCEL, ...(Bio.kind && Bio.has(key) ? [{ label: Bio.label, value: 'bio', primary: true, submit: () => bioUnlockItem(kind, item) }] : []), { label: 'Unlock', value: 'ok', typed: true, primary: !(Bio.kind && Bio.has(key)), submit: async ([pw]) => {
      try { const j = await api('POST', '/unlock', { kind, id: item.id, password: pw }); if (j.token) setUnlock(kind, item.id, j.token); typed = pw; }
      catch (e) { if (e.locked) return 'An outer notebook or group must be unlocked first.'; return e.message; }
    } }] });
  if (!r || (r.value !== 'ok' && r.value !== 'bio')) return false;
  await loadTree();
  if (r.value === 'ok' && typed && Bio.kind && !Bio.has(key) && !bioDeclined(key)) {   // offer to skip typing next time (does not hold up opening)
    const pw = typed;
    setTimeout(async () => {
      const o = await modal({ title: `👆 Unlock with ${Bio.name} next time?`, text: `Open "${label}" with ${Bio.who} instead of typing the password. Your password still works, and you need it on another device.`,
        buttons: [{ label: 'Not now', value: 'no' }, { label: "Don't ask again", value: 'never' }, { label: 'Turn on', value: 'ok', primary: true, submit: async () => {
          try { await Bio.enroll(key, pw, label); } catch (e) { return e.bioMsg || e.message; }
        } }] });
      if (o?.value === 'never') bioDecline(key);
    }, 0);
  }
  typed = '';
  return true;
}

// Set / change / remove / lock-now menu for one item.
async function lockMenu(kind, item) {
  const label = item.name || item.title || KIND[kind], key = bioKey(kind, item);
  const cancelBtn = { label: 'Cancel', value: 'cancel' };
  try {
    if (!item.locked) {
      const r = await modal({ title: `Set password — ${label}`, text: `Notes inside this ${KIND[kind]} will be encrypted with this password. If you forget it they cannot be recovered by anyone, so keep it somewhere safe.`,
        fields: [{ label: 'New password (min 10 characters)' }, { label: 'Confirm password' }],
        buttons: [cancelBtn, { label: 'Set password', value: 'set', primary: true, submit: async ([a, b]) => {
          if (a.length < 10) return 'Password must be at least 10 characters (a short phrase of a few words works well)';
          if (a !== b) return 'Passwords do not match';
          try { const j = await api('PUT', '/lock', { kind, id: item.id, password: a }); setUnlock(kind, item.id, j.token); } catch (e) { return lockErr(e, kind); }
        } }] });
      if (r?.value === 'set') { await loadTree(); renderAll(); }
      return;
    }
    const pick = await modal({ title: `🔒 ${label}`, text: `This ${kind} is password protected.`,
      buttons: [cancelBtn, ...(item.open ? [{ label: 'Lock now', value: 'lock' }] : []), { label: 'Change password', value: 'change' }, { label: 'Remove password', value: 'remove' },
        ...(Bio.kind ? [Bio.has(key) ? { label: `Turn off ${Bio.name} unlock`, value: 'biooff' } : { label: `👆 Unlock with ${Bio.name}…`, value: 'bioon' }] : [])] });
    if (!pick || pick.value === 'cancel') return;
    if (pick.value === 'bioon') return bioSetup(kind, item, label);
    if (pick.value === 'biooff') { Bio.forget(key); return alert(`${Bio.name[0].toUpperCase() + Bio.name.slice(1)} unlock is turned off for "${label}".`); }
    if (pick.value === 'lock') {
      return lockNow(kind, item);
    }
    if (pick.value === 'change') {
      const r = await modal({ title: `Change password — ${label}`, fields: [{ label: 'Current password' }, { label: 'New password (min 10 characters)' }, { label: 'Confirm new password' }],
        buttons: [cancelBtn, { label: 'Change', value: 'ok', primary: true, submit: async ([c, a, b]) => {
          if (a.length < 10) return 'New password must be at least 10 characters';
          if (a !== b) return 'New passwords do not match';
          try { const j = await api('PUT', '/lock', { kind, id: item.id, current: c, password: a }); setUnlock(kind, item.id, j.token); Bio.forget(key); } catch (e) { return lockErr(e, kind); }
        } }] });
      if (r?.value === 'ok') { await loadTree(); renderAll(); }
    } else {
      const r = await modal({ title: `Remove password — ${label}`, text: `This ${kind} will be decrypted and anyone who opens KeepNotes on this device will be able to read it.`, fields: [{ label: 'Current password' }],
        buttons: [cancelBtn, { label: 'Remove password', value: 'ok', primary: true, submit: async ([c]) => {
          try { await api('PUT', '/lock', { kind, id: item.id, current: c, password: '' }); dropUnlock(kind, item.id); Bio.forget(key); } catch (e) { return lockErr(e, kind); }
        } }] });
      if (r?.value === 'ok') { await loadTree(); renderAll(); }
    }
  } catch (e) { alert(e.message); }
}

// After tokens were dropped: close whatever the user is looking at if it is locked again.
function leaveIfLocked() {
  const nb = S.tree.notebooks.find((n) => n.id === S.nb), sec = S.tree.sections.find((s) => s.id === S.sec), pg = S.tree.pages.find((p) => p.id === S.page);
  if (nb && nb.locked && !nb.open) { S.nb = null; S.sec = null; closePage(); }
  else if (sec && sec.locked && !sec.open) { S.sec = null; closePage(); }
  else if (pg && pg.locked && !pg.open) closePage();
}

// Auto-lock everything after 10 minutes without input.
const IDLE_MS = 5 * 60 * 1000; let idleTimer;   // locked items lock again after 5 minutes without use
let idleAt = 0;
function bumpIdle(force) { const t = Date.now(); if (force !== true && t - idleAt < 1000 && idleTimer) return; idleAt = t; clearTimeout(idleTimer); if (Object.keys(S.unlocks).length) idleTimer = setTimeout(autoLock, IDLE_MS); }
['pointerdown', 'keydown', 'wheel', 'touchstart', 'scroll'].forEach((ev) => document.addEventListener(ev, bumpIdle, true));
async function lockEverything(why) {
  if (!S.ready) return;
  await flush(); S.unlocks = {}; clearTimeout(idleTimer);
  try { await loadTree(); } catch { return; }
  leaveIfLocked(); renderAll(); updateLockAll();
  if (why) toast(why);
}
const autoLock = () => lockEverything('🔒 Locked again after 5 minutes without use.');
async function lockNow(kind, item) {
  await flush(); dropUnlock(kind, item.id); await loadTree(); leaveIfLocked(); renderAll(); updateLockAll();
  toast('🔒 Locked "' + (item.name || item.title || KIND[kind]) + '".');
}
// 🔓 in front of an unlocked item locks it again with one click; 🔒 shows it is locked
function lockPrefix(kind, item) {
  if (!item || !item.locked) return [];
  if (!item.open) return ['🔒 '];
  return [el('button', { type: 'button', class: 'lockNow', title: 'Lock now', 'aria-label': 'Lock now', text: '🔓', onclick: (e) => { e.stopPropagation(); lockNow(kind, item); } }), ' '];
}

// ---------- startup ----------
async function start() {
  navigator.storage?.persist?.().catch(() => {});   // ask the browser not to clear notes when space runs low
  try { await Store.init(); } catch (e) { alert('Could not open the notebook database on this device: ' + e.message); return; }
  S.ready = true;
  $('#app').classList.remove('hidden');
  try { await loadTree(); } catch (e) { alert(e.message); return; }
  renderAll();   // so the sidebar is there even if the first notebook's password prompt is cancelled
  if (S.pendingImport) return runPendingImport();
  const open = openNotebooks(), nb = open.find((n) => String(n.id) === localStorage.getItem('kn-last')) || open[0]; if (nb) selectNotebook(nb.id);
}
async function loadTree() { S.tree = await api('GET', '/tree'); }

// ---------- sidebar / tabs / page list ----------
function renderAll() { renderNotebooks(); renderSections(); renderPages(); }

function renderNotebooks() {
  const ul = $('#notebookList'); ul.replaceChildren();
  openNotebooks().forEach((n) => {
    ul.append(el('li', { class: n.id === S.nb ? 'active' : '', onclick: () => selectNotebook(n.id) },
      el('span', { class: 'dot', style: 'background:' + n.color }),
      el('span', { class: 'name' }, ...lockPrefix('notebook', n), n.name),
      el('span', { class: 'row-actions' },
        el('button', { text: '⬇', title: 'Save as a .keepnote file', onclick: (e) => { e.stopPropagation(); exportNotebook(n); } }),
        el('button', { text: '🔒', title: 'Password…', onclick: (e) => { e.stopPropagation(); lockMenu('notebook', n); } }),
        el('button', { text: '✎', title: 'Rename', onclick: (e) => { e.stopPropagation(); rename('notebooks', n); } }),
        el('button', { text: '✕', title: 'Close notebook', onclick: (e) => { e.stopPropagation(); closeNotebook(n); } }))));
  });
  const closed = S.tree.notebooks.filter((n) => closedIds().includes(n.id));
  if (closed.length) ul.append(el('li', { class: 'muted', text: 'Closed (click to reopen)', onclick: (e) => e.stopPropagation() }));
  closed.forEach((n) => ul.append(el('li', { onclick: () => { setClosed(n.id, false); selectNotebook(n.id); renderNotebooks(); } },
    el('span', { class: 'dot', style: 'background:' + n.color }),
    el('span', { class: 'name muted', text: lockIcon(n) + n.name }),
    el('span', { class: 'row-actions' },
      el('button', { text: '🗑', title: 'Delete permanently', onclick: (e) => { e.stopPropagation(); remove('notebooks', n, 'notebook and everything in it'); } })))));
  const cur = S.tree.notebooks.find((n) => n.id === S.nb);
  $('#nbName').textContent = cur ? lockIcon(cur) + cur.name : 'Notebooks';
  $('#nbDot').style.background = cur ? cur.color : 'transparent';
}
function renderSections() {
  const box = $('#sectionTabs'); box.replaceChildren();
  S.tree.sections.filter((s) => s.notebook_id === S.nb).forEach((s) => {
    box.append(el('div', { class: 'tab' + (s.id === S.sec ? ' active' : ''), style: '--c:' + s.color, onclick: () => selectSection(s.id), oncontextmenu: (e) => { e.preventDefault(); groupMenu(e.clientX, e.clientY, s); } },
      el('span', {}, ...lockPrefix('section', s), s.name),
      el('span', { class: 'row-actions' },
        el('button', { text: '⋯', title: 'Group menu', 'aria-label': 'Group menu', 'aria-haspopup': 'menu', onclick: (e) => { e.stopPropagation(); const r = e.currentTarget.getBoundingClientRect(); groupMenu(r.left, r.bottom + 4, s); } }))));
  });
  $('#addSection').disabled = !S.nb;
  drawGroupBtn(); fitTabs(); if (typeof groupRail !== 'undefined' && groupRail.classList.contains('open')) drawGroupList();
}
// When the group tabs do not fit, they fold into one button: the open group's name, with a list of all groups.
const grpBtn = el('button', { id: 'grpBtn', type: 'button', class: 'hidden', title: 'All groups', 'aria-haspopup': 'menu' });
const grpMore = el('button', { id: 'grpMore', type: 'button', class: 'hidden', title: 'Group menu', 'aria-label': 'Group menu', text: '⋯' });
const grpPick = el('div', { id: 'grpPick', class: 'hidden', role: 'menu' });
$('#tabsWrap').prepend(grpBtn, grpMore); document.body.append(grpPick);
function drawGroupBtn() {
  const cur = S.tree.sections.find((s) => s.id === S.sec);
  grpBtn.replaceChildren(el('span', { class: 'gic', text: '📁' }), el('span', { class: 'gnm' }, ...(cur ? [...lockPrefix('section', cur), cur.name] : ['Groups'])), el('span', { class: 'gcv', text: '▾' }));
  grpBtn.style.setProperty('--c', cur?.color || 'var(--accent)');
}
function fitTabs() {
  const wrap = $('#tabsWrap'), tabs = $('#sectionTabs');
  wrap.classList.remove('folded'); grpBtn.classList.add('hidden'); grpMore.classList.add('hidden');
  const over = tabs.scrollWidth > tabs.clientWidth + 1;
  wrap.classList.toggle('folded', over); grpBtn.classList.toggle('hidden', !over); grpMore.classList.toggle('hidden', !over || !S.sec);
  if (!over) closeGrpPick();
}
function closeGrpPick() { grpPick.classList.add('hidden'); }
grpBtn.onclick = () => {
  if (!grpPick.classList.contains('hidden')) return closeGrpPick();
  grpPick.replaceChildren(...S.tree.sections.filter((s) => s.notebook_id === S.nb).map((s) => el('button', { type: 'button', role: 'menuitem', class: s.id === S.sec ? 'on' : '', style: '--c:' + s.color, onclick: () => { closeGrpPick(); selectSection(s.id); } },
    el('span', { class: 'dot' }), el('span', {}, ...lockPrefix('section', s), s.name))));
  const r = grpBtn.getBoundingClientRect();
  grpPick.style.left = Math.max(8, Math.min(r.left, innerWidth - 250)) + 'px'; grpPick.style.top = r.bottom + 4 + 'px';
  grpPick.style.maxHeight = innerHeight - r.bottom - 16 + 'px'; grpPick.classList.remove('hidden');
  grpPick.querySelector('.on')?.scrollIntoView({ block: 'nearest' });
};
grpMore.onclick = () => { const s = S.tree.sections.find((x) => x.id === S.sec); if (!s) return; const r = grpMore.getBoundingClientRect(); groupMenu(r.left, r.bottom + 4, s); };
document.addEventListener('pointerdown', (e) => { if (!e.target.closest('#grpPick,#grpBtn')) closeGrpPick(); }, true);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeGrpPick(); });
new ResizeObserver(() => fitTabs()).observe($('#tabsWrap'));
// Long groups are drawn in chunks, so a group with thousands of pages stays fast. The open page is always drawn.
const PAGE_CHUNK = 100;
let pageShown = PAGE_CHUNK, pageShownSec = null;
const pageMore = el('li', { class: 'more', role: 'button', tabindex: '0' });
const pageRow = (p) => el('li', { class: p.id === S.page ? 'active' : '', onclick: () => openPage(p.id), oncontextmenu: (e) => { e.preventDefault(); pageMenu(e.clientX, e.clientY, p); } },
  el('span', { class: 'name' }, ...(p.hidden ? ['🔒 Locked page'] : [...lockPrefix('page', p), p.title || 'Untitled page'])),
  el('span', { class: 'row-actions' },
    ...((p.hidden && !p.locked) ? [] : [el('button', { text: '🔒', title: 'Password…', onclick: (e) => { e.stopPropagation(); lockMenu('page', p); } })]),
    ...((p.hidden && !p.locked) ? [] : [el('button', { text: '⇄', title: 'Move to another group', onclick: (e) => { e.stopPropagation(); chooseGroup(p); } })]),
    el('button', { text: '✕', title: 'Delete', onclick: (e) => { e.stopPropagation(); remove('pages', p, 'page'); } })));
function renderPages() {
  const ul = $('#pages'); ul.replaceChildren(); pageIO.disconnect();
  const list = S.tree.pages.filter((p) => p.section_id === S.sec);
  if (pageShownSec !== S.sec) { pageShownSec = S.sec; pageShown = PAGE_CHUNK; }
  const at = list.findIndex((p) => p.id === S.page);
  if (at >= pageShown) pageShown = Math.ceil((at + 1) / PAGE_CHUNK) * PAGE_CHUNK;   // the open page is always in the list
  const frag = document.createDocumentFragment();
  list.slice(0, pageShown).forEach((p) => frag.append(pageRow(p)));
  ul.append(frag);
  const left = list.length - pageShown;
  if (left > 0) {
    pageMore.textContent = `Show more (${left} more pages)`;
    pageMore.onclick = () => { pageShown += PAGE_CHUNK; renderPages(); };
    ul.append(pageMore); pageIO.observe(pageMore);   // scrolling to the end loads the next chunk by itself
  }
  $('#addPage').disabled = !S.sec;
}
const pageIO = new IntersectionObserver((es) => { if ($('#pageList').classList.contains('open') && es.some((e) => e.isIntersecting)) pageMore.click(); }, { root: $('#pageList'), rootMargin: '200px' });

async function closeNotebook(n) {
  await flush();
  if (S.nb === n.id) await rememberSettings(n.id);
  setClosed(n.id, true); dropUnlock('notebook', n.id);
  if (S.nb === n.id) {
    S.nb = null; S.sec = null; closePage();
    const next = openNotebooks()[0]; renderAll(); if (next) return selectNotebook(next.id);
  }
  renderAll();
}
async function selectNotebook(id) {
  closeNbMenu(); await flush();
  const previous = S.nb;
  if (previous && previous !== id && S.tree.notebooks.some((n) => n.id === previous)) await rememberSettings(previous);
  if (!(await ensureOpen('notebook', S.tree.notebooks.find((n) => n.id === id)))) return;
  if (previous !== id) {
    const { aad } = await api('GET', '/notebooks/' + id + '/aad');
    if (readPrefs()[aad]) useSettings({ aad }); else if (previous) applyRO(false);
    offerBar.classList.add('hidden');
    try { localStorage.setItem('kn-last', id); } catch {}
  }
  setClosed(id, false); S.nb = id;
  const first = S.tree.sections.find((s) => s.notebook_id === id && (!s.locked || s.open));   // don't pop a prompt for a locked section
  S.sec = null; closePage(); renderNotebooks();
  if (first) selectSection(first.id); else renderAll();
}
async function selectSection(id) {
  if (S.sec !== id) await flush();
  if (!(await ensureOpen('section', S.tree.sections.find((s) => s.id === id)))) return;
  S.sec = id; renderSections();
  // open the first page that doesn't need its own password, so selecting a section never pops a prompt
  const pgs = S.tree.pages.filter((p) => p.section_id === id && !p.hidden && (!p.locked || p.open));
  if (pgs.length) openPage(pgs[0].id); else { closePage(); renderPages(); }
}

async function rename(kind, item) {
  if (RO()) return roNote();
  const one = kind.slice(0, -1);
  if (!(await ensureOpen(one, item))) return;
  const name = prompt('Name:', item.name ?? item.title); if (!name || !name.trim()) return;
  await api('PATCH', `/${kind}/${item.id}`, { name: name.trim() });
  await loadTree(); renderAll();
}
async function remove(kind, item, what) {
  if (RO()) return roNote();
  if (!(await ensureOpen(kind.slice(0, -1), item))) return;
  const soft = kind !== 'notebooks';   // pages and groups go to the recycle bin and can be brought back
  if (!soft && !confirm(`Delete this ${what}? This can't be undone.`)) return;
  await flush();
  await api('DELETE', `/${kind}/${item.id}`);
  if (kind === 'notebooks') setClosed(item.id, false);
  await loadTree();
  if (soft) toast(kind === 'pages' ? 'Page moved to the Recycle Bin' : 'Group moved to the Recycle Bin', { label: 'Undo', run: async () => {
    try { await api('POST', '/trash/restore', { kind: kind === 'pages' ? 'page' : 'section', id: item.id }); } catch (e) { return alert(e.message); }
    await loadTree();
    if (kind === 'sections') await selectSection(item.id);
    else { if (S.sec !== item.section_id) await selectSection(item.section_id); await openPage(item.id); }
    renderAll();
  } });
  if (kind === 'notebooks' && S.nb === item.id) { S.nb = null; S.sec = null; closePage(); const n = openNotebooks()[0]; if (n) return selectNotebook(n.id); }
  if (kind === 'sections' && S.sec === item.id) { S.sec = null; closePage(); const s = S.tree.sections.find((x) => x.notebook_id === S.nb); if (s) return selectSection(s.id); }
  if (kind === 'pages' && S.page === item.id) { closePage(); const p = S.tree.pages.find((x) => x.section_id === S.sec); if (p) return openPage(p.id); }
  renderAll();
}

// ---------- move a page to any group in any open notebook ----------
const moveDlg = el('div', { id: 'moveDlg', class: 'hidden', onclick: (e) => { if (e.target === moveDlg) moveDlg.classList.add('hidden'); } });
document.body.append(moveDlg);
function chooseGroup(p) {
  const list = el('div', { class: 'card' }, el('h3', { text: 'Move or copy “' + (p.title || 'Untitled page') + '” to' }));
  const go = (fn) => () => { moveDlg.classList.add('hidden'); fn(); };
  openNotebooks().forEach((n) => {
    list.append(el('div', { class: 'muted', text: lockIcon(n) + n.name }));
    S.tree.sections.filter((s) => s.notebook_id === n.id).forEach((s) => list.append(el('div', { class: 'mvRow' },
      el('span', { class: 'mvName', text: lockIcon(s) + s.name + (s.id === p.section_id ? ' (this group)' : '') }),
      ...(s.id === p.section_id ? [] : [el('button', { type: 'button', text: 'Move', onclick: go(() => movePage(p, n, s)) })]),
      el('button', { type: 'button', text: 'Copy', onclick: go(() => copyPage(p, n, s)) }))));
  });
  list.append(el('button', { type: 'button', text: 'Cancel', onclick: () => moveDlg.classList.add('hidden') }));
  moveDlg.replaceChildren(list); moveDlg.classList.remove('hidden'); drawers();
}
// A copy is a new page in the target group (read here, so it works for locked pages too once they are open).
async function copyPage(p, toNb, toSec) {
  if (RO()) return roNote();
  await flush();
  if (!(await ensureOpen('page', p)) || !(await ensureOpen('notebook', toNb)) || !(await ensureOpen('section', toSec))) return;
  try {
    const src = await api('GET', '/pages/' + p.id);
    const n = await api('POST', '/pages', { section_id: toSec.id, title: src.title });
    await api('PUT', '/pages/' + n.id, { title: src.title, content: src.content, plain: plainOf(src.content), tags: src.tags || [] });
  } catch (e) { alert(e.message); return; }
  await loadTree(); renderAll();
  setState('Copied to ' + toNb.name + ' › ' + toSec.name);
}
async function movePage(p, toNb, toSec) {
  if (RO()) return roNote();
  await flush();
  const fromSec = S.tree.sections.find((s) => s.id === p.section_id), fromNb = S.tree.notebooks.find((n) => n.id === fromSec.notebook_id);
  if (!(await ensureOpen('page', p)) || !(await ensureOpen('notebook', toNb)) || !(await ensureOpen('section', toSec))) return;
  if ((fromNb.locked || fromSec.locked) && !(toNb.locked || toSec.locked || p.locked)
    && !confirm('The new group has no password, so this page will no longer be protected. Move it?')) return;
  const wasOpen = S.page === p.id;
  try { await api('PUT', '/pages/' + p.id, { section_id: toSec.id }); } catch (e) { alert(e.message); return; }
  if (wasOpen) closePage();
  await loadTree(); renderAll();
  const next = S.tree.pages.find((x) => x.section_id === S.sec && !x.hidden && (!x.locked || x.open));
  if (wasOpen && next) await openPage(next.id);
  setState('Moved to ' + toNb.name + ' › ' + toSec.name);
}

// ---------- print / save as PDF ----------
// The page is drawn again as plain, static content (text boxes where you put them, scaled to fit the paper) in a hidden area that only
// the printer sees. "Save as PDF" is one of the choices in the print dialog on a computer and on Android.
const printRoot = el('div', { id: 'printRoot', 'aria-hidden': 'true' }); document.body.append(printRoot);
const PRINT_W = 680;   // usable paper width in CSS pixels (A4 or Letter with 12 mm margins)
function printPageEl(d, where) {
  const cv = el('div', { class: 'ppCanvas' }), frame = el('div', { class: 'ppFrame' }, cv);
  let w = 0;
  (d.content.boxes || []).forEach((b) => {
    const body = el('div', { class: 'body' }); body.replaceChildren(...sanitizeNodes(b.html || ''));
    body.querySelectorAll('.kn-att a.kn-file').forEach((x) => { if (!x.parentElement.querySelector('audio,video')) asTile(x); });
    const bx = el('div', { class: 'ppBox' }, body); bx.style.left = b.x + 'px'; bx.style.top = b.y + 'px'; bx.style.width = b.w + 'px'; cv.append(bx); w = Math.max(w, b.x + b.w);
  });
  const strokes = d.content.strokes || [];
  if (strokes.length) {
    const svg = document.createElementNS(NS, 'svg'); svg.setAttribute('class', 'ppInk'); svg.style.overflow = 'visible';
    strokes.forEach((s) => { svg.append(strokeEl(s)); s.pts.forEach(([x]) => { w = Math.max(w, x); }); }); cv.prepend(svg);
  }
  const tags = (d.tags || []).length ? ' · 🏷 ' + d.tags.join(', ') : '';
  const sec = el('section', { class: 'pp' }, el('h1', { class: 'ppTitle', text: d.title || 'Untitled page' }), el('div', { class: 'ppMeta', text: where + tags }), frame);
  sec._w = w; return sec;
}
function fitPrint(sec) {   // measured while it is laid out off-screen: scale wide pages down to the paper width
  const frame = sec.querySelector('.ppFrame'), cv = frame.firstChild; let h = 0;
  cv.querySelectorAll('.ppBox').forEach((b) => { h = Math.max(h, b.offsetTop + b.offsetHeight); });
  cv.querySelectorAll('.ppInk path').forEach((p) => { h = Math.max(h, p.getBBox().y + p.getBBox().height); });
  const cw = Math.max(sec._w + 10, 100), k = Math.min(1, PRINT_W / cw), ch = h + 10;
  cv.style.width = cw + 'px'; cv.style.height = ch + 'px'; cv.style.transform = `scale(${k})`;
  frame.style.width = cw * k + 'px'; frame.style.height = ch * k + 'px';
}
function endPrint() { if (!document.body.classList.contains('printing')) return; document.body.classList.remove('printing'); printRoot.replaceChildren(); }
window.addEventListener('afterprint', endPrint);
async function printPages(list, label) {
  closeCtx(); if (!list.length) return alert('There is nothing to print here.');
  await flush(); endPrint();
  let n = 0, skipped = 0;
  for (const p of list) {
    if (p.hidden && !p.locked) { skipped++; continue; }
    if (!(await ensureOpen('page', p))) { skipped++; continue; }
    let d; try { d = await api('GET', '/pages/' + p.id); } catch (e) { if (e.locked) { skipped++; continue; } throw e; }
    const sec = S.tree.sections.find((s) => s.id === p.section_id), nb = sec && S.tree.notebooks.find((x) => x.id === sec.notebook_id);
    printRoot.append(printPageEl(d, nb && sec ? `${nb.name} › ${sec.name}` : '')); n++;
  }
  if (!n) return;
  document.body.classList.add('printing');
  await Promise.all([...printRoot.querySelectorAll('img')].map((i) => (i.decode ? i.decode().catch(() => {}) : null)));
  printRoot.querySelectorAll('.pp').forEach(fitPrint);
  if (skipped) toast(`${skipped} locked page${skipped === 1 ? '' : 's'} skipped`);
  document.title = label || 'KeepNotes';
  if (window.AndroidBridge?.printPage) window.AndroidBridge.printPage(label || 'KeepNotes');
  else window.print();
  document.addEventListener('pointerdown', () => setTimeout(endPrint, 600), { once: true, capture: true });   // some phones send no "afterprint"
}
document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'p' && S.page && S.data) {
    e.preventDefault(); const p = S.tree.pages.find((x) => x.id === S.page); if (p) printPages([p], p.title);
  }
});

// ---------- recycle bin ----------
const binDlg = el('div', { id: 'binDlg', class: 'hidden', onclick: (e) => { if (e.target === binDlg) binDlg.classList.add('hidden'); } });
document.body.append(binDlg);
async function openBin() {
  const close = () => binDlg.classList.add('hidden');
  let data; try { data = await api('GET', '/trash'); } catch (e) { return alert(e.message); }
  const day = 864e5, card = el('div', { class: 'card' }, el('h3', { text: '🗑 Recycle Bin' }),
    el('p', { class: 'muted', text: `Deleted pages and groups are kept for ${data.days} days, then removed for good.` }));
  const after = async (msg) => { await loadTree(); renderAll(); await purgeHistory().catch(() => {}); if (msg) toast(msg); openBin(); };
  const act = (fn, msg) => async () => { if (RO()) return roNote(); try { await fn(); } catch (e) { return alert(e.status === 423 ? 'Unlock its password first (open the notebook or group in the normal view), then try again.' : e.message); } after(msg); };
  if (!data.items.length) card.append(el('p', { text: 'The Recycle Bin is empty.' }));
  data.items.forEach((it) => {
    const age = Math.floor((Date.now() - it.deleted_at) / day), left = Math.max(0, data.days - age);
    const name = it.kind === 'page' ? (it.hidden ? '🔒 Locked page' : (it.title || 'Untitled page')) : it.name + (it.count ? ` (${it.count} page${it.count === 1 ? '' : 's'})` : '');
    const where = it.kind === 'page' ? `${it.notebook} › ${it.section}` : it.notebook;
    card.append(el('div', { class: 'binRow' },
      el('div', { class: 'binTxt' }, el('b', { text: (it.kind === 'page' ? '📄 ' : '📁 ') + name }), el('small', { text: `${where} · deleted ${age ? age + ' day' + (age === 1 ? '' : 's') + ' ago' : 'today'} · ${left} day${left === 1 ? '' : 's'} left` })),
      el('button', { type: 'button', text: 'Restore', onclick: act(() => api('POST', '/trash/restore', { kind: it.kind, id: it.id }), 'Restored') }),
      el('button', { type: 'button', class: 'danger', text: 'Delete forever', onclick: act(async () => { if (confirm('Delete this for good? This can\'t be undone.')) await api('POST', '/trash/purge', { kind: it.kind, id: it.id }); }) })));
  });
  card.append(el('div', { class: 'foot' },
    el('button', { type: 'button', class: 'danger', text: 'Empty Recycle Bin', ...(data.items.length ? {} : { disabled: true }), onclick: act(async () => {
      if (!confirm('Delete everything in the Recycle Bin for good? This can\'t be undone.')) return;
      const r = await api('POST', '/trash/empty'); if (r.skipped) alert(`${r.skipped} password-protected item(s) were kept. Unlock them first to delete them.`);
    }) }),
    el('button', { type: 'button', text: 'Close', onclick: close })));
  binDlg.replaceChildren(card); binDlg.classList.remove('hidden');
}

// ---------- right-click menu on a page ----------
let pageClip = null;   // { id, cut }
const ctxMenu = el('div', { id: 'ctxMenu', class: 'hidden', role: 'menu' });
document.body.append(ctxMenu);
const closeCtx = () => ctxMenu.classList.add('hidden');
['pointerdown', 'wheel', 'resize'].forEach((ev) => window.addEventListener(ev, (e) => { if (!(e.target instanceof Node) || !ctxMenu.contains(e.target)) closeCtx(); }, true));
window.addEventListener('blur', (e) => { if (e.target === window) closeCtx(); });   // only when the whole window loses focus, not when focus moves to a menu item
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeCtx(); }, true);
async function newPageHere() {
  if (RO()) return roNote();
  if (!S.sec) return;
  $('#addPage').click();
}
async function movePageBy(p, d) {
  if (RO()) return roNote();
  const ids = S.tree.pages.filter((x) => x.section_id === p.section_id).map((x) => x.id), i = ids.indexOf(p.id), j = i + d;
  if (i < 0 || j < 0 || j >= ids.length) return;
  [ids[i], ids[j]] = [ids[j], ids[i]];
  try { await api('PUT', `/sections/${p.section_id}/order`, { ids }); } catch (e) { return alert(e.message); }
  await loadTree(); renderPages();
}
// ---------- right-click (or long-press) menu on a group tab ----------
const GROUP_COLORS = ['#2b7cd3', '#7719aa', '#1f8a4c', '#d9730d', '#c4314b', '#008080', '#8a6d1d', '#5c6b7a'];
const groupsOf = (nb) => S.tree.sections.filter((s) => s.notebook_id === nb);
async function reloadGroups(msg) { await loadTree(); renderAll(); if (msg) setState(msg); }
async function moveGroupBy(s, d) {
  const ids = groupsOf(s.notebook_id).map((x) => x.id), i = ids.indexOf(s.id), j = i + d;
  if (j < 0 || j >= ids.length || !(await ensureOpen('notebook', S.tree.notebooks.find((n) => n.id === s.notebook_id)))) return;
  [ids[i], ids[j]] = [ids[j], ids[i]];
  try { await api('PUT', `/notebooks/${s.notebook_id}/section-order`, { ids }); } catch (e) { return alert(e.message); }
  await reloadGroups();
}
async function colorGroup(s, color) {
  if (!(await ensureOpen('section', s))) return;
  await api('PATCH', '/sections/' + s.id, { color }); await reloadGroups();
}
function pickFrom(title, rows) {
  const card = el('div', { class: 'card' }, el('h3', { text: title }), ...rows,
    el('button', { type: 'button', text: 'Cancel', onclick: () => moveDlg.classList.add('hidden') }));
  moveDlg.replaceChildren(card); moveDlg.classList.remove('hidden');
}
const pickRow = (name, ...actions) => el('div', { class: 'mvRow' }, el('span', { class: 'mvName', text: name }),
  ...actions.map(([text, fn]) => el('button', { type: 'button', text, onclick: () => { moveDlg.classList.add('hidden'); fn(); } })));
function moveOrCopyGroup(s) {
  pickFrom('Move or copy “' + s.name + '” to', openNotebooks().map((n) => pickRow(lockIcon(n) + n.name,
    ...(n.id === s.notebook_id || RO() ? [] : [['Move', () => moveGroup(s, n)]]), ['Copy', () => copyGroup(s, n)])));
}
async function moveGroup(s, nb) {
  await flush();
  const from = S.tree.notebooks.find((n) => n.id === s.notebook_id);
  if (!(await ensureOpen('section', s)) || !(await ensureOpen('notebook', nb))) return;
  if (from.locked && !(nb.locked || s.locked) && !confirm('The other notebook has no password, so pages without their own password will no longer be protected. Move the group?')) return;
  try { await api('POST', `/sections/${s.id}/move`, { notebook_id: nb.id }); } catch (e) { return alert(e.message); }
  await purgeHistory().catch(() => {});
  if (S.sec === s.id) { S.sec = null; closePage(); await loadTree(); await selectNotebook(S.nb); }
  await reloadGroups('Moved to ' + nb.name);
}
async function copyGroup(s, nb) {
  if (RO()) return roNote();
  await flush();
  const from = S.tree.notebooks.find((n) => n.id === s.notebook_id), pages = S.tree.pages.filter((p) => p.section_id === s.id);
  // a copy would not carry the password, so protected notes are never copied
  if (from.locked || s.locked || pages.some((p) => p.locked)) return alert('This group has password protection, so it cannot be copied without leaving an unprotected copy. Use Move, or remove the password first.');
  if (!(await ensureOpen('notebook', nb))) return;
  try {
    const made = await api('POST', '/sections', { notebook_id: nb.id, name: s.name + (nb.id === s.notebook_id ? ' (copy)' : ''), color: s.color });
    for (const p of pages) {
      const src = await api('GET', '/pages/' + p.id), n = await api('POST', '/pages', { section_id: made.id, title: src.title });
      await api('PUT', '/pages/' + n.id, { title: src.title, content: src.content, plain: plainOf(src.content), tags: src.tags || [] });
    }
  } catch (e) { alert(e.message); }
  await reloadGroups('Copied to ' + nb.name);
}
function mergeGroup(s) {
  const rows = openNotebooks().flatMap((n) => groupsOf(n.id).filter((t) => t.id !== s.id)
    .map((t) => pickRow(n.name + ' › ' + t.name, ['Merge here', () => mergeInto(s, t, n)])));
  pickFrom('Merge “' + s.name + '” into', rows.length ? rows : [el('small', { text: 'There is no other group to merge into.' })]);
}
async function mergeInto(s, target, nb) {
  if (!confirm(`Move every page of “${s.name}” into “${target.name}” and remove “${s.name}”?`)) return;
  await flush();
  const from = S.tree.notebooks.find((n) => n.id === s.notebook_id);
  if (!(await ensureOpen('section', s)) || !(await ensureOpen('notebook', nb)) || !(await ensureOpen('section', target))) return;
  if ((from.locked || s.locked) && !(nb.locked || target.locked) && !confirm('The target group has no password, so pages without their own password will no longer be protected. Continue?')) return;
  const pages = S.tree.pages.filter((p) => p.section_id === s.id);
  for (const p of pages) if (!(await ensureOpen('page', p))) return;
  try {
    for (const p of pages) await api('PUT', '/pages/' + p.id, { section_id: target.id });
    await loadTree();
    await api('PUT', `/sections/${target.id}/order`, { ids: [...S.tree.pages.filter((p) => p.section_id === target.id && !pages.some((q) => q.id === p.id)), ...pages].map((p) => p.id) });
    await api('DELETE', '/sections/' + s.id); await api('POST', '/trash/purge', { kind: 'section', id: s.id });   // the emptied group is not worth keeping
  } catch (e) { alert(e.message); }
  await purgeHistory().catch(() => {});
  if (S.sec === s.id) { S.sec = null; closePage(); await loadTree(); await selectNotebook(S.nb); }
  await reloadGroups('Merged into ' + target.name);
}
async function exportGroup(s) {
  try {
    await flush();
    const out = await api('GET', `/sections/${s.id}/export`);
    await saveFile(out.filename, out.parts);
  } catch (e) { alert(e.message); }
}
async function copyGroupLink(s) {
  const { aad } = await api('GET', `/sections/${s.id}/aad`);
  const put = (e) => { e.preventDefault(); e.clipboardData.setData('text/plain', s.name); e.clipboardData.setData('text/html', el('a', { href: '#kn-group-' + aad, text: s.name }).outerHTML); };
  document.addEventListener('copy', put, { once: true, capture: true }); document.execCommand('copy'); document.removeEventListener('copy', put, true);
  setState('Link copied. Paste it into a page.');
}
async function openGroupLink(aad) {
  const { id } = await api('GET', '/group-link/' + aad), s = S.tree.sections.find((x) => x.id === id);
  if (!s) return alert('That group no longer exists on this device.');
  if (s.notebook_id !== S.nb) await selectNotebook(s.notebook_id);
  if (S.nb === s.notebook_id) await selectSection(s.id);
}
function groupMenu(x, y, s) {
  const ro = RO(), ids = groupsOf(s.notebook_id).map((g) => g.id), i = ids.indexOf(s.id);
  const it = (icon, label, fn, off) => el('button', { type: 'button', role: 'menuitem', ...(off ? { disabled: true } : {}), onclick: () => { closeCtx(); fn(); } },
    el('span', { class: 'ic', text: icon }), el('span', { class: 'lb', text: label }));
  const sep = () => el('div', { class: 'sep' });
  const swatches = el('div', { class: 'swatches hidden' }, ...GROUP_COLORS.map((c) => {
    const b = el('button', { type: 'button', style: 'background:' + c, onclick: () => { closeCtx(); colorGroup(s, c); } }); b.setAttribute('aria-label', 'Colour ' + c); return b;
  }));
  const colour = el('button', { type: 'button', role: 'menuitem', ...(ro ? { disabled: true } : {}), onclick: () => { swatches.classList.toggle('hidden'); place(); } },
    el('span', { class: 'ic', text: '🎨' }), el('span', { class: 'lb', text: 'Group Colour' }), el('span', { class: 'sc', text: '▸' }));
  const place = () => { ctxMenu.style.left = Math.max(4, Math.min(x, innerWidth - ctxMenu.offsetWidth - 4)) + 'px'; ctxMenu.style.top = Math.max(4, Math.min(y, innerHeight - ctxMenu.offsetHeight - 4)) + 'px'; };
  ctxMenu.replaceChildren(
    it('✎', 'Rename', () => rename('sections', s), ro),
    it('💾', 'Export…', () => exportGroup(s)),
    it('✕', 'Delete', () => remove('sections', s, 'group and its pages'), ro),
    it('⇄', 'Move or Copy…', () => moveOrCopyGroup(s), ro),
    it('⤵', 'Merge into Another Group…', () => mergeGroup(s), ro),
    sep(), it('🖨', 'Print Group / Save as PDF…', () => printPages(S.tree.pages.filter((q) => q.section_id === s.id), s.name)),
    it('🔗', 'Copy Link to Group', () => copyGroupLink(s)),
    sep(), it('＋', 'New Group', () => $('#addSection').click(), ro),
    sep(), it('🔒', 'Password Protect This Group…', () => lockMenu('section', s), ro),
    colour, swatches,
    sep(), it('←', 'Move Left', () => moveGroupBy(s, -1), ro || i <= 0), it('→', 'Move Right', () => moveGroupBy(s, 1), ro || i >= ids.length - 1));
  ctxMenu.classList.remove('hidden'); place();
  ctxMenu.querySelector('button:not([disabled])')?.focus();
}
async function renamePage(p) {
  if (RO()) return roNote();
  await flush();
  if (!(await ensureOpen('page', p))) return;
  const cur = p.id === S.page ? $('#pageTitle').value : p.title;
  const name = prompt('Page name:', cur); if (name === null || !name.trim()) return;
  if (p.id === S.page) { const t = $('#pageTitle'); t.value = name.trim(); t.dispatchEvent(new Event('input', { bubbles: true })); await flush(); }
  else await api('PUT', '/pages/' + p.id, { title: name.trim().slice(0, 200) });
  await loadTree(); renderPages();
}
async function pastePage(p) {
  if (RO()) return roNote();
  const src = pageClip && S.tree.pages.find((x) => x.id === pageClip.id); if (!src) { pageClip = null; return; }
  const sec = S.tree.sections.find((s) => s.id === p.section_id), nb = S.tree.notebooks.find((n) => n.id === sec.notebook_id);
  if (pageClip.cut) { if (src.section_id !== sec.id) await movePage(src, nb, sec); pageClip = null; }
  else await copyPage(src, nb, sec);
}
async function showVersionsOf(p) {
  if (p.id !== S.page) await openPage(p.id);
  if (S.page === p.id) showHistory();
}
function pageMenu(x, y, p) {
  const ro = RO(), hid = p.hidden && !p.locked, pos = S.tree.pages.filter((q) => q.section_id === p.section_id).map((q) => q.id), i = pos.indexOf(p.id);
  const can = !!(pageClip && S.tree.pages.some((q) => q.id === pageClip.id));
  const it = (label, fn, o = {}) => (o.sep ? el('div', { class: 'sep' }) : el('button', { type: 'button', role: 'menuitem', ...(o.off ? { disabled: true } : {}), onclick: () => { closeCtx(); fn(); } },
    el('span', { class: 'ic', text: o.icon || '' }), el('span', { class: 'lb', text: label }), el('span', { class: 'sc', text: o.key || '' })));
  ctxMenu.replaceChildren(
    it('Rename', () => renamePage(p), { icon: '✎', off: ro }),
    it('Delete', () => remove('pages', p, 'page'), { icon: '✕', off: ro }),
    it('Cut', () => { pageClip = { id: p.id, cut: true }; setState('Page cut. Right-click a page and choose Paste.'); }, { icon: '✂', off: ro }),
    it('Copy', () => { pageClip = { id: p.id, cut: false }; setState('Page copied. Right-click a page and choose Paste.'); }, { icon: '⧉' }),
    it('Paste', () => pastePage(p), { icon: '📋', off: ro || !can }),
    it('', null, { sep: 1 }),
    it('Move or Copy…', () => chooseGroup(p), { icon: '⇄', key: 'Ctrl+Alt+M', off: hid }),
    it('New Page', newPageHere, { icon: '＋', key: 'Ctrl+Alt+N', off: ro }),
    it('', null, { sep: 1 }),
    it('Move Up', () => movePageBy(p, -1), { off: ro || i <= 0 }),
    it('Move Down', () => movePageBy(p, 1), { off: ro || i < 0 || i >= pos.length - 1 }),
    it('', null, { sep: 1 }),
    it('Show Page Versions', () => showVersionsOf(p), { icon: '🕘', off: p.hidden }),
    it('', null, { sep: 1 }),
    it('Print / Save as PDF…', () => printPages([p], p.title), { icon: '🖨', key: 'Ctrl+P' }));
  ctxMenu.classList.remove('hidden');
  const w = ctxMenu.offsetWidth, h = ctxMenu.offsetHeight;
  ctxMenu.style.left = Math.max(4, Math.min(x, innerWidth - w - 4)) + 'px'; ctxMenu.style.top = Math.max(4, Math.min(y, innerHeight - h - 4)) + 'px';
  ctxMenu.querySelector('button:not([disabled])')?.focus();
}
document.addEventListener('keydown', (e) => {
  if (!e.ctrlKey || !e.altKey || e.metaKey) return;
  const k = e.key.toLowerCase();
  if (k === 'm' && S.page) { e.preventDefault(); const p = S.tree.pages.find((x) => x.id === S.page); if (p) chooseGroup(p); }
  else if (k === 'n') { e.preventDefault(); newPageHere(); }
});

$('#addNotebook').onclick = async () => {
  if (RO()) return roNote();
  const name = prompt('Notebook name:'); if (!name || !name.trim()) return;
  const palette = ['#7719aa', '#2b7cd3', '#107c10', '#d83b01', '#c239b3', '#008272'];
  const n = await api('POST', '/notebooks', { name: name.trim(), color: palette[S.tree.notebooks.length % palette.length] });
  S.tree.notebooks.push(n); selectNotebook(n.id);
};
$('#addSection').onclick = async () => {
  if (RO()) return roNote();
  const name = prompt('Group name:'); if (!name || !name.trim()) return;
  const palette = ['#2b7cd3', '#d83b01', '#107c10', '#c239b3', '#e3a600', '#008272'];
  const s = await api('POST', '/sections', { notebook_id: S.nb, name: name.trim(), color: palette[S.tree.sections.filter((x) => x.notebook_id === S.nb).length % palette.length] });
  S.tree.sections.push(s); selectSection(s.id);
};
$('#addPage').onclick = async () => {
  if (RO()) return roNote();
  await flush();
  const p = await api('POST', '/pages', { section_id: S.sec });
  p.tags = p.tags || []; S.tree.pages.push(p); await openPage(p.id);
  drawers(); $('#pageTitle').focus();   // phone: slide the page list away so the new page is visible
};

// ---------- just start typing ----------
let typed = '', preparing = false;
async function ensurePage() {
  if (!S.nb) {
    if (openNotebooks().length) return false;   // a locked notebook whose password was cancelled
    const n = await api('POST', '/notebooks', { name: 'Notebook' + (S.tree.notebooks.length + 1), color: '#7719aa' });
    S.tree.notebooks.push(n); await selectNotebook(n.id);
  }
  if (!S.sec) {
    if (S.tree.sections.some((s) => s.notebook_id === S.nb)) return false;
    const s = await api('POST', '/sections', { notebook_id: S.nb, name: 'Group1', color: '#2b7cd3' });
    S.tree.sections.push(s); S.sec = s.id; renderSections();
  }
  if (!S.page) {
    if (S.tree.pages.some((p) => p.section_id === S.sec)) return false;
    const p = await api('POST', '/pages', { section_id: S.sec, title: 'Page1' });
    p.tags = p.tags || []; S.tree.pages.push(p); await openPage(p.id);
  }
  return !!S.data;
}
async function startTyping(at) {
  if (preparing) return;
  preparing = true;
  try {
    if (!(await ensurePage())) return;
    let box = !at && S.lastBox && canvas.contains(S.lastBox) ? S.lastBox : null;
    if (!box) {
      const low = Math.max(0, ...[...canvas.querySelectorAll('.box')].map((b) => b.offsetTop + b.offsetHeight));
      box = buildBox({ id: uid(), x: at ? at.x : 40, y: at ? at.y : low + 30, w: 320, html: '' });
    }
    const body = box.querySelector('.body'); body.focus();
    const r = document.createRange(); r.selectNodeContents(body); r.collapse(false);
    getSelection().removeAllRanges(); getSelection().addRange(r);
    if (typed) document.execCommand('insertText', false, typed);
  } finally { typed = ''; preparing = false; }
}
document.addEventListener('keydown', (e) => {
  if (!S.ready || S.tool !== 'text' || e.ctrlKey || e.metaKey || e.altKey || e.key.length !== 1) return;
  if (e.target.closest('input,textarea,select,button,[contenteditable="true"]')) return;
  if (!$('#modal').classList.contains('hidden') || !$('#tblDlg').classList.contains('hidden')) return;
  e.preventDefault(); typed += e.key; startTyping();
});
$('#canvasScroll').addEventListener('click', (e) => {
  if (S.page || S.tool !== 'text') return;
  const r = $('#canvas').getBoundingClientRect();
  startTyping({ x: Math.max(0, Math.round((e.clientX - r.left) / pzk)), y: Math.max(0, Math.round((e.clientY - r.top) / pzk)) });
});

// ---------- page open / close ----------
function closePage() {
  S.page = null; S.data = null; S.lastBox = null;
  $('#canvas').querySelectorAll('.box').forEach((b) => b.remove()); $('#ink').replaceChildren();
  $('#pageTitle').value = ''; $('#pageTitle').disabled = true; $('#tagBar').replaceChildren();
  $('#empty').classList.remove('hidden'); setState(''); updateTableBar();
}
async function openPage(id) {
  await flush();
  let p;
  for (let tries = 0; tries < 4 && !p; tries++) {
    try { p = await api('GET', '/pages/' + id); }
    catch (e) {
      if (!e.locked) throw e;   // a notebook, section or the page itself is locked: ask for its password
      const it = { id: e.locked.id, name: e.locked.name || 'Locked ' + e.locked.kind, locked: true, open: false };
      if (!(await ensureOpen(e.locked.kind, it))) return;
    }
  }
  if (!p) return;
  clearFind(); S.page = id; S.data = { title: p.title, tags: p.tags, content: p.content };
  S.data.content.boxes ||= []; S.data.content.strokes ||= [];
  $('#empty').classList.add('hidden');
  $('#pageTitle').disabled = false; $('#pageTitle').readOnly = RO(); $('#pageTitle').value = p.title;
  renderCanvas(); renderTags(); renderPages(); setState(''); updateTableBar(); S.snap = snapObj(); S.keptAt = 0;
}

// ---------- canvas ----------
const canvas = $('#canvas'), ink = $('#ink');
function renderCanvas() {
  canvas.querySelectorAll('.box').forEach((b) => b.remove());
  S.data.content.boxes.forEach(buildBox);
  canvas.querySelectorAll('.box').forEach(fitBox);
  renderInk(); fitCanvas();
}
// Widen columns that hold a wider nested table, then widen the box until nothing is cut off.
function fitBox(box) {
  const body = box.querySelector('.body');
  [...body.querySelectorAll('table table')].reverse().forEach((inner) => {
    const cell = inner.parentElement.closest('td,th'), cs = getComputedStyle(cell);
    const over = Math.ceil(inner.offsetWidth + parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight) - cell.clientWidth);
    if (over <= 1) return;
    const t = cell.closest('table'), col = ensureCols(t).children[cell.cellIndex];
    if (col) { col.style.width = (parseFloat(col.style.width) || cell.offsetWidth) + over + 'px'; syncTableWidth(t); }
  });
  const over = body.scrollWidth - body.clientWidth;
  if (over > 0) box.style.width = box.offsetWidth + over + 'px';
}
function setPageZoom(k) {
  pzk = k;
  canvas.style.transformOrigin = '0 0'; canvas.style.transform = k < 1 ? 'scale(' + k + ')' : '';
  canvas.style.width = k < 1 ? 'calc(100% / ' + k + ')' : '';   // the page lays out wider, so more fits on screen
  trimZoomSpace(); setTimeout(() => window.dispatchEvent(new Event('resize')), 0);
}
function trimZoomSpace() {   // a scaled element keeps its full layout size: take the empty strip back
  canvas.style.marginRight = pzk < 1 ? -canvas.offsetWidth * (1 - pzk) + 'px' : '';
  canvas.style.marginBottom = pzk < 1 ? -canvas.offsetHeight * (1 - pzk) + 'px' : '';
}
new ResizeObserver(() => { if (pzk < 1) trimZoomSpace(); }).observe(canvas);
function fitCanvas() {
  let h = 0, w = 0;
  canvas.querySelectorAll('.box').forEach((b) => { h = Math.max(h, b.offsetTop + b.offsetHeight); w = Math.max(w, b.offsetLeft + b.offsetWidth); });
  S.data.content.strokes.forEach((s) => s.pts.forEach(([x, y]) => { h = Math.max(h, y); w = Math.max(w, x); }));
  canvas.style.minHeight = (h + 300) + 'px'; canvas.style.minWidth = (w + 100) + 'px';
}
function buildBox(b) {
  const body = el('div', { class: 'body', contenteditable: RO() ? 'false' : 'true', spellcheck: 'true' });
  body.replaceChildren(...sanitizeNodes(b.html || ''));
  body.querySelectorAll('.kn-att a.kn-file').forEach((a) => { if (!a.parentElement.querySelector('audio,video')) asTile(a); });
  const grip = el('div', { class: 'grip' }, el('span', { text: '⠿ move' }), el('span', { text: '✕', title: 'Delete box', onclick: () => { box.remove(); changed(); } }));
  const box = el('div', { class: 'box' }, grip, body, el('div', { class: 'resize' }));
  box.dataset.id = b.id; box.style.left = b.x + 'px'; box.style.top = b.y + 'px'; box.style.width = b.w + 'px';
  body.addEventListener('focus', () => (S.lastBox = box));
  body.addEventListener('input', changed);
  body.addEventListener('blur', () => { setTimeout(() => { if (!box.contains(document.activeElement) && isEmpty(body)) { box.remove(); changed(); } }, 0); });
  body.addEventListener('paste', onPaste);
  body.addEventListener('keydown', (e) => onBodyTab(e, body));
  dragBehavior(grip, box); resizeBehavior(box.querySelector('.resize'), box);
  canvas.append(box); return box;
}
const isEmpty = (body) => !body.textContent.trim() && !body.querySelector('img,table,input,audio,video,a');

function dragBehavior(handle, box) {
  handle.addEventListener('pointerdown', (e) => {
    if (RO()) return;
    if (e.target.tagName === 'SPAN' && e.target.textContent === '✕') return;
    e.preventDefault(); handle.setPointerCapture(e.pointerId);
    const sx = e.clientX, sy = e.clientY, ox = box.offsetLeft, oy = box.offsetTop;
    const mv = (m) => { box.style.left = Math.max(0, ox + (m.clientX - sx) / pzk) + 'px'; box.style.top = Math.max(0, oy + (m.clientY - sy) / pzk) + 'px'; };
    const up = () => { handle.removeEventListener('pointermove', mv); handle.removeEventListener('pointerup', up); fitCanvas(); changed(); };
    handle.addEventListener('pointermove', mv); handle.addEventListener('pointerup', up);
  });
}
function resizeBehavior(handle, box) {
  handle.addEventListener('pointerdown', (e) => {
    if (RO()) return;
    e.preventDefault(); handle.setPointerCapture(e.pointerId);
    const sx = e.clientX, ow = box.offsetWidth;
    const mv = (m) => { box.style.width = Math.max(80, ow + (m.clientX - sx) / pzk) + 'px'; };
    const up = () => { handle.removeEventListener('pointermove', mv); handle.removeEventListener('pointerup', up); fitCanvas(); changed(); };
    handle.addEventListener('pointermove', mv); handle.addEventListener('pointerup', up);
  });
}

// click empty canvas => new text box
canvas.addEventListener('pointerdown', (e) => {
  if (S.tool !== 'text' || !S.data || (e.target !== canvas && e.target !== ink)) return;
  if (RO()) return roNote();
  const r = canvas.getBoundingClientRect();
  const b = { id: uid(), x: Math.round((e.clientX - r.left) / pzk), y: Math.round((e.clientY - r.top) / pzk), w: 320, html: '' };
  const box = buildBox(b); e.preventDefault(); box.querySelector('.body').focus();
});

// ---------- undo history: pen and eraser steps, kept in order with typing ----------
const history_ = { page: null, undo: [], redo: [] };
function pageHistory() {
  if (history_.page !== S.data) Object.assign(history_, { page: S.data, undo: [], redo: [] });
  return history_;
}
const typedIn = new Set();   // notebooks edited by hand since the app was opened
// called while handling a key, pen stroke or click, which is when the browser allows the question
// Chrome's own "Save changes to …?" question cannot be removed, so say first, in plain words, what is about to happen.
async function grantWrite(handle, name) {
  const rw = { mode: 'readwrite' };
  if ((await handle.queryPermission(rw)) === 'granted') return true;
  const r = await modal({ title: '☁ Autosave is on for this notebook', text: 'KeepNotes will save your changes to "' + (name || handle.name) + '" automatically, so you never need to press Save. Your browser will now ask once to allow this: choose "Save changes".',
    buttons: [{ label: 'Continue', value: 'ok', primary: true }, { label: 'Not now', value: 'no' }] });
  if (!r || r.value !== 'ok') return false;
  return (await handle.requestPermission(rw)) === 'granted';
}
async function allowWrite(e) {
  e.needsAsk = false;
  try { if (!(await grantWrite(e.handle, e.name))) return false; } catch { e.needsAsk = true; return false; }
  e.paused = false; return true;
}
function record(step) {
  typedIn.add(S.nb);
  const ent = auto.get(S.nb), id = S.nb;
  if (ent?.needsAsk) allowWrite(ent).then((ok) => { if (ok && ent.dirty) autoRun(id); });
  const h = pageHistory();
  if (step !== 'text' || h.undo.at(-1) !== 'text') h.undo.push(step);   // the browser keeps the detail of typing
  h.redo = [];
}
function stepHistory(cmd) {
  if (RO()) return;
  if (!S.data) return;
  const h = pageHistory(), from = h[cmd], to = h[cmd === 'undo' ? 'redo' : 'undo'];
  while (from.length) {
    const step = from.at(-1);
    if (step === 'text') {
      const before = canvas.innerHTML.replaceAll(' picked', '');
      if (S.tool === 'text') restoreSelection();
      document.execCommand(cmd);
      if (canvas.innerHTML.replaceAll(' picked', '') === before) { from.pop(); continue; }   // no typing left here
      if (to.at(-1) !== 'text') to.push('text');
      return changed();
    }
    from.pop(); to.push(step);
    const strokes = S.data.content.strokes, takeOut = (s) => { const i = strokes.indexOf(s); if (i >= 0) strokes.splice(i, 1); };
    if (step.fn) { step.fn[cmd](); hideSizer(); fitCanvas(); return changed(); }   // a picture or file was moved or deleted
    if (step.img) {
      const [iw, bw] = step[cmd === 'undo' ? 'from' : 'to'];
      step.img.style.width = iw; step.img.closest('.box')?.style.setProperty('width', bw); placeSizer(); return changed();
    }
    if (step.add) cmd === 'undo' ? takeOut(step.add) : strokes.push(step.add);
    else if (cmd === 'undo') [...step.removed].reverse().forEach((r) => strokes.splice(r.at, 0, r.s));
    else step.removed.forEach((r) => takeOut(r.s));
    renderInk(); fitCanvas(); return changed();
  }
}

// ---------- ink ----------
const NS = 'http://www.w3.org/2000/svg';
const pathD = (pts) => pts.length === 1 ? `M${pts[0][0]} ${pts[0][1]}l0.1 0.1` : 'M' + pts.map((p) => p.join(' ')).join('L');
function strokeEl(s) {
  const p = document.createElementNS(NS, 'path');
  p.setAttribute('d', pathD(s.pts)); p.setAttribute('stroke', s.color); p.setAttribute('stroke-width', s.w); p.dataset.id = s.id; return p;
}
function renderInk() { ink.replaceChildren(); S.data.content.strokes.forEach((s) => ink.append(strokeEl(s))); }
let cur = null;
const pt = (e) => { const r = canvas.getBoundingClientRect(); return [Math.round((e.clientX - r.left) / pzk), Math.round((e.clientY - r.top) / pzk)]; };
ink.addEventListener('pointerdown', (e) => {
  if (!S.data || RO()) return;
  e.preventDefault(); ink.setPointerCapture(e.pointerId);
  if (S.tool === 'pen') {
    cur = { id: uid(), color: $('#penColor').value, w: +$('#penSize').value, pts: [pt(e)] };
    cur.el = strokeEl(cur); ink.append(cur.el);
  } else if (S.tool === 'eraser') { cur = { erasing: true, removed: [] }; erase(e); }
});
ink.addEventListener('pointermove', (e) => {
  if (!cur) return;
  if (cur.erasing) return erase(e);
  const p = pt(e), l = cur.pts[cur.pts.length - 1];
  if (Math.abs(p[0] - l[0]) + Math.abs(p[1] - l[1]) < 2) return;
  cur.pts.push(p); cur.el.setAttribute('d', pathD(cur.pts));
});
const endStroke = () => {
  if (cur && !cur.erasing) { const s = { id: cur.id, color: cur.color, w: cur.w, pts: cur.pts }; S.data.content.strokes.push(s); record({ add: s }); changed(); fitCanvas(); }
  cur = null;
};
ink.addEventListener('pointerup', endStroke); ink.addEventListener('pointercancel', endStroke);
function erase(e) {
  const [x, y] = pt(e), R = 10, strokes = S.data.content.strokes;
  const hit = strokes.findIndex((s) => s.pts.some(([px, py], i) => {
    if (Math.hypot(px - x, py - y) < R + s.w) return true;
    const q = s.pts[i + 1]; if (!q) return false;
    for (let t = 0.25; t < 1; t += 0.25) if (Math.hypot(px + (q[0] - px) * t - x, py + (q[1] - py) * t - y) < R + s.w) return true;
    return false;
  }));
  if (hit >= 0) {
    if (!cur.removed.length) record({ removed: cur.removed });   // one drag of the eraser is one step
    cur.removed.push({ s: strokes.splice(hit, 1)[0], at: hit }); renderInk(); changed();
  }
}

// ---------- toolbar ----------
function setTool(t) {
  S.tool = t; canvas.classList.toggle('pen', t === 'pen'); canvas.classList.toggle('eraser', t === 'eraser');
  document.querySelectorAll('.tool').forEach((b) => b.classList.toggle('active', b.id === 'tool' + t[0].toUpperCase() + t.slice(1)));
}
$('#toolText').onclick = () => setTool('text'); $('#toolPen').onclick = () => setTool('pen'); $('#toolEraser').onclick = () => setTool('eraser');

// keep the text selection when clicking toolbar buttons
$('#toolbar').addEventListener('mousedown', (e) => { if (e.target.closest('button')) e.preventDefault(); });
function focusedBody() { const a = document.activeElement; return a && a.classList && a.classList.contains('body') ? a : null; }
function ensureBody() {
  let b = focusedBody(); if (b) return b;
  if (S.lastBox && canvas.contains(S.lastBox)) { b = S.lastBox.querySelector('.body'); b.focus(); return b; }
  return null;
}
const TOGGLE_CMDS = new Set(['bold', 'italic', 'underline', 'strikeThrough', 'subscript', 'superscript']);
const FORMAT_CMDS = new Set([...TOGGLE_CMDS, 'foreColor', 'hiliteColor', 'justifyLeft', 'justifyCenter', 'justifyRight', 'justifyFull', 'removeFormat', 'formatBlock']);
// With a block of table cells selected, formatting goes to every cell in the block (not just the one with the cursor).
// A toggle such as Bold follows the first cell: if it isn't bold everything becomes bold, otherwise bold is removed everywhere.
function blockFormat(run, toggleCmd) {
  if (!cellRange || !cellRange.t.isConnected) return false;
  const g = cellRange, cells = [];
  for (let r = g.r1; r <= g.r2; r++) for (let c = g.c1; c <= g.c2; c++) { const x = cellAt(g.t, r, c); if (x) cells.push(x); }
  if (!cells.length) return false;
  const s = getSelection(), pickAll = (c) => { const r = document.createRange(); r.selectNodeContents(c); s.removeAllRanges(); s.addRange(r); };
  let want = null;
  if (toggleCmd) { pickAll(cells[0]); want = !document.queryCommandState(toggleCmd); }
  for (const c of cells) { pickAll(c); if (toggleCmd && document.queryCommandState(toggleCmd) === want) continue; run(c); }
  putCaret(cells[0]); drawRange(); return true;
}
function exec(cmd, val) {
  const b = ensureBody(); if (!b) return;
  if (!(FORMAT_CMDS.has(cmd) && blockFormat(() => document.execCommand(cmd, false, val), TOGGLE_CMDS.has(cmd) ? cmd : null))) document.execCommand(cmd, false, val);
  changed();
}
document.querySelectorAll('[data-cmd]').forEach((b) => (b.onclick = () => exec(b.dataset.cmd)));
// drop-downs take focus, so remember the last selection made inside a note
let lastRange = null;
document.addEventListener('selectionchange', () => {
  const s = getSelection(); if (!s.rangeCount) return;
  const r = s.getRangeAt(0), n = r.commonAncestorContainer;
  if ((n.nodeType === 1 ? n : n.parentElement)?.closest('#canvas .body')) lastRange = r.cloneRange();
});
function restoreSelection() {
  if (!lastRange || !canvas.contains(lastRange.commonAncestorContainer)) return ensureBody();
  const n = lastRange.commonAncestorContainer, body = (n.nodeType === 1 ? n : n.parentElement).closest('.body');
  if (!body) return ensureBody();   // the note it was in has gone
  body.focus(); getSelection().removeAllRanges(); getSelection().addRange(lastRange);
  return body;
}
function pick(id, apply) { $(id).onchange = (e) => { const v = e.target.value; e.target.selectedIndex = 0; const body = restoreSelection(); if (body) { if (!blockFormat(() => apply(v, body))) apply(v, body); changed(); } }; }
pick('#fontName', (v) => { document.execCommand('styleWithCSS', false, true); document.execCommand('fontName', false, v); document.execCommand('styleWithCSS', false, false); });
// the browser only knows sizes 1-7, so mark the text with size 7 and swap in the real pixel size
let pxSize = null;
function applySize(root) {
  if (!pxSize) return;
  root.querySelectorAll('font[size="7"]').forEach((f) => { f.removeAttribute('size'); f.style.fontSize = pxSize + 'px'; });
}
pick('#fontSize', (v, body) => { pxSize = v; document.execCommand('styleWithCSS', false, false); document.execCommand('fontSize', false, '7'); applySize(body); });
canvas.addEventListener('input', (e) => { if (e.target.querySelector?.('font[size="7"]')) applySize(e.target); });
pick('#lineSpace', (v, body) => {
  const blocks = () => { const r = getSelection().getRangeAt(0); return [...body.querySelectorAll('p,div,h1,h2,h3,li,pre,td,th')].filter((b) => r.intersectsNode(b)); };
  if (!blocks().length) document.execCommand('formatBlock', false, 'div');
  const found = blocks(); (found.length ? found : [body.firstElementChild]).forEach((b) => b && (b.style.lineHeight = v));
});
$('#blockFmt').onchange = (e) => { exec('formatBlock', e.target.value); };
$('#fgColor').oninput = (e) => exec('foreColor', e.target.value);
$('#btnHighlight').onclick = () => exec('hiliteColor', '#fff176');
$('#btnTodo').onclick = () => exec('insertHTML', '<input type="checkbox" class="todo">&nbsp;');
// ---------- tables (OneNote style) ----------
// The button opens a size grid. Inside a table: Tab / Shift+Tab move between cells (Tab in the last cell adds a row)
// and a small bar above the table adds or removes rows and columns, switches the header row and borders, or deletes the table.
const picker = el('div', { id: 'tablePicker', class: 'hidden' });
const pGrid = el('div', { class: 'pgrid' }), pLabel = el('div', { class: 'plabel', text: 'Insert table' });
for (let r = 1; r <= 8; r++) for (let c = 1; c <= 8; c++) pGrid.append(el('i', { 'data-r': r, 'data-c': c }));
picker.append(pGrid, pLabel, el('button', { type: 'button', class: 'pcustom', text: 'Custom size…', onclick: () => {
  const n = prompt('Rows x columns (e.g. 5x4, up to 50 x 20):', '4x4'); const m = /^(\d{1,2})\s*[x×,]\s*(\d{1,2})$/i.exec(n || '');
  if (m && +m[1] >= 1 && +m[1] <= 50 && +m[2] >= 1 && +m[2] <= 20) { picker.classList.add('hidden'); insertTable(+m[1], +m[2]); }
} }));
document.body.append(picker);
picker.addEventListener('mousedown', (e) => e.preventDefault());
pGrid.addEventListener('mouseover', (e) => {
  const t = e.target.closest('i'); if (!t) return; const R = +t.dataset.r, C = +t.dataset.c;
  pGrid.querySelectorAll('i').forEach((x) => x.classList.toggle('on', +x.dataset.r <= R && +x.dataset.c <= C)); pLabel.textContent = `${R} × ${C} table`;
});
pGrid.addEventListener('click', (e) => { const t = e.target.closest('i'); if (!t) return; picker.classList.add('hidden'); insertTable(+t.dataset.r, +t.dataset.c); });
$('#btnTable').onclick = (e) => {
  e.stopPropagation();
  if (!picker.classList.contains('hidden')) return picker.classList.add('hidden');
  pGrid.querySelectorAll('i').forEach((x) => x.classList.remove('on')); pLabel.textContent = 'Insert table';
  const r = $('#btnTable').getBoundingClientRect(); picker.style.left = Math.max(8, Math.min(r.left, innerWidth - 230)) + 'px'; picker.style.top = r.bottom + 6 + 'px';
  picker.classList.remove('hidden');
};
document.addEventListener('click', (e) => { if (!e.target.closest('#tablePicker')) picker.classList.add('hidden'); });

const mkCell = (tag) => { const c = document.createElement(tag); c.innerHTML = '<br>'; return c; };
function putCaret(cell) {
  const r = document.createRange(); r.selectNodeContents(cell); r.collapse(true);
  const s = getSelection(); s.removeAllRanges(); s.addRange(r);
}
async function insertTable(R, C) {
  let b = ensureBody(); if (!b) { await startTyping(); b = focusedBody(); } if (!b) return;
  const w = Math.max(60, Math.min(140, Math.floor((b.clientWidth - 16) / C)));   // fit the text box, then drag the borders to resize
  const row = '<tr>' + '<td><br></td>'.repeat(C) + '</tr>';
  document.execCommand('insertHTML', false, `<table class="kn" data-new="1" style="table-layout:fixed;width:${w * C}px"><colgroup>${`<col style="width:${w}px">`.repeat(C)}</colgroup><tbody>${row.repeat(R)}</tbody></table><div><br></div>`);
  const t = b.querySelector('table[data-new]'); if (t) { t.removeAttribute('data-new'); putCaret(t.rows[0].cells[0]); }
  changed(); updateTableBar();
}
// Column widths live in a <colgroup>; tables from before (or pasted ones) get one the first time they are resized.
function ensureCols(t) {
  let cg = t.querySelector(':scope > colgroup'); const n = t.rows[0] ? t.rows[0].cells.length : 0;
  if (cg && cg.children.length === n) return cg;
  const widths = [...t.rows[0].cells].map((c) => Math.round(c.getBoundingClientRect().width));
  if (cg) cg.remove(); cg = document.createElement('colgroup');
  widths.forEach((w) => { const c = document.createElement('col'); c.style.width = w + 'px'; cg.append(c); });
  t.insertBefore(cg, t.firstChild); t.style.tableLayout = 'fixed'; syncTableWidth(t); return cg;
}
function syncTableWidth(t) {
  const cg = t.querySelector(':scope > colgroup'); if (!cg) return;
  let sum = 0; for (const c of cg.children) sum += parseFloat(c.style.width) || 0;
  t.style.width = sum + 'px';   // (class "full" overrides this with 100%)
}
function addRow(cell, after) {
  const row = cell.parentElement, nr = document.createElement('tr');
  for (let i = 0; i < row.cells.length; i++) nr.append(mkCell('td'));
  row.parentElement.insertBefore(nr, after ? row.nextSibling : row); putCaret(nr.cells[Math.min(cell.cellIndex, nr.cells.length - 1)]);
}
function addCol(cell, after) {
  const t = cell.closest('table'), idx = cell.cellIndex + (after ? 1 : 0), cg = t.querySelector(':scope > colgroup');
  if (cg && cg.children.length === t.rows[0].cells.length) {
    const nc = document.createElement('col'); nc.style.width = (cg.children[cell.cellIndex] || cg.lastElementChild).style.width || '90px';
    cg.insertBefore(nc, cg.children[idx] || null); syncTableWidth(t);
  }
  for (const r of t.rows) r.insertBefore(mkCell(r.cells[0] && r.cells[0].tagName === 'TH' ? 'th' : 'td'), r.cells[idx] || null);
  putCaret(cell.parentElement.cells[Math.min(idx, cell.parentElement.cells.length - 1)]);
}
function delTable(cell) { const b = cell.closest('.body'); cell.closest('table').remove(); b.focus(); }
function delRow(cell) {
  const t = cell.closest('table'), row = cell.parentElement; if (t.rows.length <= 1) return delTable(cell);
  const i = row.rowIndex, ci = cell.cellIndex, next = t.rows[i + 1] || t.rows[i - 1]; row.remove(); putCaret(next.cells[Math.min(ci, next.cells.length - 1)]);
}
function delCol(cell) {
  const t = cell.closest('table'), row = cell.parentElement; if (row.cells.length <= 1) return delTable(cell);
  const ci = cell.cellIndex, cg = t.querySelector(':scope > colgroup');
  if (cg && cg.children.length === row.cells.length) { cg.children[ci].remove(); syncTableWidth(t); }
  for (const r of t.rows) if (r.cells[ci]) r.cells[ci].remove(); putCaret(row.cells[Math.min(ci, row.cells.length - 1)]);
}
function toggleHeader(cell) {
  const first = cell.closest('table').rows[0], to = first.cells[0].tagName === 'TH' ? 'td' : 'th';
  [...first.cells].forEach((c) => { const n = document.createElement(to); n.innerHTML = c.innerHTML; c.replaceWith(n); });
  const sel = getSelection(); if (!sel.anchorNode || !sel.anchorNode.isConnected) putCaret(first.cells[0]);
}
const toggleBorders = (cell) => cell.closest('table').classList.toggle('nb');
function onBodyTab(e, body) {
  if (e.key !== 'Tab') return; e.preventDefault();
  const s = getSelection(); let n = s.anchorNode; n = n && (n.nodeType === 1 ? n : n.parentElement);
  const cell = n && n.closest && n.closest('td,th');
  if (!cell || !body.contains(cell)) { document.execCommand('insertText', false, '    '); return; }
  const cells = [...cell.closest('table').querySelectorAll('td,th')], i = cells.indexOf(cell);
  if (e.shiftKey) { if (i > 0) putCaret(cells[i - 1]); }
  else if (i < cells.length - 1) putCaret(cells[i + 1]);
  else { addRow(cell, true); putCaret(cell.parentElement.nextElementSibling.cells[0]); changed(); }
}
// ----- drag a cell border to resize a column (or a row's bottom edge to change its height) -----
let rz = null;
function edgeAt(cell, e) {
  const r = cell.getBoundingClientRect();
  if (Math.abs(e.clientX - r.right) <= 5) return { kind: 'col', cell };
  if (e.clientX - r.left <= 5 && cell.cellIndex > 0) return { kind: 'col', cell: cell.previousElementSibling };
  if (Math.abs(e.clientY - r.bottom) <= 4) return { kind: 'row', cell };
  return null;
}
const cellUnder = (e) => { const c = e.target.closest && e.target.closest('td,th'); return c && canvas.contains(c) && c.closest('.body') ? c : null; };
canvas.addEventListener('mousemove', (e) => {
  if (rz) return; const c = cellUnder(e), h = c && edgeAt(c, e);
  canvas.style.cursor = h ? (h.kind === 'col' ? 'col-resize' : 'row-resize') : '';
});
canvas.addEventListener('mousedown', (e) => {
  const c = !RO() && e.button === 0 && cellUnder(e), h = c && edgeAt(c, e); if (!h) return;
  e.preventDefault(); e.stopPropagation();
  const t = h.cell.closest('table');
  if (h.kind === 'col') { const cg = ensureCols(t), col = cg.children[h.cell.cellIndex]; t.classList.remove('full'); rz = { kind: 'col', t, col, x: e.clientX, size: parseFloat(col.style.width) || h.cell.offsetWidth }; }
  else { const row = h.cell.parentElement; rz = { kind: 'row', t, row, y: e.clientY, size: row.getBoundingClientRect().height / pzk }; }
  const move = (ev) => {
    if (rz.kind === 'col') { rz.col.style.width = Math.max(30, Math.round(rz.size + (ev.clientX - rz.x) / pzk)) + 'px'; syncTableWidth(rz.t); }
    else rz.row.style.height = Math.max(22, Math.round(rz.size + (ev.clientY - rz.y) / pzk)) + 'px';
    updateTableBar();
  };
  const up = () => { document.removeEventListener('mousemove', move); document.removeEventListener('mouseup', up); rz = null; changed(); };
  document.addEventListener('mousemove', move); document.addEventListener('mouseup', up);
}, true);

// ----- table properties dialog -----
const cellsOf = (cell, scope) => {
  const t = cell.closest('table');
  return scope === 'sel' ? rangeCells(cell) : scope === 'table' ? [...t.querySelectorAll('td,th')] : scope === 'row' ? [...cell.parentElement.cells] : scope === 'col' ? [...t.rows].map((r) => r.cells[cell.cellIndex]).filter(Boolean) : [cell];
};
const tdlg = el('div', { id: 'tblDlg', class: 'hidden' });
tdlg.innerHTML = `<form id="tblForm" autocomplete="off"><h3>Table properties</h3>
  <label class="r">Apply shading and text settings to
    <select id="tpScope"><option value="sel">Selected cells</option><option value="table">Whole table</option><option value="row">This row</option><option value="col">This column</option><option value="cell">This cell</option></select></label>
  <fieldset><legend>Shading and text</legend>
    <label class="r">Fill <select id="tpFill"><option value="keep">(no change)</option><option value="none">None (transparent)</option><option value="color">Colour…</option><option value="default">Default</option></select><input id="tpFillC" type="color" value="#fff4c2"></label>
    <label class="r">Text colour <select id="tpText"><option value="keep">(no change)</option><option value="color">Colour…</option><option value="default">Default</option></select><input id="tpTextC" type="color" value="#c0392b"></label>
    <label class="r">Align <select id="tpAlign"><option value="keep">(no change)</option><option>left</option><option>center</option><option>right</option></select>
      <select id="tpValign"><option value="keep">(no change)</option><option>top</option><option>middle</option><option>bottom</option></select></label></fieldset>
  <fieldset><legend>Borders (whole table)</legend>
    <label class="r">Style <select id="tpBs"><option>solid</option><option>dashed</option><option>dotted</option><option>double</option><option value="none">none</option></select>
      Width <input id="tpBw" type="number" min="1" max="8" value="1"> px <input id="tpBc" type="color" value="#c4c0cc"></label></fieldset>
  <fieldset><legend>Size and layout</legend>
    <label class="r">Cell padding <input id="tpPad" type="number" min="0" max="30" value="5"> px</label>
    <label class="r">Column width <input id="tpCw" type="number" min="30" max="1200" placeholder="(no change)"> px &nbsp; Row height <input id="tpRh" type="number" min="22" max="800" placeholder="(no change)"> px</label>
    <label class="r">Table width <select id="tpWidth"><option value="fit">Fit to columns</option><option value="full">Full width of the box</option></select>
      Position <select id="tpPos"><option value="left">Left</option><option value="center">Centre</option><option value="right">Right</option></select></label>
    <label class="r"><input id="tpHead" type="checkbox"> Header row &nbsp; <input id="tpBand" type="checkbox"> Banded rows <input id="tpBandC" type="color" value="#f4f1f8"></label></fieldset>
  <div class="btns"><button type="button" id="tpReset">Reset table</button><span class="grow"></span><button type="button" id="tpCancel">Cancel</button><button type="submit" class="primary">Apply</button></div></form>`;
document.body.append(tdlg);
let tpCell = null;
const tp = (id) => tdlg.querySelector('#' + id);
function closeTableProps() { tdlg.classList.add('hidden'); const c = tpCell; tpCell = null; if (c && c.isConnected) { c.closest('.body').focus(); putCaret(c); } }
function openTableProps(cell) {
  tpCell = cell; const t = cell.closest('table'), v = (n, d) => t.style.getPropertyValue(n).trim() || d;
  ['tpFill', 'tpText', 'tpAlign', 'tpValign'].forEach((i) => (tp(i).value = 'keep')); { const g = rangeOf(cell), o = tp('tpScope').querySelector('[value=sel]'); o.hidden = o.disabled = !g; tp('tpScope').value = g ? 'sel' : 'table'; }
  tp('tpBs').value = v('--bs', 'solid'); tp('tpBw').value = parseInt(v('--bw', '1')) || 1; tp('tpBc').value = /^#[0-9a-f]{6}$/i.test(v('--bc', '')) ? v('--bc') : '#c4c0cc';
  tp('tpPad').value = parseInt(v('--pad', '5')) || 0; tp('tpCw').value = ''; tp('tpRh').value = '';
  tp('tpWidth').value = t.classList.contains('full') ? 'full' : 'fit';
  tp('tpPos').value = t.style.marginLeft === 'auto' ? (t.style.marginRight === 'auto' ? 'center' : 'right') : 'left';
  tp('tpHead').checked = t.rows[0] && t.rows[0].cells[0].tagName === 'TH'; tp('tpBand').checked = t.classList.contains('band'); tp('tpBandC').value = /^#[0-9a-f]{6}$/i.test(v('--band', '')) ? v('--band') : '#f4f1f8';
  tdlg.classList.remove('hidden'); tp('tpScope').focus();
}
tdlg.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); closeTableProps(); } });
tdlg.addEventListener('mousedown', (e) => { if (e.target === tdlg) closeTableProps(); });
tp('tpCancel').onclick = closeTableProps;
tp('tpReset').onclick = () => {
  const c = tpCell; if (!c) return; const t = c.closest('table');
  ['--bs', '--bw', '--bc', '--pad', '--band', 'margin-left', 'margin-right'].forEach((p) => t.style.removeProperty(p)); t.classList.remove('nb', 'band', 'full');
  t.querySelectorAll('td,th').forEach((x) => { ['background-color', 'color', 'text-align', 'vertical-align'].forEach((p) => x.style.removeProperty(p)); if (!x.getAttribute('style')) x.removeAttribute('style'); });
  changed(); closeTableProps();
};
tdlg.querySelector('form').addEventListener('submit', (e) => {
  e.preventDefault(); let c = tpCell; if (!c) return; const t = c.closest('table');
  const ri = c.parentElement.rowIndex, ci = c.cellIndex;   // the header switch replaces the first row's cells, so do it first and look the cell up again
  const hasHead = t.rows[0].cells[0].tagName === 'TH'; if (tp('tpHead').checked !== hasHead) toggleHeader(t.rows[0].cells[0]);
  c = tpCell = t.rows[ri].cells[ci];
  const scope = tp('tpScope').value, cells = cellsOf(c, scope);
  const set = (id, prop, map) => { const v = tp(id).value; if (v === 'keep') return; cells.forEach((x) => { if (v === 'default') x.style.removeProperty(prop); else x.style.setProperty(prop, map ? map(v) : v); }); };
  set('tpFill', 'background-color', (v) => (v === 'none' ? 'transparent' : tp('tpFillC').value));
  set('tpText', 'color', () => tp('tpTextC').value);
  set('tpAlign', 'text-align'); set('tpValign', 'vertical-align');
  cells.forEach((x) => { if (!x.getAttribute('style')) x.removeAttribute('style'); });
  t.style.setProperty('--bs', tp('tpBs').value); t.style.setProperty('--bw', Math.max(1, Math.min(8, +tp('tpBw').value || 1)) + 'px'); t.style.setProperty('--bc', tp('tpBc').value); t.classList.remove('nb');
  const pad = Math.max(0, Math.min(30, +tp('tpPad').value || 0)); t.style.setProperty('--pad', `${pad}px ${Math.round(pad * 1.6)}px`);
  t.classList.toggle('full', tp('tpWidth').value === 'full');
  const pos = tp('tpPos').value; t.style.marginLeft = pos === 'left' ? '' : 'auto'; t.style.marginRight = pos === 'center' ? 'auto' : '';
  t.classList.toggle('band', tp('tpBand').checked); t.style.setProperty('--band', tp('tpBandC').value);
  const cw = +tp('tpCw').value, rh = +tp('tpRh').value;
  if (cw >= 30) { const cg = ensureCols(t); const col = cg.children[Math.min(c.cellIndex, cg.children.length - 1)]; col.style.width = Math.round(cw) + 'px'; syncTableWidth(t); }
  if (rh >= 22) c.parentElement.style.height = Math.round(rh) + 'px';
  clearRange(); changed(); closeTableProps();
});
// ----- select a block of cells by dragging from one cell to another: only the cells inside that rectangle (never whole rows) -----
let cellRange = null;   // { t, r1, r2, c1, c2 }
const cellSel = el('div', { id: 'cellSel', class: 'hidden' }); document.body.append(cellSel);
const cellAt = (t, r, c) => (t.rows[r] ? t.rows[r].cells[c] : undefined);
const cellIn = (t, target) => { let c = target.closest?.('td,th'); while (c && c.closest('table') !== t) c = c.parentElement?.closest('td,th'); return c; };
const rangeOf = (cell) => (cellRange && cellRange.t === cell.closest('table') ? cellRange : null);
const rangeCells = (cell) => { const g = rangeOf(cell); if (!g) return [cell]; const out = []; for (let r = g.r1; r <= g.r2; r++) for (let c = g.c1; c <= g.c2; c++) { const x = cellAt(g.t, r, c); if (x) out.push(x); } return out; };
function clearRange() { cellRange = null; cellSel.classList.add('hidden'); document.body.classList.remove('cellsel'); }
function setRange(t, a, b) {
  const ar = a.parentElement.rowIndex, br = b.parentElement.rowIndex;
  cellRange = { t, r1: Math.min(ar, br), r2: Math.max(ar, br), c1: Math.min(a.cellIndex, b.cellIndex), c2: Math.max(a.cellIndex, b.cellIndex) }; drawRange();
}
function drawRange() {
  if (!cellRange) return;
  const { t, r1, r2, c1, c2 } = cellRange, a = t.isConnected && cellAt(t, r1, c1), b = t.isConnected && cellAt(t, r2, c2);
  if (!a || !b) return clearRange();
  const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
  Object.assign(cellSel.style, { left: ra.left + 'px', top: ra.top + 'px', width: rb.right - ra.left + 'px', height: rb.bottom - ra.top + 'px' });
  cellSel.classList.remove('hidden');
}
canvas.addEventListener('mousedown', (e) => {
  if (e.button !== 0 || RO()) return;
  const c = e.target.closest?.('td,th');
  if (!c || !c.closest('.body') || !canvas.contains(c)) return clearRange();
  const t = c.closest('table');
  if (e.shiftKey && curCell && curCell.closest('table') === t) { e.preventDefault(); setRange(t, curCell, c); return; }   // Shift+click: from the cell with the cursor
  clearRange();
  let on = false;
  const move = (ev) => {
    const o = cellIn(t, ev.target); if (!o || (!on && o === c)) return;
    on = true; document.body.classList.add('cellsel'); setRange(t, c, o);
  };
  const up = () => {
    document.removeEventListener('mousemove', move); document.removeEventListener('mouseup', up); document.body.classList.remove('cellsel');
    if (on) putCaret(c);   // the cursor goes back into the first cell; the block stays selected
  };
  document.addEventListener('mousemove', move); document.addEventListener('mouseup', up);
});
document.addEventListener('keydown', (e) => {
  if (!cellRange || !e.target.closest?.('#canvas')) return;
  if (['Shift', 'Control', 'Alt', 'Meta'].includes(e.key)) return;
  if ((e.ctrlKey || e.metaKey) && !e.altKey && ['b', 'i', 'u'].includes(e.key.toLowerCase())) { e.preventDefault(); exec({ b: 'bold', i: 'italic', u: 'underline' }[e.key.toLowerCase()]); return; }
  if (e.ctrlKey || e.metaKey) return;
  if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); rangeCells(cellRange.t.rows[cellRange.r1].cells[cellRange.c1]).forEach((x) => (x.innerHTML = '<br>')); changed(); return; }
  clearRange();   // anything else: the cursor is in the first cell, carry on there
}, true);
const rowSpan = (c) => { const g = rangeOf(c); return g ? [g.r1, g.r2] : [c.parentElement.rowIndex, c.parentElement.rowIndex]; };
const colSpan = (c) => { const g = rangeOf(c); return g ? [g.c1, g.c2] : [c.cellIndex, c.cellIndex]; };
function selectBlock(c, kind) {   // then Bold, colours, fill, delete etc. apply to all of those cells
  const t = c.closest('table'), ri = c.parentElement.rowIndex, ci = c.cellIndex, lastR = t.rows.length - 1, lastC = Math.max(...[...t.rows].map((r) => r.cells.length)) - 1;
  cellRange = { t, r1: kind === 'row' ? ri : 0, r2: kind === 'row' ? ri : lastR, c1: kind === 'col' ? ci : 0, c2: kind === 'col' ? ci : lastC };
  document.body.classList.remove('cellsel'); drawRange(); putCaret(c);
}
function insRows(c, after) {   // as many rows as are selected, above or below the block
  const t = c.closest('table'), [r1, r2] = rowSpan(c), [c1] = colSpan(c), ref = cellAt(t, after ? r2 : r1, c1) || t.rows[after ? r2 : r1].cells[0];
  for (let i = r1; i <= r2; i++) addRow(ref, after); clearRange();
}
function insCols(c, after) {
  const t = c.closest('table'), [r1] = rowSpan(c), [c1, c2] = colSpan(c), ref = cellAt(t, r1, after ? c2 : c1);
  for (let i = c1; i <= c2; i++) addCol(ref, after); clearRange();
}
function delRows(c) {
  const t = c.closest('table'), [r1, r2] = rowSpan(c); clearRange();
  if (r2 - r1 + 1 >= t.rows.length) return delTable(c);
  const next = t.rows[r2 + 1] || t.rows[r1 - 1], ci = c.cellIndex;
  for (let r = r2; r >= r1; r--) t.rows[r].remove(); putCaret(next.cells[Math.min(ci, next.cells.length - 1)]);
}
function delCols(c) {
  const t = c.closest('table'), [c1, c2] = colSpan(c), row = c.parentElement; clearRange();
  if (c2 - c1 + 1 >= row.cells.length) return delTable(c);
  const cg = t.querySelector(':scope > colgroup'), sync = cg && cg.children.length === row.cells.length;
  for (let i = c2; i >= c1; i--) { if (sync) cg.children[i].remove(); for (const r of t.rows) if (r.cells[i]) r.cells[i].remove(); }
  if (sync) syncTableWidth(t); putCaret(row.cells[Math.min(c1, row.cells.length - 1)]);
}
let curCell = null;
const tableBar = el('div', { id: 'tableBar', class: 'hidden' });
[['⚙ Properties', 'Table properties: fill, borders, sizes, alignment', (c) => openTableProps(c)], ['▢ No fill', 'Make the selected cells (or the whole table) transparent', (c) => (rangeOf(c) ? rangeCells(c) : cellsOf(c, 'table')).forEach((x) => (x.style.backgroundColor = 'transparent'))], null,
 ['↑ Row', 'Insert row above (as many as are selected)', (c) => insRows(c, false)], ['↓ Row', 'Insert row below (as many as are selected)', (c) => insRows(c, true)],
 ['← Col', 'Insert column left (as many as are selected)', (c) => insCols(c, false)], ['→ Col', 'Insert column right (as many as are selected)', (c) => insCols(c, true)], null,
 ['✕ Row', 'Delete the selected rows', delRows], ['✕ Col', 'Delete the selected columns', delCols], null,
 ['Header', 'Turn the first row into a header row (or back)', toggleHeader], ['Borders', 'Show or hide the borders', toggleBorders], ['🗑 Table', 'Delete the whole table', delTable],
 ['Select row', 'Select every cell in this row', (c) => selectBlock(c, 'row')], ['Select column', 'Select every cell in this column', (c) => selectBlock(c, 'col')], ['Select table', 'Select every cell in the table', (c) => selectBlock(c, 'all')],
].forEach((d) => tableBar.append(d ? el('button', { type: 'button', text: d[0], title: d[1], onclick: () => { if (!curCell) return; d[2](curCell); changed(); updateTableBar(); } }) : el('span', { class: 'sep' })));
$('#toolbar').before(tableBar);
tableBar.addEventListener('mousedown', (e) => e.preventDefault());
function updateTableBar() {
  drawRange();
  const s = getSelection(); let n = s && s.anchorNode; n = n && (n.nodeType === 1 ? n : n.parentElement);
  const cell = n && n.closest && n.closest('td,th'), body = cell && cell.closest('.body');
  curCell = cell && body && canvas.contains(body) ? cell : null;
  // wait for the mouse button to come up, so the page doesn't shift in the middle of a drag
  if (pressing) return;
  const open = $('#btnTableOpts');
  if (open) open.style.visibility = curCell ? '' : 'hidden';   // keeps its place, so the ribbon doesn't reflow
  if (!curCell) closeTableMenu();
}
let pressing = false;
function closeTableMenu() { tableBar.classList.add('hidden'); $('#btnTableOpts')?.setAttribute('aria-expanded', 'false'); }
canvas.addEventListener('pointerdown', () => (pressing = true), true);
for (const ev of ['pointerup', 'pointercancel']) document.addEventListener(ev, () => { pressing = false; setTimeout(updateTableBar, 0); }, true);
document.addEventListener('selectionchange', updateTableBar);
// ---------- right-click inside a table: the table actions ----------
function tableMenu(x, y, cell) {
  const it = (icon, label, fn, off) => el('button', { type: 'button', role: 'menuitem', ...(off ? { disabled: true } : {}), onclick: () => { closeCtx(); fn(); } },
    el('span', { class: 'ic', text: icon }), el('span', { class: 'lb', text: label }));
  const act = (fn) => () => { if (!cell.isConnected) return; curCell = cell; fn(cell); changed(); updateTableBar(); };
  const sep = () => el('div', { class: 'sep' });
  ctxMenu.replaceChildren(
    it('✂', 'Cut', () => $('#btnCut').onclick()), it('⧉', 'Copy', () => $('#btnCopy').onclick()), it('📋', 'Paste', () => $('#btnPaste').onclick()),
    sep(), it('↑', 'Insert Row Above', act((c) => insRows(c, false))), it('↓', 'Insert Row Below', act((c) => insRows(c, true))),
    it('←', 'Insert Column Left', act((c) => insCols(c, false))), it('→', 'Insert Column Right', act((c) => insCols(c, true))),
    sep(), it('✕', 'Delete Row', act(delRows)), it('✕', 'Delete Column', act(delCols)), it('🗑', 'Delete Table', act(delTable)),
    sep(), it('▤', 'Select Row', act((c) => selectBlock(c, 'row'))), it('▥', 'Select Column', act((c) => selectBlock(c, 'col'))), it('▦', 'Select Table', act((c) => selectBlock(c, 'all'))),
    sep(), it('▢', 'No Fill (transparent)', act((c) => (rangeOf(c) ? rangeCells(c) : cellsOf(c, 'table')).forEach((q) => (q.style.backgroundColor = 'transparent')))),
    it('▭', 'Header Row On / Off', act(toggleHeader)), it('▦', 'Borders On / Off', act(toggleBorders)),
    sep(), it('⚙', 'Table Properties…', act((c) => openTableProps(c))));
  ctxMenu.classList.remove('hidden');
  ctxMenu.style.left = Math.max(4, Math.min(x, innerWidth - ctxMenu.offsetWidth - 4)) + 'px'; ctxMenu.style.top = Math.max(4, Math.min(y, innerHeight - ctxMenu.offsetHeight - 4)) + 'px';
}
canvas.addEventListener('contextmenu', (e) => {
  const cell = e.target instanceof Element && e.target.closest('td,th'), body = cell && cell.closest('.body');
  if (!cell || !body || !canvas.contains(body) || RO()) return;   // read-only: the browser's own menu (copy)
  e.preventDefault();
  const picked = rangeOf(cell) && rangeCells(cell).includes(cell);   // right-click inside a selected block keeps that block
  if (!picked) { clearRange(); putCaret(cell); }
  curCell = cell; updateTableBar();
  tableMenu(e.clientX, e.clientY, cell);
});
// ---------- files, audio and recording (stored inside the page, so they lock and export with it) ----------
const MAX_FILE = 30 * 1024 * 1024;
const WARN_SIZE = 300 * 1024 * 1024, MAX_BACKUP = 500 * 1024 * 1024, warned = new Set();
async function checkSize(id, always) {
  if (!id || (!always && warned.has(id))) return;
  const { bytes } = await api('GET', '/notebooks/' + id + '/size');
  if (bytes <= WARN_SIZE) return warned.delete(id);
  warned.add(id);
  alert('This notebook is about ' + Math.round(bytes / 1048576) + ' MB, over the 300 MB warning level. It may become slow, and very large notebooks may fail to back up or reopen on a device with little memory. Consider moving some pages to another notebook.');
}
const readURL = (blob) => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = rej; r.readAsDataURL(blob); });
function saveDataURL(name, url) {
  const b64 = url.slice(url.indexOf(',') + 1);
  if (window.AndroidBridge?.saveFile) return window.AndroidBridge.saveFile(name, b64);
  const blob = new Blob([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], { type: 'application/octet-stream' });
  const u = URL.createObjectURL(blob), a = el('a', { href: u, download: name }); document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(u), 10000);
}
const FILE_ICONS = [[/\.pdf$/i, 'pdf'], [/\.(docx?|odt|rtf)$/i, 'doc'], [/\.(txt|md|log)$/i, 'txt'], [/\.(xlsx?|csv|ods)$/i, 'xls'], [/\.(pptx?|odp)$/i, 'ppt'], [/\.(zip|rar|7z|gz|tar)$/i, 'zip'], [/\.(png|jpe?g|gif|webp|svg|bmp)$/i, 'img']];
function asTile(a) {   // the picture on the tile comes from CSS (.kn-ic.pdf etc.), so old tiles update too
  const name = a.getAttribute('download') || 'file';
  a.title = name;
  a.replaceChildren(el('span', { class: 'kn-ic ' + ((FILE_ICONS.find(([r]) => r.test(name)) || [0, 'file'])[1]) }), el('span', { class: 'kn-name', text: name }));
}
async function insertAttachment(blob, name, isAudio, pos) {
  if (blob.size > MAX_FILE) return alert('That file is too large (limit 30 MB).');
  if (!(await ensurePage())) return alert('Open a page first.');
  let url = await readURL(blob);
  if (!isAudio) url = 'data:application/octet-stream;base64,' + url.slice(url.indexOf(',') + 1);
  const link = el('a', { class: 'kn-file', href: url, download: name, title: name, text: '⬇ ' + name });
  if (!isAudio) asTile(link);
  const item = el('div', { contenteditable: 'false', class: 'kn-att' }, ...(isAudio ? [el(isAudio === 'video' ? 'video' : 'audio', { controls: '', src: url })] : []), link);
  placeObject(item, isAudio ? 340 : 130, pos); selectObj(item);   // exactly at the cursor, and selected: drag it elsewhere if you like
  await flush(); await checkSize(S.nb);
}
canvas.addEventListener('click', (e) => { if (e.target.closest('a.kn-file')) e.preventDefault(); });   // a click only selects the file; double-click (or ⬇ Save) saves it
canvas.addEventListener('dblclick', (e) => { const a = e.target.closest('a.kn-file'); if (a) saveObj(a.closest('.kn-att') || a); });
for (const [btn, input, isAudio] of [['#btnFile', '#anyFile', false], ['#btnAudio', '#audioFile', true]]) {
  $(btn).onclick = () => $(input).click();
  $(input).onchange = (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) insertAttachment(f, f.name, isAudio); };
}
let recorder = null, starting = false;
$('#btnRecord').onclick = async () => {
  if (recorder) return recorder.stop();
  if (starting) return;
  starting = true;
  let stream;
  try {
    if (!(await ensurePage())) return alert('Open a page first.');
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const rec = new MediaRecorder(stream, { audioBitsPerSecond: 32000 }), parts = [], page = S.page, began = Date.now(), btn = $('#btnRecord');
    const tick = setInterval(() => {
      const s = Math.floor((Date.now() - began) / 1000);
      btn.textContent = '⏹ Stop ' + Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
      if (s >= 20 * 60) rec.stop();
    }, 500);
    rec.ondataavailable = (e) => parts.push(e.data);
    rec.onstop = async () => {
      clearInterval(tick); stream.getTracks().forEach((t) => t.stop()); recorder = null; btn.innerHTML = btn.dataset.face || '🎤'; btn.classList.remove('recording');
      const blob = new Blob(parts, { type: (rec.mimeType || 'audio/webm').split(';')[0] });
      const name = 'Recording ' + new Date(began).toISOString().slice(0, 19).replace(/[T:]/g, '-') + (blob.type.includes('mp4') ? '.m4a' : '.webm');
      // if you moved to another page meanwhile, don't put it in the wrong place: save it as a file instead
      if (S.page === page) insertAttachment(blob, name, true);
      else if (confirm('You left the page while recording. Save the recording as a file?')) saveDataURL(name, await readURL(blob));
    };
    rec.start(); recorder = rec; btn.textContent = '⏹ Stop 0:00'; btn.classList.add('recording');
  } catch { stream?.getTracks().forEach((t) => t.stop()); alert('Could not record. Check that microphone access is allowed.'); }
  finally { starting = false; }
};
async function target() {   // the note to type into; creates one if needed
  let b = focusedBody() || restoreSelection();
  if (!b) { await startTyping(); b = focusedBody(); }
  return b;
}
async function insert(cmd, val) { if (!(await target())) return; document.execCommand(cmd, false, val); changed(); }
// ---------- clipboard and format painter ----------
$('#btnCut').onclick = () => { restoreSelection(); document.execCommand('cut'); changed(); };
$('#btnCopy').onclick = () => { restoreSelection(); document.execCommand('copy'); };
$('#btnPaste').onclick = async () => {
  let text; try { text = await navigator.clipboard.readText(); } catch { return alert('Paste is blocked here. Use Ctrl+V, or long-press and choose Paste.'); }
  if (text) insert('insertText', text);
};
let paint = null;
const STATES = ['bold', 'italic', 'underline', 'strikeThrough'];
$('#btnPainter').onclick = () => {
  if (!restoreSelection()) return;
  paint = { states: STATES.map((c) => document.queryCommandState(c)), color: document.queryCommandValue('foreColor'), font: document.queryCommandValue('fontName') };
  const n = getSelection().anchorNode; paint.size = getComputedStyle(n.nodeType === 1 ? n : n.parentElement).fontSize;
  $('#btnPainter').classList.add('armed');
};
canvas.addEventListener('pointerup', () => setTimeout(() => {
  const body = focusedBody(); if (!paint || !body || getSelection().isCollapsed) return;
  STATES.forEach((c, i) => { if (document.queryCommandState(c) !== paint.states[i]) document.execCommand(c); });
  document.execCommand('styleWithCSS', false, true); document.execCommand('foreColor', false, paint.color); document.execCommand('fontName', false, paint.font);
  document.execCommand('styleWithCSS', false, false); pxSize = parseFloat(paint.size); document.execCommand('fontSize', false, '7'); applySize(body);
  paint = null; $('#btnPainter').classList.remove('armed'); changed();
}, 0));
// ---------- tags and time stamps ----------
$('#btnStar').onclick = () => insert('insertText', '⭐ ');
$('#btnAsk').onclick = () => insert('insertText', '❓ ');
document.addEventListener('keydown', (e) => {
  const id = { 1: '#btnTodo', 2: '#btnStar', 3: '#btnAsk' }[e.key];
  if (id && (e.ctrlKey || e.metaKey) && !e.altKey) { e.preventDefault(); $(id).click(); }
});
const today = () => new Date().toLocaleDateString(undefined, { day: '2-digit', month: 'short', year: 'numeric' });
const autoClock = () => new Date().toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
$('#btnDate').onclick = () => insert('insertText', today());
$('#btnTime').onclick = () => insert('insertText', clock());
$('#btnDateTime').onclick = () => insert('insertText', today() + ' ' + clock());
// ---------- links ----------
$('#btnLink').onclick = async () => {
  const sel = lastRange ? lastRange.toString() : '';
  let url = (prompt('Link address:') || '').trim(); if (!url) return;
  if (!/^(https?:|mailto:)/i.test(url)) url = 'https://' + url;
  const a = el('a', { class: 'kn-link', href: url, text: sel || url });
  insert('insertHTML', a.outerHTML + '&nbsp;');
};
canvas.addEventListener('click', (e) => {
  const a = e.target.closest('a[href]'); if (!a || a.classList.contains('kn-file')) return;
  e.preventDefault(); const url = a.getAttribute('href');
  if (url.startsWith('#kn-group-')) return openGroupLink(url.slice(10));
  if (!/^(https?:|mailto:)/i.test(url)) return;
  if (window.AndroidBridge) location.href = url; else window.open(url, '_blank', 'noopener');
});
// ---------- insert space: then click where the gap should start ----------
let spacing = false;
$('#btnSpace').onclick = () => { spacing = !spacing; $('#btnSpace').classList.toggle('armed', spacing); };
canvas.addEventListener('pointerdown', (e) => {
  if (!spacing || !S.data) return;
  e.stopImmediatePropagation(); e.preventDefault();
  const y = (e.clientY - canvas.getBoundingClientRect().top) / pzk, gap = 120;
  canvas.querySelectorAll('.box').forEach((b) => { if (b.offsetTop + b.offsetHeight > y) b.style.top = b.offsetTop + gap + 'px'; });
  S.data.content.strokes.forEach((s) => { if (s.pts.some((p) => p[1] > y)) s.pts.forEach((p) => (p[1] += gap)); });
  spacing = false; $('#btnSpace').classList.remove('armed'); renderInk(); changed();
}, true);
// ---------- printout and spreadsheet ----------
function csvRows(text, sep) {
  const rows = [[]]; let cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c !== '"') cell += c; else if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; }
    else if (c === '"' && !cell) q = true;
    else if (c === sep) { rows.at(-1).push(cell); cell = ''; }
    else if (c === '\n') { rows.at(-1).push(cell); cell = ''; rows.push([]); }
    else if (c !== '\r') cell += c;
  }
  rows.at(-1).push(cell);
  return rows.filter((r) => r.some(Boolean));
}
$('#btnSheet').onclick = () => $('#sheetFile').click();
$('#sheetFile').onchange = async (e) => {
  const f = e.target.files[0]; e.target.value = ''; if (!f) return;
  if (f.size > 200 * 1024) return alert('That spreadsheet is too large (limit 200 KB of CSV).');
  const rows = csvRows(await f.text(), /\.tsv$/i.test(f.name) ? '\t' : ','); if (!rows.length) return;
  const n = Math.max(...rows.map((r) => r.length));
  insert('insertHTML', '<table class="kn">' + rows.map((r) => '<tr>' + Array.from({ length: n }, (_, i) => '<td>' + (esc(r[i] || '') || '<br>') + '</td>').join('') + '</tr>').join('') + '</table><div><br></div>');
};
$('#btnPrintout').onclick = () => $('#printFile').click();
$('#printFile').onchange = async (e) => {
  const f = e.target.files[0]; e.target.value = ''; if (!f) return;
  if (f.type.startsWith('image/')) { if (await target()) insertImage(f); return; }
  if (!/\.(txt|md|csv)$/i.test(f.name) || f.size > 200 * 1024) return alert('Printout works with pictures and small text files. Use File to attach anything else.');
  insert('insertHTML', plainToHtml(await f.text()));
};
// ---------- screen clipping: capture the screen, then drag over the part to keep ----------
if (!navigator.mediaDevices?.getDisplayMedia) $('#btnClip').classList.add('hidden');
$('#btnClip').onclick = async () => {
  if (!(await target())) return;
  let stream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({ video: true });
    const v = document.createElement('video'); v.muted = true; v.srcObject = stream; await v.play();
    await new Promise((r) => setTimeout(r, 300));
    const shot = el('canvas', {}); shot.width = v.videoWidth; shot.height = v.videoHeight; shot.getContext('2d').drawImage(v, 0, 0);
    const box = el('div', { id: 'clipBox', class: 'hidden' }), over = el('div', { id: 'clipOver' }, el('p', { text: 'Drag over the area to keep. Esc cancels.' }), shot, box);
    document.body.append(over);
    let from = null;
    const done = () => { over.remove(); document.removeEventListener('keydown', key); };
    const key = (e) => { if (e.key === 'Escape') done(); };
    document.addEventListener('keydown', key);
    shot.onpointerdown = (e) => { from = [e.clientX, e.clientY]; shot.setPointerCapture(e.pointerId); box.classList.remove('hidden'); };
    shot.onpointermove = (e) => { if (from) Object.assign(box.style, { left: Math.min(from[0], e.clientX) + 'px', top: Math.min(from[1], e.clientY) + 'px', width: Math.abs(e.clientX - from[0]) + 'px', height: Math.abs(e.clientY - from[1]) + 'px' }); };
    shot.onpointerup = (e) => {
      if (!from) return;
      const r = shot.getBoundingClientRect(), k = shot.width / r.width;
      const w = Math.abs(e.clientX - from[0]) * k, h = Math.abs(e.clientY - from[1]) * k;
      if (w < 5 || h < 5) { from = null; return; }
      const cut = document.createElement('canvas'); cut.width = w; cut.height = h;
      cut.getContext('2d').drawImage(shot, (Math.min(from[0], e.clientX) - r.left) * k, (Math.min(from[1], e.clientY) - r.top) * k, w, h, 0, 0, w, h);
      done(); cut.toBlob((b) => insertImage(new File([b], 'clip.png', { type: 'image/png' }), { standalone: true }));
    };
  } catch { /* cancelled */ } finally { stream?.getTracks().forEach((t) => t.stop()); }
};
// ---------- video recording (2 minutes) ----------
let filming = null, opening = false;
$('#btnVideo').onclick = async () => {
  if (filming) return filming.stop();
  if (opening) return;
  opening = true;
  let stream;
  try {
    if (!(await ensurePage())) return alert('Open a page first.');
    stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: { width: 480 } });
    const rec = new MediaRecorder(stream, { videoBitsPerSecond: 400000, audioBitsPerSecond: 32000 }), parts = [], page = S.page, btn = $('#btnVideo');
    const view = el('video', { id: 'camView' }); view.muted = true; view.srcObject = stream; document.body.append(view); view.play();
    const limit = setTimeout(() => rec.stop(), 120000);
    rec.ondataavailable = (e) => parts.push(e.data);
    rec.onstop = async () => {
      clearTimeout(limit); stream.getTracks().forEach((t) => t.stop()); view.remove(); filming = null; btn.innerHTML = btn.dataset.face || '🎥'; btn.classList.remove('recording');
      const blob = new Blob(parts, { type: (rec.mimeType || 'video/webm').split(';')[0] });
      const name = 'Video ' + new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-') + (blob.type.includes('mp4') ? '.mp4' : '.webm');
      if (S.page === page) insertAttachment(blob, name, 'video');
      else if (confirm('You left the page while recording. Save the video as a file?')) saveDataURL(name, await readURL(blob));
    };
    rec.start(); filming = rec; btn.textContent = '⏹ Stop'; btn.classList.add('recording');
  } catch { stream?.getTracks().forEach((t) => t.stop()); alert('Could not record. Check that camera and microphone access are allowed.'); }
  finally { opening = false; }
};
$('#btnImage').onclick = () => $('#imgFile').click();
$('#imgFile').onchange = async (e) => { const f = e.target.files[0]; e.target.value = ''; if (f && (await ensurePage())) insertImage(f, { standalone: true }); };

function downscale(file, max = 1200) {
  return new Promise((res, rej) => {
    const img = new Image(), url = URL.createObjectURL(file);
    img.onload = () => {
      const k = Math.min(1, max / Math.max(img.width, img.height)), c = document.createElement('canvas');
      c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height); URL.revokeObjectURL(url);
      res(c.toDataURL(file.type === 'image/png' ? 'image/png' : 'image/jpeg', 0.85));
    };
    img.onerror = rej; img.src = url;
  });
}
async function insertImage(file, opts = {}) {
  if (!S.data || !file.type.startsWith('image/')) return;
  let src; try { src = await downscale(file); } catch { return alert('Could not read that image.'); }
  if (opts.standalone) {   // its own object on the page: placed in view, selected, ready to drag
    const img = new Image(); img.src = src; try { await img.decode(); } catch { /* size unknown */ }
    const el_ = document.createElement('img'); el_.src = src;
    placeObject(el_, Math.min(Math.max((img.naturalWidth || 300) + 14, 120), 380), opts.pos); selectObj(el_); return;
  }
  let b = ensureBody();
  if (!b) { const box = buildBox({ id: uid(), x: 40, y: 40 + canvas.querySelectorAll('.box').length * 30, w: 360, html: '' }); b = box.querySelector('.body'); b.focus(); }
  document.execCommand('insertHTML', false, `<img src="${src}">`); changed();
}
// ---------- paste options (Keep source formatting / Merge formatting / Keep text only) ----------
const esc = (t) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const plainToHtml = (t) => t.replace(/\r\n?/g, '\n').split('\n').map(esc).join('<br>');
function htmlToText(html) {
  const doc = new DOMParser().parseFromString('<body>' + html + '</body>', 'text/html');
  doc.querySelectorAll('script,style').forEach((n) => n.remove());
  doc.body.querySelectorAll('p,div,li,tr,h1,h2,h3,h4,h5,h6,br').forEach((n) => n.after('\n'));
  doc.body.querySelectorAll('td,th').forEach((n) => n.after('\t'));
  return doc.body.textContent.replace(/\n{3,}/g, '\n\n').trim();
}
const PASTE_CLASSES = new Set(['todo', 'kn', 'nb', 'band', 'full']);
const LAYOUT_PROPS = /^(width|height|min-width|min-height|max-width|margin-(left|right)|padding(-(top|right|bottom|left))?|line-height|white-space)$/;

// ---------- Word / Office clean-up ----------
const isWordHtml = (h) => /urn:schemas-microsoft-com:office|class="?Mso|<o:p>|mso-/i.test(h);
function wordLists(doc) {
  const isItem = (p) => p.tagName === 'P' && (/^MsoListParagraph/i.test(p.className) || /mso-list\s*:\s*(?!none)/i.test(p.getAttribute('style') || ''));
  const paras = [...doc.body.querySelectorAll('p')].filter(isItem);
  const done = new Set();
  paras.forEach((first) => {
    if (done.has(first)) return;
    const run = [first]; let n = first.nextElementSibling;
    while (n && isItem(n)) { run.push(n); n = n.nextElementSibling; }
    run.forEach((p) => done.add(p));
    const root = doc.createElement('div'); first.before(root);
    const stack = [];   // {level, list}
    run.forEach((p) => {
      const lvl = +((p.getAttribute('style') || '').match(/mso-list\s*:[^;]*?level(\d+)/i) || [0, 1])[1] || 1;
      const ign = p.querySelector('span[style*="mso-list:Ignore" i], span[style*="mso-list: Ignore" i]');
      const bullet = (ign ? ign.textContent : '').replace(/\u00a0/g, ' ').trim();
      if (ign) ign.remove();
      const ordered = /^(\d+|[a-z]|[ivxlcdm]+)[.)]$/i.test(bullet);
      while (stack.length && stack[stack.length - 1].level > lvl) stack.pop();
      let top = stack[stack.length - 1];
      if (!top || top.level < lvl) {
        const list = doc.createElement(ordered ? 'ol' : 'ul');
        if (top) { (top.list.lastElementChild || top.list.appendChild(doc.createElement('li'))).append(list); } else root.append(list);
        top = { level: lvl, list }; stack.push(top);
      }
      const li = doc.createElement('li'); li.append(...p.childNodes); top.list.append(li); p.remove();
    });
    root.replaceWith(...root.childNodes);
  });
}
function wordDefaults(css) {
  return css.replace(/(^|;)\s*font-family\s*:[^;]*/gi, '$1')
    .replace(/(^|;)\s*font-size\s*:\s*(10|10\.5|11|12)(\.0)?pt\s*(?=;|$)/gi, '$1')
    .replace(/(^|;)\s*color\s*:\s*(windowtext|black|#000000?)\s*(?=;|$)/gi, '$1')
    .replace(/(^|;)\s*background(-color)?\s*:\s*(white|#fff(fff)?|window)\s*(?=;|$)/gi, '$1');
}
// pictures: Word and web pages give a link the app cannot load, but the clipboard may also hold the picture itself
async function prepImages(html, files) {
  if (!/<img/i.test(html)) return html;
  const doc = new DOMParser().parseFromString('<body>' + html + '</body>', 'text/html');
  let k = 0;
  for (const img of [...doc.body.querySelectorAll('img')]) {
    const src = img.getAttribute('src') || '';
    try {
      if (!/^(data:image\/|blob:)/i.test(src)) { const f = files[k++]; if (f) img.setAttribute('src', await downscale(f)); }
      else if (/^data:image\//i.test(src) && src.length > 600000) {   // oversized picture: shrink so the page stays light
        const blob = await (await fetch(src)).blob(); img.setAttribute('src', await downscale(blob));
      }
    } catch { /* keep as is */ }
  }
  return doc.body.innerHTML;
}
function pasteContent(html, text, mode) {
  if (mode === 'text') return plainToHtml(text || htmlToText(html));
  const word = isWordHtml(html);
  const doc = new DOMParser().parseFromString('<body>' + (word ? html : html.replace(/<!--[\s\S]*?-->/g, '')) + '</body>', 'text/html');
  if (word) {   // Word's list paragraphs and bullet spans live in comments and mso-* styles: turn them into real lists first
    const walk = doc.createTreeWalker(doc.body, NodeFilter.SHOW_COMMENT), dead = [];
    while (walk.nextNode()) dead.push(walk.currentNode);
    dead.forEach((c) => c.remove());
    wordLists(doc);
    doc.body.querySelectorAll('o\\:p').forEach((n) => n.replaceWith(...n.childNodes));
    doc.body.querySelectorAll('p').forEach((p) => { if (!p.textContent.replace(/\u00a0/g, '').trim() && !p.querySelector('img,table')) p.innerHTML = '<br>'; });
  }
  doc.querySelectorAll('script,style,iframe,object,embed,link,meta,form,base,title,noscript,svg,canvas,video,audio,textarea,select,button').forEach((n) => n.remove());
  doc.body.querySelectorAll('p').forEach((p) => {
    if (!/(^|;)\s*margin(-top|-bottom)?\s*:\s*0(\.0+)?(in|pt|px|cm|em)?\s*(;|$)/i.test(p.getAttribute('style') || '')) return;
    const line = doc.createElement('div');
    [...p.attributes].forEach((a) => line.setAttribute(a.name, a.value));
    line.append(...p.childNodes); p.replaceWith(line);
  });
  doc.body.querySelectorAll('*').forEach((n) => {
    const tag = n.tagName.toLowerCase(), isTable = /^(table|td|th|tr|col|colgroup)$/.test(tag);
    if (tag === 'img' && !/^(data:image\/|blob:)/i.test(n.getAttribute('src') || '')) { n.remove(); return; }   // remote pictures cannot load (offline)
    const st = n.getAttribute('style') || '';
    if (mode === 'merge') {   // keep structure and emphasis, drop fonts, colours and sizes
      if (/font-weight:\s*(bold|[6-9]00)/i.test(st)) wrapKids(n, 'b');
      if (/font-style:\s*italic/i.test(st)) wrapKids(n, 'i');
      if (/text-decoration[^;]*underline/i.test(st)) wrapKids(n, 'u');
      if (/text-decoration[^;]*line-through/i.test(st)) wrapKids(n, 's');
    }
    [...n.attributes].forEach((at) => {
      const name = at.name.toLowerCase(), val = at.value.trim();
      if (name === 'style') {
        const keepStyle = mode === 'source' ? safeStyle(word ? wordDefaults(val) : val, isTable ? null : { test: (p) => !LAYOUT_PROPS.test(p) && !/^border|^--/.test(p) }) : '';
        if (keepStyle) n.setAttribute('style', keepStyle); else n.removeAttribute('style');
      } else if (name === 'class') { const k = val.split(/\s+/).filter((c) => PASTE_CLASSES.has(c)).join(' '); if (k) n.setAttribute('class', k); else n.removeAttribute('class'); }
      else if (name === 'href') { if (!/^(https?:|mailto:|#kn-group-)/i.test(val)) n.removeAttribute('href'); }
      else if (!['src', 'alt', 'colspan', 'rowspan', 'type', 'checked', 'start', 'dir'].includes(name)) n.removeAttribute(at.name);
    });
    if (word) [...n.childNodes].forEach((c) => { if (c.nodeType === 3 && c.nodeValue.trim()) c.nodeValue = c.nodeValue.replace(/\u00a0+/g, ' '); });
    if (mode === 'merge' && (tag === 'font' || (tag === 'span' && !n.attributes.length))) n.replaceWith(...n.childNodes);
  });
  return doc.body.innerHTML;
}
function wrapKids(n, tag) { const w = document.createElement(tag); while (n.firstChild) w.append(n.firstChild); n.append(w); }

let pasteCtx = null, pasteAsText = false;
const pasteBar = el('div', { id: 'pasteBar', class: 'hidden' });
[['source', 'Keep source formatting'], ['merge', 'Merge formatting'], ['text', 'Keep text only']].forEach(([m, label]) =>
  pasteBar.append(el('button', { type: 'button', 'data-mode': m, text: label, onclick: () => applyPaste(m, false) })));
pasteBar.append(el('button', { type: 'button', class: 'x', title: 'Dismiss', text: '✕', onclick: () => hidePasteBar() }));
document.body.append(pasteBar);
pasteBar.addEventListener('mousedown', (e) => e.preventDefault());
function hidePasteBar() { pasteBar.classList.add('hidden'); pasteCtx = null; }
document.addEventListener('keydown', (e) => {
  pasteAsText = (e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'v';
  if (!['Shift', 'Control', 'Alt', 'Meta'].includes(e.key) && !((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'v')) hidePasteBar();
}, true);
document.addEventListener('mousedown', (e) => { if (!e.target.closest('#pasteBar')) hidePasteBar(); }, true);
function showPasteBar() {
  pasteBar.querySelectorAll('button[data-mode]').forEach((b) => b.classList.toggle('on', b.dataset.mode === pasteCtx.mode));
  pasteBar.classList.remove('hidden');
  const s = getSelection(); let r = s.rangeCount ? s.getRangeAt(0).getBoundingClientRect() : null;
  if (!r || (!r.width && !r.height && !r.top)) r = pasteCtx.body.getBoundingClientRect();
  pasteBar.style.left = Math.max(8, Math.min(r.left, innerWidth - pasteBar.offsetWidth - 8)) + 'px';
  pasteBar.style.top = Math.min(innerHeight - pasteBar.offsetHeight - 8, r.bottom + 8) + 'px';
}
function setCaretAt(marker) { const r = document.createRange(); r.setStartBefore(marker); r.collapse(true); marker.remove(); const s = getSelection(); s.removeAllRanges(); s.addRange(r); }
function applyPaste(mode, first) {
  const c = pasteCtx; if (!c) return;
  if (!first) { c.body.innerHTML = c.snap; c.body.focus(); setCaretAt(c.body.querySelector('[data-pc]')); }   // go back to before the paste
  document.execCommand('insertHTML', false, pasteContent(c.html, c.text, mode));
  c.mode = mode; changed(); showPasteBar();
}
// a file copied in the computer's file manager (not text or a picture) becomes an attachment
function attachPasted(e) {
  const data = e.clipboardData, file = [...(data?.files || [])].find((f) => !f.type.startsWith('image/'));
  if (!file || data.getData('text/html')) return false;
  e.preventDefault();
  if (RO()) roNote(); else insertAttachment(file, file.name, false);
  return true;
}
function onPaste(e) {
  const files = [...(e.clipboardData?.files || [])].filter((f) => f.type.startsWith('image/'));
  const words = htmlToText(e.clipboardData?.getData('text/html') || '');
  if (files.length && !words) { e.preventDefault(); insertImage(files[0]); return; }
  if (attachPasted(e)) return;
  const html = e.clipboardData?.getData('text/html'), text = e.clipboardData?.getData('text/plain') || '';
  if (pasteAsText) { e.preventDefault(); hidePasteBar(); document.execCommand('insertHTML', false, plainToHtml(text)); changed(); return; }   // Ctrl+Shift+V
  if (!html) { hidePasteBar(); return; }   // plain text: nothing to choose
  e.preventDefault();
  const body = e.currentTarget;
  if (!getSelection().isCollapsed) document.execCommand('delete');
  const rng = getSelection().getRangeAt(0), mk = document.createElement('span'); mk.setAttribute('data-pc', '1'); rng.insertNode(mk);
  const snap = body.innerHTML; setCaretAt(mk);   // snapshot (with a caret marker) lets the options re-do the paste
  pasteCtx = { body, snap, html, text, mode: 'source' };
  if (/<img/i.test(html)) {   // pictures may need swapping for the clipboard's own copy: wait for that, then paste
    const c = pasteCtx;
    prepImages(html, files).then((h) => { if (pasteCtx !== c) return; c.html = h; applyPaste('source', true); });
  } else applyPaste('source', true);
}
// checkbox state must live in the markup to persist
canvas.addEventListener('change', (e) => {
  if (e.target.classList.contains('todo')) { e.target.toggleAttribute('checked', e.target.checked); changed(); }
});

// ---------- title & tags ----------
$('#pageTitle').addEventListener('input', () => {
  if (!S.data) return; S.data.title = $('#pageTitle').value;
  const t = S.tree.pages.find((p) => p.id === S.page); if (t) { t.title = S.data.title; renderPages(); }
  changed();
});
function renderTags() {
  const bar = $('#tagBar'); bar.replaceChildren();
  S.data.tags.forEach((t) => bar.append(el('span', { class: 'chip', title: 'Click to remove', text: '🏷 ' + t + ' ✕', onclick: () => { S.data.tags = S.data.tags.filter((x) => x !== t); renderTags(); changed(); } })));
}
$('#tagMenu').onchange = (e) => {
  let v = e.target.value; e.target.value = ''; if (!S.data || !v) return;
  if (v === '__custom') { v = (prompt('Tag name:') || '').trim().slice(0, 30); if (!v) return; }
  if (!S.data.tags.includes(v)) { S.data.tags.push(v); renderTags(); changed(); }
};

// ---------- save ----------
function setState(t) { $('#saveState').textContent = t; }
// Serialising every box on every save is the slow part on big pages (pictures and files are stored inside the page).
// So each box's HTML is kept, and only boxes that were touched are serialised again.
const boxCache = new WeakMap(), boxDirty = new Set();
const markDirty = (recs) => recs.forEach((r) => { const t = r.target.nodeType === 1 ? r.target : r.target.parentElement; const b = t?.closest?.('.box'); if (b && t.closest('.body')) boxDirty.add(b); });
const boxWatch = new MutationObserver(markDirty);
boxWatch.observe(canvas, { subtree: true, childList: true, characterData: true, attributes: true });
function boxHtml(box) {
  let c = boxCache.get(box);
  if (!c || boxDirty.has(box)) { c = { html: box.querySelector('.body').innerHTML }; boxCache.set(box, c); boxDirty.delete(box); }
  return c.html;
}
function changed() {
  if (!S.data || RO()) return;
  const mine = document.activeElement?.closest?.('.box');   // typing only changes the box you are in
  if (mine && canvas.contains(mine)) fitBox(mine); else canvas.querySelectorAll('.box').forEach(fitBox);
  fitCanvas(); updateTableBar(); setState('Unsaved…'); clearTimeout(S.timer);
  S.timer = setTimeout(flush, S.size > 2e6 ? Math.min(6000, 1200 + S.size / 1e6 * 120) : 350);   // big pages are written less often
}
function collect() {
  markDirty(boxWatch.takeRecords());
  const live = [...canvas.querySelectorAll('.box')].filter((b) => !isEmpty(b.querySelector('.body')));
  S.size = 0;
  const boxes = live.map((b) => { const html = boxHtml(b); S.size += html.length; return { id: b.dataset.id, x: b.offsetLeft, y: b.offsetTop, w: b.offsetWidth, html }; });
  S.data.content.boxes = boxes;
  return live.map((b) => b.querySelector('.body').textContent).join('\n');
}
// a snapshot is a cheap object; the JSON text is only made when a history version is really stored
const snapObj = () => {
  collect(); const { boxes, strokes, ...rest } = S.data.content;
  return { t: S.data.title, tags: JSON.stringify(S.data.tags), strokes: JSON.stringify(strokes || []), rest: JSON.stringify(rest), boxes: boxes.map((b) => ({ ...b })) };
};
const snapText = (o) => JSON.stringify([o.t, { ...JSON.parse(o.rest), boxes: o.boxes, strokes: JSON.parse(o.strokes) }, JSON.parse(o.tags)]);
const sameSnap = (a, b) => !!a && !!b && a.t === b.t && a.tags === b.tags && a.strokes === b.strokes && a.rest === b.rest && a.boxes.length === b.boxes.length
  && a.boxes.every((x, i) => { const y = b.boxes[i]; return x.id === y.id && x.x === y.x && x.y === y.y && x.w === y.w && x.html === y.html; });
async function flush() {
  clearTimeout(S.timer);
  if (!S.data || !S.page || $('#saveState').textContent !== 'Unsaved…') return;
  const id = S.page, plain = collect(), snap = snapObj();
  if (sameSnap(snap, S.snap)) return setState('Saved ✓');
  try {
    setState('Saving…');
    keepVersion(id, S.snap).catch(() => {});
    await api('PUT', '/pages/' + id, { title: S.data.title, content: S.data.content, tags: S.data.tags, plain });
    if (S.page === id) S.snap = snap;
    if (S.page === id && $('#saveState').textContent === 'Saving…') setState('Saved ✓');
    const t = S.tree.pages.find((p) => p.id === id); if (t) t.tags = S.data.tags;
  } catch (err) { setState('Save failed — retrying'); S.timer = setTimeout(() => { setState('Unsaved…'); flush(); }, 3000); }
}
// Phones can kill a backgrounded app at any time, so save the moment the app is hidden.
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flush().catch(() => {}); });
window.addEventListener('pagehide', () => flush().catch(() => {}));
window.addEventListener('beforeunload', (e) => { if ($('#saveState').textContent === 'Unsaved…') { flush(); e.preventDefault(); } });

// ---------- search ----------
let st;
const SF = { scope: 'all', tag: '', date: '' };   // search filters
const DATE_OPTS = [['', 'Any time'], ['1', 'Today'], ['7', 'Past 7 days'], ['30', 'Past 30 days'], ['365', 'Past year']];
const hlText = (text, q) => {   // the matched words in a result get a yellow marker
  if (!q) return [text]; const out = [], low = text.toLowerCase(), ql = q.toLowerCase(); let i = 0, k;
  while ((k = low.indexOf(ql, i)) >= 0) { out.push(text.slice(i, k), el('mark', { text: text.slice(k, k + q.length) })); i = k + q.length; }
  out.push(text.slice(i)); return out;
};
const resFilters = el('div', { class: 'resFilters' });
function drawFilters() {
  const nb = S.tree.notebooks.find((n) => n.id === S.nb), sec = S.tree.sections.find((x) => x.id === S.sec);
  const tags = [...new Set(S.tree.pages.flatMap((p) => p.tags || []))].sort((x, y) => x.localeCompare(y));
  const sel = (label, opts, val, on) => { const s = el('select', { 'aria-label': label }, ...opts.map(([v, t]) => el('option', { value: v, text: t }))); s.value = val; s.onchange = () => on(s.value); return s; };
  resFilters.replaceChildren(
    sel('Where to search', [['all', 'All notebooks'], ...(nb ? [['nb', 'This notebook']] : []), ...(sec ? [['sec', 'This group']] : [])], SF.scope, (v) => { SF.scope = v; runSearch(); }),
    sel('Tag', [['', 'Any tag'], ...tags.map((t) => [t, '🏷 ' + t])], SF.tag, (v) => { SF.tag = v; runSearch(); }),
    sel('Modified', DATE_OPTS, SF.date, (v) => { SF.date = v; runSearch(); }));
}
function searchUrl(q) {
  const u = new URLSearchParams(); let text = q, tag = SF.tag;
  if (q.startsWith('#')) { tag = q.slice(1); text = ''; }
  if (text) u.set('q', text); if (tag) u.set('tag', tag);
  if (SF.scope === 'nb' && S.nb) u.set('nb', S.nb); if (SF.scope === 'sec' && S.sec) u.set('sec', S.sec);
  if (SF.date) u.set('since', Date.now() - Number(SF.date) * 864e5);
  return [u.toString(), text];
}
async function runSearch() {
  clearTimeout(st); const q = $('#search').value.trim(), box = $('#results'); drawFilters();
  const [qs, text] = searchUrl(q), idle = !qs.includes('q=') && !qs.includes('tag=') && !qs.includes('since=');
  const show = (...rows) => { box.replaceChildren(resFilters, ...rows); box.classList.remove('hidden'); };
  if (idle) return show(el('div', { class: 'result muted', text: 'Type to search, or choose a tag or date.' }));
  st = setTimeout(async () => {
    try {
      const rows = await api('GET', '/search?' + qs);
      show(...(rows.length ? rows.map((r) => el('div', { class: 'result', onclick: () => goTo(r.id, text) },
        el('strong', {}, ...hlText(r.title || 'Untitled page', text)), el('small', { text: `${r.notebook} › ${r.section}` + (r.tags.length ? '  🏷 ' + r.tags.join(', ') : '') }),
        r.snippet ? el('p', {}, ...hlText(r.snippet, text)) : null))
        : [el('div', { class: 'result', text: 'No matches' })]));
    } catch { /* ignore */ }
  }, 200);
}
$('#search').addEventListener('input', runSearch);
$('#search').addEventListener('focus', runSearch);
document.addEventListener('click', (e) => { if (!e.target.closest('#results') && e.target.id !== 'search') $('#results').classList.add('hidden'); });
async function goTo(pageId, text) {
  $('#results').classList.add('hidden'); $('#search').value = '';
  const p = S.tree.pages.find((x) => x.id === pageId); if (!p) return;
  const sec = S.tree.sections.find((s) => s.id === p.section_id);
  await flush(); S.nb = sec.notebook_id; S.sec = sec.id; renderAll(); await openPage(pageId);
  if (text) findOnPage(text);
}

// ---------- highlight the words you searched for on the page ----------
const canHL = typeof CSS !== 'undefined' && CSS.highlights && typeof Highlight !== 'undefined';
const find = { text: '', ranges: [], at: -1 };
const findBar = el('div', { id: 'findBar', class: 'hidden' },
  el('span', { class: 'fq' }), el('span', { class: 'fn' }),
  el('button', { type: 'button', title: 'Previous match', text: '▲', onclick: () => stepFind(-1) }),
  el('button', { type: 'button', title: 'Next match', text: '▼', onclick: () => stepFind(1) }),
  el('button', { type: 'button', title: 'Clear highlights', text: '✕', onclick: () => clearFind() }));
document.body.append(findBar);
function clearFind() { find.ranges = []; find.at = -1; if (canHL) { CSS.highlights.delete('kn-find'); CSS.highlights.delete('kn-find-cur'); } findBar.classList.add('hidden'); }
function findOnPage(text) {
  clearFind(); if (!canHL || !text) return;
  const q = text.toLowerCase(), ranges = [];
  canvas.querySelectorAll('.box .body').forEach((body) => {
    const w = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    for (let n; (n = w.nextNode());) {
      const low = n.nodeValue.toLowerCase(); let i = 0, k;
      while ((k = low.indexOf(q, i)) >= 0) { const r = new Range(); r.setStart(n, k); r.setEnd(n, k + q.length); ranges.push(r); i = k + q.length; }
    }
  });
  find.text = text; find.ranges = ranges; find.at = -1;
  if (!ranges.length) return;   // the match was in the title or tags
  CSS.highlights.set('kn-find', new Highlight(...ranges));
  findBar.querySelector('.fq').textContent = '“' + (text.length > 24 ? text.slice(0, 24) + '…' : text) + '”';
  findBar.classList.remove('hidden'); stepFind(1);
}
function stepFind(d) {
  if (!find.ranges.length) return;
  find.at = (find.at + d + find.ranges.length) % find.ranges.length;
  const r = find.ranges[find.at]; CSS.highlights.set('kn-find-cur', new Highlight(r));
  r.startContainer.parentElement?.scrollIntoView({ block: 'center', inline: 'nearest' });
  findBar.querySelector('.fn').textContent = `${find.at + 1} of ${find.ranges.length}`;
}
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !findBar.classList.contains('hidden')) clearFind(); });
document.addEventListener('keydown', (e) => { if (e.key === 'F3' && !findBar.classList.contains('hidden')) { e.preventDefault(); stepFind(e.shiftKey ? -1 : 1); } });

// ---------- save / open .keepnote files ----------
// One notebook per file. Locked items stay encrypted inside the file and need their passwords; unlocked notes are readable text.
const safeName = (s) => s.replace(/[^\p{L}\p{N} ._-]/gu, '').trim().slice(0, 60) || 'notebook';
async function saveFile(name, parts, key, asNew, auto) {
  const app = window.AndroidBridge;
  if (app?.beginSave) {
    app.beginSave();
    for (const part of parts) {
      for (let at = 0; at < part.size; at += 0xC0000) {
        const bytes = new Uint8Array(await part.slice(at, at + 0xC0000).arrayBuffer()); let bin = '';
        for (let k = 0; k < bytes.length; k += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(k, k + 0x8000));
        app.appendSave(btoa(bin));
      }
    }
    if (auto) return app.autoSave(key);
    return key ? app.saveNotebook(name, key, !!asNew) : app.endSave(name);
  }
  const url = URL.createObjectURL(new Blob(parts, { type: 'application/octet-stream' }));
  const a = el('a', { href: url, download: name }); document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}
async function exportNotebook(n) {
  const r = await modal({ title: `Save "${n.name}" as a file`, text: 'Locked notebooks, groups and pages stay encrypted in the file and still need their passwords. Anything without a lock is saved as readable text, so keep the file somewhere safe.',
    buttons: [CANCEL, { label: 'Save file', value: 'ok', primary: true }] });
  if (!r || r.value !== 'ok') return;
  try {
    await flush();
    await checkSize(n.id, true);
    const out = await api('GET', '/notebooks/' + n.id + '/export');
    saveFile(out.filename || (safeName(n.name) + '.keepnote'), out.parts);
  } catch (e) { alert(e instanceof RangeError ? 'This notebook is too large to back up. Move some pages to another notebook and try again.' : e.message); }
}
// ---------- theme, page colour, read only and autosave, remembered per notebook ----------
// Kept on this device, and also written into the .keepnote file so another device can pick them up.
const readPrefs = () => { try { return JSON.parse(localStorage.getItem('kn-prefs')) || {}; } catch { return {}; } };
async function settingsChanged() {
  const id = S.nb, e = auto.get(id);
  const allowed = e?.handle ? allowWrite(e) : true;   // ask first, while the click still counts
  await rememberSettings(id);
  if (e && (await allowed)) { e.dirty = true; autoRun(id); }   // the setting is part of the file, so write it even if nothing else changed
}
async function rememberSettings(id, autosave) {
  if (!id) return;
  const { aad } = await api('GET', '/notebooks/' + id + '/aad'), all = readPrefs(), d = document.documentElement.dataset;
  all[aad] = { theme: d.theme || '', page: d.page || 'theme', readonly: RO(), autosave: autosave ?? all[aad]?.autosave !== false, at: Date.now() };
  try { localStorage.setItem('kn-prefs', JSON.stringify(all)); } catch {}
}
function useSettings(j) {   // this device's own memory is newer than what is in the file
  const all = readPrefs(), own = all[j.aad], file = j.settings;
  const p = file && !((own?.at || 0) > (file.at || 0)) ? file : own; if (!p) return;
  all[j.aad] = p; try { localStorage.setItem('kn-prefs', JSON.stringify(all)); } catch {}
  const root = document.documentElement.dataset;
  if (/^[a-z]{0,12}$/.test(p.theme)) { root.theme = p.theme; try { localStorage.setItem('keepnotes-theme', p.theme); } catch {} }
  if (['theme', 'white', 'black'].includes(p.page)) { root.page = p.page; try { localStorage.setItem('keepnotes-page', p.page); } catch {} }
  applyRO(p.readonly === true);
}
async function importText(input) {
  const doc = typeof input === 'string' ? new Blob([input]) : input;
  try {
    await flush();
    const j = await api('POST', '/import', { file: doc });
    await rememberSettings(S.nb);   // keep the settings of the notebook being left
    await loadTree(); renderAll();
    S.nb = null; useSettings(j); S.fileSettings = j.settings;
    selectNotebook(j.id);   // asks for the notebook's password if it has one
    return j.id;
  } catch (e) { alert(e instanceof SyntaxError ? 'That is not a KeepNotes file.' : e.message || 'Could not open the backup. The browser may be out of storage space (private windows have much less).'); }
}
// Open: in Chrome/Edge (and the Android app) the file is opened so that changes are saved back to it automatically.
$('#importBtn').onclick = async () => {
  if (window.AndroidBridge?.pickAutoFile) return window.AndroidBridge.pickAutoFile();
  if (!window.showOpenFilePicker) return $('#importFile').click();
  try {
    const [handle] = await showOpenFilePicker({ types: [{ description: 'KeepNotes notebook', accept: { 'application/octet-stream': ['.keepnote'] } }] });
    await openWithAutosave(handle);
  } catch (e) { if (e.name !== 'AbortError') alert(e.message || 'Could not open that file.'); }
};
async function openWithAutosave(handle) {
  for (const [nid, e] of auto) if (e.handle && (await e.handle.isSameEntry(handle)) && S.tree.notebooks.some((n) => n.id === nid)) {
    selectNotebook(nid); return toast('That file is already open. Changes to it are saved automatically.');
  }
  const f = await handle.getFile();
  if (f.size > MAX_BACKUP) return alert('That file is too large to open (limit 500 MB).');
  const writable = (await handle.queryPermission({ mode: 'readwrite' })) === 'granted';
  const id = await importText(f); if (!id) return;
  fileHandles.set(id, handle);
  const { aad } = await api('GET', '/notebooks/' + id + '/aad');
  if ((readPrefs()[aad] || S.fileSettings)?.autosave === false) { offered.add(id); return toast('Opened. Autosave is off, as you left it.'); }
  const ent = { handle, mtime: f.lastModified, name: handle.name, msg: 'Autosave on', paused: false }; auto.set(id, ent);
  autoIDB('put', id, handle);
  if (!writable) { ent.needsAsk = true; autoSay(ent, 'Opened. The browser will ask to save into "' + handle.name + '" when you first change something.', true); return; }
  autoPill();
  toast('☁ Opened "' + handle.name + '". Changes are saved to it automatically.');
}
$('#importFile').onchange = async (e) => {
  const f = e.target.files[0]; e.target.value = ''; if (!f) return;
  if (f.size > MAX_BACKUP) return alert('That file is too large to open (limit 500 MB).');
  importText(f);
};
// Drag a .keepnote file onto the window to open it (handy on a laptop).
['dragover', 'drop'].forEach((ev) => window.addEventListener(ev, async (e) => {
  e.preventDefault(); if (ev !== 'drop') return;
  const files = [...(e.dataTransfer?.files || [])]; if (!files.length) return;
  if (RO() && !(files.length === 1 && /\.keepnote$/i.test(files[0].name))) return roNote();
  if (files.length === 1 && /\.keepnote$/i.test(files[0].name)) {
    if (files[0].size > MAX_BACKUP) return alert('That file is too large to open (limit 500 MB).');
    try { const h = await e.dataTransfer.items?.[0]?.getAsFileSystemHandle?.(); if (h && h.kind === 'file') return openWithAutosave(h); } catch { }
    return importText(files[0]);
  }
  // any other file is attached where you dropped it
  if (!(await ensurePage())) return alert('Open a page first.');
  const cr = canvas.getBoundingClientRect(), over = e.target.closest?.('#canvasScroll');
  for (const [i, f] of files.entries()) {
    const pos = over ? { x: Math.max(0, Math.round((e.clientX - cr.left) / pzk - 20 + i * 28)), y: Math.max(0, Math.round((e.clientY - cr.top) / pzk - 20 + i * 28)) } : null;
    if (f.type.startsWith('image/')) await insertImage(f, { standalone: true, pos });
    else await insertAttachment(f, f.name, f.type.startsWith('audio/') ? true : f.type.startsWith('video/') ? 'video' : false, pos);
  }
}));
// The Android app calls this when you open a .keepnote file from your phone's file manager.
window.keepnoteImport = (text) => { S.pendingImport = text; if (S.ready && S.tree.notebooks.length) { const t = S.pendingImport; S.pendingImport = null; importText(t); } };
function runPendingImport() { if (S.pendingImport) { const t = S.pendingImport; S.pendingImport = null; importText(t); } }

// ---------- mobile drawers ----------
const drawers = () => { $('#pageList').classList.remove('open'); $('#backdrop').classList.add('hidden'); };
const openDrawer = (id) => { drawers(); $(id).classList.add('open'); $('#backdrop').classList.remove('hidden'); };
$('#pagesBtn').onclick = () => openDrawer('#pageList');
$('#backdrop').onclick = drawers;
$('#pages').addEventListener('click', (e) => { if (!e.target.closest('li.more')) setTimeout(drawers, 0); });

// notebook switcher (drop-down under the notebook name) and compact search
function closeNbMenu() { $('#nbMenu').classList.add('hidden'); }
$('#nbBtn').onclick = (e) => { e.stopPropagation(); $('#nbMenu').classList.toggle('hidden'); };
new MutationObserver(() => { const o = !$('#nbMenu').classList.contains('hidden'); $('#nbBtn').classList.toggle('open', o); $('#nbBtn').setAttribute('aria-expanded', o); }).observe($('#nbMenu'), { attributes: true, attributeFilter: ['class'] });
$('#addNotebook').addEventListener('click', closeNbMenu);
document.addEventListener('click', (e) => { if (!e.target.closest('#nbWrap')) closeNbMenu(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { closeNbMenu(); $('#tablePicker').classList.add('hidden'); } });
$('#searchBtn').onclick = () => { $('#search').classList.toggle('show'); if ($('#search').classList.contains('show')) $('#search').focus(); };

// ---------- icon-only ribbon: the name opens out under a button on hover, keyboard focus or long-press ----------
const lines = (d) => '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="' + d + '"/></svg>';
const ICONS = {
  btnPaste: '📋', btnCut: '✂', btnCopy: '⧉', btnPainter: '<svg viewBox="0 0 16 16" width="17" height="17" aria-hidden="true"><path d="M9 1.5h3v5H9z" fill="currentColor"/><path d="M5 6.5h9v3H5z" fill="currentColor"/><path d="M5.5 9.5h8l-1 5.5-2-2.5-1 2.5-1.5-2-2.5 2z" fill="#f2b632" stroke="#9a6b00" stroke-width=".6"/></svg>', btnTodo: '☑', btnStar: '⭐', btnAsk: '❓',
  toolText: '⌶', toolPen: '✎', toolEraser: '⌫', btnSpace: '↕', btnTable: '▦', btnPrintout: '🖨', btnFile: '📎', btnSheet: '📊',
  btnClip: '⛶', btnImage: '🖼', btnLink: '🔗', btnRecord: '🎤', btnVideo: '🎥', btnAudio: '🎵', btnDate: '📅', btnTime: '🕒', btnDateTime: '🗓',
  insertUnorderedList: lines('M2 4h1M6 4h8M2 8h1M6 8h8M2 12h1M6 12h8'), insertOrderedList: '1.',
  outdent: lines('M2 3h12M8 8h6M2 13h12M5 6L2 8l3 2'), indent: lines('M2 3h12M8 8h6M2 13h12M2 6l3 2-3 2'),
  justifyLeft: lines('M2 3h12M2 6.5h8M2 10h12M2 13.5h8'), justifyCenter: lines('M2 3h12M4 6.5h8M2 10h12M4 13.5h8'), justifyRight: lines('M2 3h12M6 6.5h8M2 10h12M6 13.5h8'),
  removeFormat: '<s>Aa</s>',
};
const tip = el('div', { id: 'tip', class: 'hidden', role: 'tooltip' }); document.body.append(tip);
const hideTip = () => tip.classList.add('hidden');
function showTip(t) {
  tip.textContent = t.dataset.tip; tip.classList.remove('hidden');
  const r = t.getBoundingClientRect();
  tip.style.left = Math.max(6, Math.min(r.left + r.width / 2 - tip.offsetWidth / 2, innerWidth - tip.offsetWidth - 6)) + 'px';
  tip.style.top = r.bottom + 4 + 'px';
}
document.querySelectorAll('#toolbar button, #toolbar select, #toolbar label.color, #toolbar input[type=color], #tableBar button').forEach((c) => {
  const text = c.textContent.trim();
  const name = c.title || text; if (!name) return;
  c.dataset.tip = name; c.removeAttribute('title'); c.setAttribute('aria-label', name);
  const icon = ICONS[c.id] || ICONS[c.dataset.cmd];
  if (icon) c.innerHTML = icon;
});
const TABLE_ICONS = { 'Select row': '▤', 'Select column': '▥', 'Select table': '▩', 'Properties': '⚙', 'No fill': '▢', 'Row above': '⤒', 'Row below': '⤓', 'Column left': '⇤', 'Column right': '⇥', 'Delete row': '⊟', 'Delete column': '⊞', 'Header': '▀', 'Borders': '▣', 'Delete table': '🗑' };
const TABLE_NAMES = ['Properties', 'No fill', 'Row above', 'Row below', 'Column left', 'Column right', 'Delete row', 'Delete column', 'Header', 'Borders', 'Delete table', 'Select row', 'Select column', 'Select table'];
tableBar.querySelectorAll('button').forEach((b, i) => { const n = TABLE_NAMES[i]; b.textContent = TABLE_ICONS[n]; b.setAttribute('aria-label', n); });
$('#lineSpace').options[0].text = '↕≡'; $('#tagMenu').options[0].text = '🏷';
let press = null;
for (const bar of [$('#toolbar')]) {
  bar.addEventListener('pointerover', (e) => { const t = e.target.closest('[data-tip], #tableBar button'); if (t && e.pointerType === 'mouse' && !t.closest('#nbExtras')) { t.dataset.tip ||= t.getAttribute('aria-label'); showTip(t); } });
  bar.addEventListener('pointerout', hideTip);
  bar.addEventListener('focusin', (e) => { if (e.target.matches('[data-tip]:focus-visible') && !e.target.closest('#nbExtras')) showTip(e.target); });
  bar.addEventListener('focusout', hideTip);
  bar.addEventListener('pointerdown', (e) => {
    hideTip(); const t = e.target.closest('button'); if (!t || e.pointerType === 'mouse') return;
    press = setTimeout(() => { t.dataset.tip ||= t.getAttribute('aria-label'); showTip(t); setTimeout(hideTip, 1500); }, 450);
  });
  for (const ev of ['pointerup', 'pointercancel']) bar.addEventListener(ev, () => clearTimeout(press));
  bar.addEventListener('scroll', hideTip);
}

// ---------- tagged lines: To Do, Important and Question carry on like bullets ----------
const MARKS = { todo: null, star: '⭐', ask: '❓' };
const markOf = (line) => {
  let n = line.firstChild;
  while (n && !(n.nodeType === 1 ? n.tagName !== 'BR' : n.textContent.trim())) n = n.nextSibling;
  while (n && n.nodeType === 1 && !n.matches('input.todo') && n.firstChild) n = n.firstChild;   // inside bold, font...
  if (!n) return null;
  if (n.nodeType === 1) return n.matches('input.todo') ? { kind: 'todo', node: n } : null;
  const kind = ['star', 'ask'].find((k) => n.textContent.trimStart().startsWith(MARKS[k]));
  return kind ? { kind, node: n } : null;
};
function currentLine(body) {
  const find = () => { const n = getSelection().anchorNode, e = n.nodeType === 1 ? n : n.parentElement, l = e.closest('div,p,li,h1,h2,h3'); return l && l !== body && body.contains(l) ? l : null; };
  let line = find();
  if (!line) { document.execCommand('formatBlock', false, 'div'); line = find(); }
  return line;
}
function caretAfter(node) { const r = document.createRange(); r.setStartAfter(node); r.collapse(true); getSelection().removeAllRanges(); getSelection().addRange(r); }
function addMark(line, kind) {
  const gap = document.createTextNode('\u00a0');
  line.prepend(...(kind === 'todo' ? [el('input', { type: 'checkbox', class: 'todo' }), gap] : [document.createTextNode(MARKS[kind]), gap]));
  return gap;
}
function removeMark(m) {
  const { node, kind } = m;
  if (kind === 'todo') { const next = node.nextSibling; if (next?.nodeType === 3) next.textContent = next.textContent.replace(/^[\u00a0 ]/, ''); node.remove(); }
  else {
    node.textContent = node.textContent.trimStart().slice(MARKS[kind].length).replace(/^[\u00a0 ]/, '');
    const next = node.nextSibling; if (!node.textContent && next?.nodeType === 3) next.textContent = next.textContent.replace(/^[\u00a0 ]/, '');
  }
}
async function toggleMark(kind) {
  const body = await target(); if (!body) return;
  const line = currentLine(body); if (!line) return;
  const had = markOf(line);
  const here = el('span', {}); getSelection().getRangeAt(0).insertNode(here);
  const atStart = atMark(line, had || { kind: 'todo' });
  if (had) removeMark(had);
  const gap = had?.kind !== kind ? addMark(line, kind) : null;
  if (gap && atStart) caretAfter(gap); else caretAfter(here);
  here.remove();
  if (!line.textContent && !line.querySelector('br,input,img')) line.append(el('br'));
  changed();
}
$('#btnTodo').onclick = () => toggleMark('todo');
$('#btnStar').onclick = () => toggleMark('star');
$('#btnAsk').onclick = () => toggleMark('ask');
// is there nothing but the tag between the start of the line and the caret?
function atMark(line, m) {
  const r = getSelection().getRangeAt(0).cloneRange(); r.setStart(line, 0);
  let text = r.toString().replace(/[\s\u00a0\u200b]/g, '');
  if (m.kind !== 'todo') text = text.replace(MARKS[m.kind], '');
  return !text;
}
let armedLine = null;   // the first Backspace arms, the second removes the tag
canvas.addEventListener('pointerdown', () => (armedLine = null));
canvas.addEventListener('beforeinput', (e) => {
  const body = e.target.closest?.('.body'), back = e.inputType === 'deleteContentBackward';
  const enter = e.inputType === 'insertParagraph';
  if (!back) armedLine = null;
  if (!body || !(back || enter) || !getSelection().isCollapsed || !body.textContent.match(/[⭐❓]/) && !body.querySelector('input.todo')) return;
  const line = currentLine(body), m = line && markOf(line);
  if (!m) return;
  if (back) {
    if (!atMark(line, m)) { armedLine = null; return; }
    e.preventDefault();
    if (armedLine !== line) { armedLine = line; return; }
    armedLine = null; removeMark(m);
    if (!line.textContent && !line.querySelector('br,img')) line.append(el('br'));
    const r = document.createRange(); r.setStart(line, 0); r.collapse(true); getSelection().removeAllRanges(); getSelection().addRange(r);
  } else {
    e.preventDefault();
    const rest = getSelection().getRangeAt(0).cloneRange(); rest.setEnd(line, line.childNodes.length);
    const next = el(line.tagName === 'LI' ? 'li' : 'div', {});
    next.append(rest.extractContents());
    const extra = markOf(next); if (extra) removeMark(extra);   // caret was in front of the tag
    const gap = addMark(next, m.kind);
    if (next.textContent.replace(/[\s\u00a0⭐❓]/g, '') === '') { next.querySelectorAll('br').forEach((b) => b.remove()); next.append(el('br')); }
    line.after(next); caretAfter(gap); next.scrollIntoView({ block: 'nearest' });
  }
  changed();
});

// ---------- version history ----------
// Earlier copies of each page, kept on this device only (they are not written into .keepnote files).
const KEEP_PER_PAGE = 20, KEEP_DAYS = 30, KEEP_BYTES = 200 * 1024 * 1024, EVERY = 10 * 60 * 1000;
let historyDB = null;
const vdb = () => (historyDB ||= new Promise((res, rej) => {
  const r = indexedDB.open('keepnotes-history', 1);
  r.onupgradeneeded = () => r.result.createObjectStore('v', { keyPath: 'n', autoIncrement: true });
  r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
}));
async function vstore(mode, run) {
  const t = (await vdb()).transaction('v', mode), out = run(t.objectStore('v'));
  return new Promise((res, rej) => { t.oncomplete = () => res(out.result); t.onerror = t.onabort = () => rej(t.error); });
}
const allVersions = async () => (await vstore('readonly', (s) => s.getAll())).sort((a, b) => b.n - a.n);   // newest first
async function historyKey(id) { return (await api('GET', '/history-pages')).pages.find((p) => p.id === id)?.aad; }
async function trimHistory() {
  const per = {}, drop = []; let bytes = 0;
  for (const v of await allVersions()) {
    per[v.aad] = (per[v.aad] || 0) + 1; bytes += v.snap.length;
    if (per[v.aad] > KEEP_PER_PAGE || bytes > KEEP_BYTES || Date.now() - v.at > KEEP_DAYS * 864e5) drop.push(v.n);
  }
  if (drop.length) await vstore('readwrite', (s) => { drop.forEach((n) => s.delete(n)); return {}; });
}
async function purgeHistory() {
  const ok = new Set((await api('GET', '/history-pages')).pages.map((p) => p.aad));
  const gone = (await allVersions()).filter((v) => !ok.has(v.aad));
  if (gone.length) await vstore('readwrite', (s) => { gone.forEach((v) => s.delete(v.n)); return {}; });
}
let trimmedAt = 0;
async function keepVersion(id, snap, now) {
  if (!snap || (!now && Date.now() - S.keptAt < EVERY)) return;
  if (!snap.boxes.length && snap.strokes === '[]') return;   // nothing worth going back to
  S.keptAt = Date.now();
  const aad = await historyKey(id); if (!aad) return;
  await vstore('readwrite', (s) => s.add({ aad, at: Date.now(), snap: snapText(snap) }));
  if (Date.now() - trimmedAt > 30 * 60 * 1000) { trimmedAt = Date.now(); await trimHistory(); }   // sorting through every old version is slow, so not after every one
}
const historyDlg = el('div', { id: 'histDlg', class: 'hidden', onclick: (e) => { if (e.target === historyDlg) historyDlg.classList.add('hidden'); } });
document.body.append(historyDlg);
const plainOf = (content) => content.boxes.map((b) => new DOMParser().parseFromString(b.html, 'text/html').body.textContent).join(' ').trim();
async function showHistory() {
  if (!S.data || !S.page) return alert('Open a page first.');
  await flush();
  const page = S.page, aad = await historyKey(page), all = await allVersions(), mine = all.filter((v) => v.aad === aad);
  const close = () => historyDlg.classList.add('hidden');
  const card = el('div', { class: 'card' }, el('h3', { text: '🕘 Version history' }));
  if (!aad) card.append(el('p', { text: 'History is off for password-protected pages, so that no readable copy is left behind.' }));
  else if (!mine.length) card.append(el('p', { text: 'No earlier versions yet. One is kept when you start changing a page, then about every 10 minutes while you edit.' }));
  mine.forEach((v) => {
    const [title, content] = JSON.parse(v.snap);
    card.append(el('div', { class: 'ver' },
      el('div', {}, el('b', { text: new Date(v.at).toLocaleString() }), el('small', { text: (title ? title + ' · ' : '') + ((plainOf(content).length > 90 ? '…' : '') + plainOf(content).slice(-90) || 'Drawing or pictures') })),
      el('button', { type: 'button', text: 'Restore', onclick: async () => {
        if (RO()) return roNote();
        if (S.page !== page || !confirm('Restore this version? The page as it is now is kept in history too.')) return;
        close();
        await keepVersion(page, snapObj(), true);
        const [t, c, tags] = JSON.parse(v.snap);
        S.data = { ...S.data, title: t, content: c, tags };
        $('#pageTitle').value = t; renderCanvas(); renderTags(); S.keptAt = Date.now(); changed(); await flush(); renderPages();
      } })));
  });
  const used = all.reduce((n, v) => n + v.snap.length, 0) / 1048576;
  card.append(el('small', { text: 'Up to ' + KEEP_PER_PAGE + ' versions a page for ' + KEEP_DAYS + ' days, 200 MB in total, on this device only. Using ' + used.toFixed(1) + ' MB.' }),
    el('div', { class: 'foot' },
      el('button', { type: 'button', text: 'Clear all history', onclick: async () => { if (!confirm('Delete every saved version of every page?')) return; await vstore('readwrite', (s) => s.clear()); close(); } }),
      el('button', { type: 'button', text: 'Close', onclick: close })));
  historyDlg.replaceChildren(card); historyDlg.classList.remove('hidden');
}
{
  const b = el('button', { id: 'btnHistory', type: 'button', text: '🕘', onclick: showHistory });
  b.dataset.tip = 'Version history'; b.setAttribute('aria-label', 'Version history'); $('#toolbar').prepend(b);
}

// ---------- labelled groups ----------
for (const [id, cmd, icon, name] of [['btnUndo', 'undo', '↶', 'Undo (Ctrl+Z)'], ['btnRedo', 'redo', '↷', 'Redo (Ctrl+Y)']]) {
  const b = el('button', { id, type: 'button', text: icon, onclick: () => stepHistory(cmd) });
  b.dataset.tip = name; b.setAttribute('aria-label', name); $('#toolbar').prepend(b);
}
function group(name, items) {
  return el('div', { class: 'grp', role: 'group', 'aria-label': name }, el('div', { class: 'items' }, ...items), el('span', { class: 'cap', text: name }));
}
{
  const bar = $('#toolbar'), one = (q) => bar.querySelector(q);
  const find = (x) => one('#' + x) || one('[data-cmd="' + x + '"]') || one(x);
  const face = (id, label, cls) => {   // icon plus a short label
    const b = find(id); if (!b) return null;
    b.classList.add(cls); if (!b.dataset.tip) b.dataset.tip = label; if (!b.getAttribute('aria-label')) b.setAttribute('aria-label', label);
    b.innerHTML = '<span class="ic">' + b.innerHTML + '</span><span class="lb">' + label + '</span>'; b.dataset.face = b.innerHTML;
    return b;
  };
  const rows = (...lists) => el('div', { class: 'rows' }, ...lists.map((l) => el('div', { class: 'row' }, ...l.split(' ').map(find).filter(Boolean))));
  const big = (...pairs) => pairs.map(([id, label]) => face(id, label, 'big')).filter(Boolean);
  const column = (...pairs) => el('div', { class: 'rows' }, ...pairs.map(([id, label]) => face(id, label, 'wide')));
  const groups = [
    group('Undo', [rows('btnUndo btnRedo', 'btnHistory')]),
    group('Clipboard', [...big(['btnPaste', 'Paste']), rows('btnCut btnCopy', 'btnPainter')]),
    group('Basic text', [rows('fontName fontSize insertUnorderedList insertOrderedList outdent indent removeFormat',
      'bold italic underline strikeThrough subscript superscript btnHighlight label.color justifyLeft justifyCenter justifyRight lineSpace')]),
    group('Styles', [rows('blockFmt', 'tagMenu')]),
    group('Tags', [el('div', { class: 'rows' }, face('btnTodo', 'To Do', 'wide'), face('btnStar', 'Important', 'wide'), face('btnAsk', 'Question', 'wide'))]),
    group('Draw', [rows('toolText toolPen toolEraser', 'penColor penSize')]),
    group('Insert', [column(['btnSpace', 'Space'], ['btnLink', 'Link']), ...big(['btnTable', 'Table'])]),
    group('Files', [column(['btnFile', 'Attach'], ['btnPrintout', 'Printout'], ['btnSheet', 'Sheet'])]),
    group('Images', [column(['btnImage', 'Picture'], ['btnClip', 'Clipping'])]),
    group('Recording', [column(['btnRecord', 'Audio'], ['btnVideo', 'Video'], ['btnAudio', 'Audio file'])]),
    group('Time stamp', [column(['btnDate', 'Date'], ['btnTime', 'Time'], ['btnDateTime', 'Both'])]),
  ];
  const spare = [...bar.querySelectorAll('input[type=file]')];   // hidden pickers
  bar.replaceChildren(...groups, ...spare, $('#saveState'));
  const b = [...tableBar.querySelectorAll('button')];   // properties, no fill, 4 inserts, 2 deletes, header, borders, delete table
  tableBar.replaceChildren(group('Select', b.slice(11, 14)), group('Table style', [b[0], b[1], b[8], b[9]]), group('Add rows and columns', b.slice(2, 6)), group('Delete', [b[6], b[7], b[10]]));
}

// ---------- the move bar shows for a moment after a click, then gets out of the way ----------
let gripBox = null, gripTimer = 0;
function hideGrip() { clearTimeout(gripTimer); gripBox?.classList.remove('show-grip'); gripBox = null; }
function holdGrip() { clearTimeout(gripTimer); }                                   // pointer is on the bar, or dragging it
function fadeGrip() { clearTimeout(gripTimer); gripTimer = setTimeout(hideGrip, 2500); }
function showGrip(box) {
  if (gripBox !== box) { hideGrip(); gripBox = box; box.classList.add('show-grip'); }
  fadeGrip();
}
// any press outside a box hides it; a press in a box (or one that creates a box) shows it
document.addEventListener('pointerdown', (e) => {
  const grip = e.target.closest?.('.box .grip'); if (grip) return holdGrip();
  const box = e.target.closest?.('.box'); if (!box) hideGrip();
}, true);
canvas.addEventListener('click', (e) => {
  const box = e.target.closest('.box') || (e.target === canvas || e.target.id === 'ink' ? document.activeElement?.closest?.('#canvas .box') : null);
  if (box && S.tool === 'text' && !e.target.closest('.grip')) showGrip(box);
});
canvas.addEventListener('pointermove', (e) => { if (e.target.closest('.box .grip')) holdGrip(); });   // only a real move counts as hovering
canvas.addEventListener('pointerout', (e) => { const g = e.target.closest('.box .grip'); if (g && !g.contains(e.relatedTarget)) fadeGrip(); });
document.addEventListener('pointerup', (e) => { if (e.target.closest?.('.box .grip') && e.pointerType !== 'mouse') fadeGrip(); }, true);
document.addEventListener('keydown', hideGrip, true);
canvas.addEventListener('input', hideGrip);
$('#canvasScroll').addEventListener('scroll', hideGrip);

// ---------- "Table Options" drop-down ----------
{
  const open = el('button', { id: 'btnTableOpts', type: 'button', class: 'big' });
  open.innerHTML = '<span class="ic">▦▾</span><span class="lb">Table Options</span>';
  open.setAttribute('aria-expanded', 'false'); open.style.visibility = 'hidden';
  $('#btnTable').after(open);
  tableBar.querySelectorAll('button').forEach((b) => b.append(el('span', { class: 'lb', text: b.getAttribute('aria-label') })));
  document.body.append(tableBar); closeTableMenu();
  open.onmousedown = (e) => e.preventDefault();
  open.onclick = () => {
    if (!tableBar.classList.contains('hidden')) return closeTableMenu();
    tableBar.classList.remove('hidden'); open.setAttribute('aria-expanded', 'true');
    const r = open.getBoundingClientRect();
    tableBar.style.left = Math.max(6, Math.min(r.left, innerWidth - tableBar.offsetWidth - 6)) + 'px';
    tableBar.style.top = r.bottom + 4 + 'px';
    tableBar.style.maxHeight = innerHeight - r.bottom - 10 + 'px';
  };
  document.addEventListener('pointerdown', (e) => { if (!tableBar.contains(e.target) && !open.contains(e.target)) closeTableMenu(); }, true);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeTableMenu(); });
  // the two that open something else close the menu first
  tableBar.addEventListener('click', (e) => { if (/Properties|Delete table|^Select/.test(e.target.closest('button')?.getAttribute('aria-label'))) closeTableMenu(); });
  window.addEventListener('resize', closeTableMenu);
}

// ---------- handle at a table's top-left corner: selects the whole table ----------
const pickTable = el('button', { type: 'button', class: 'pick-table hidden', text: '✥' });
pickTable.setAttribute('aria-label', 'Select whole table'); pickTable.title = 'Select whole table';
document.body.append(pickTable);
let handleTable = null, wholeTable = null;
function placeHandle(t) {
  handleTable = t && canvas.contains(t) ? t : null;
  if (!handleTable) return pickTable.classList.add('hidden');
  const r = handleTable.getBoundingClientRect(), view = $('#canvasScroll').getBoundingClientRect();
  if (r.top < view.top || r.top > view.bottom - 10) return pickTable.classList.add('hidden');
  pickTable.style.left = Math.max(2, r.left - 20) + 'px'; pickTable.style.top = r.top + 'px';
  pickTable.classList.remove('hidden');
}
function selectTable(t) {
  const cells = [...t.rows].flatMap((r) => [...r.cells]); if (!cells.length) return;
  t.closest('.body').focus();
  const range = document.createRange(); range.setStart(cells[0], 0); range.setEnd(cells.at(-1), cells.at(-1).childNodes.length);
  getSelection().removeAllRanges(); getSelection().addRange(range);
  lastRange = range.cloneRange(); wholeTable = t; t.classList.add('picked');
}
function dropTable() { wholeTable?.classList.remove('picked'); wholeTable = null; }
pickTable.onmousedown = (e) => e.preventDefault();
pickTable.onclick = () => { if (handleTable) { dropTable(); selectTable(handleTable); } };
canvas.addEventListener('pointerover', (e) => { const t = e.target.closest('.body table'); if (t) placeHandle(t); });
document.addEventListener('selectionchange', () => { if (curCell) placeHandle(curCell.closest('table')); else if (!handleTable?.matches(':hover')) placeHandle(null); });
canvas.addEventListener('pointerdown', dropTable, true);
canvas.addEventListener('keydown', dropTable, true);
$('#canvasScroll').addEventListener('scroll', () => placeHandle(null));
// empty cells have no text to format, so font, size and spacing are also set on the table itself
for (const [id, prop] of [['#fontName', 'fontFamily'], ['#fontSize', 'fontSize'], ['#lineSpace', 'lineHeight']]) {
  const control = $(id);
  control.addEventListener('change', () => {
    const t = wholeTable, v = control.value; if (!t || !canvas.contains(t)) return;
    setTimeout(() => { t.style[prop] = prop === 'fontSize' ? v + 'px' : v; changed(); placeHandle(t); }, 0);
  }, true);
}

// ---------- Save / Save as ----------
const fileHandles = new Map();
// ----- the "Save as" window: file name, and where it will be saved -----
const sdlg = el('div', { id: 'saveDlg', class: 'hidden' });
sdlg.innerHTML = `<form id="saveForm" autocomplete="off"><h3>Save as</h3>
  <label class="r">File name <span class="nm"><input id="sdName" type="text" maxlength="120" aria-label="File name"><b>.keepnote</b></span></label>
  <div class="r"><span class="k">Save in</span><span id="sdWhere" class="where"></span></div>
  <div class="r"><button type="button" id="sdBrowse">Choose location…</button></div>
  <p id="sdHint" class="hint"></p>
  <div class="btns"><span class="grow"></span><button type="button" id="sdCancel">Cancel</button><button type="submit" class="primary">Save</button></div></form>`;
document.body.append(sdlg);
function askSaveAs(suggested, previous) {
  return new Promise((resolve) => {
    const q = (id) => sdlg.querySelector('#' + id), nameI = q('sdName'), where = q('sdWhere'), browse = q('sdBrowse'), hint = q('sdHint');
    const canPick = !!window.showSaveFilePicker, ext = '.keepnote';
    const types = [{ description: 'KeepNotes notebook', accept: { 'application/octet-stream': [ext] } }];
    const clean = (s) => (s.replace(/\.keepnote$/i, '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '').trim() || 'notebook');
    let handle = null;
    nameI.value = suggested.replace(/\.keepnote$/i, ''); nameI.readOnly = false;
    const ua = navigator.userAgent;
    where.textContent = canPick ? 'Not chosen yet. Press Save (or Choose location) to pick the folder.' : 'Your browser’s downloads folder';
    hint.textContent = canPick ? (previous ? 'Last saved as ' + previous + '. ' : '') + 'A window from your computer opens so you can pick the folder.'
      : /Firefox/.test(ua) ? 'Firefox puts the file in your Downloads folder. To be asked where to save each file: Settings › General › Downloads › “Always ask you where to save files”.'
      : /Safari/.test(ua) && !/Chrome|Chromium/.test(ua) ? 'Safari puts the file in your downloads folder. To be asked each time: Settings › General › File download location › “Ask for Each Download”.'
      : 'Your browser decides the folder. To be asked each time, turn on “Ask where to save each file” in its download settings.';
    browse.classList.toggle('hidden', !canPick); browse.textContent = 'Choose location…';
    const done = (v) => { sdlg.classList.add('hidden'); browse.onclick = form.onsubmit = q('sdCancel').onclick = sdlg.onkeydown = sdlg.onmousedown = null; resolve(v); };
    const pick = async () => {   // returns false if the person cancelled the computer's save window
      try { handle = await showSaveFilePicker({ suggestedName: clean(nameI.value) + ext, types }); }
      catch (e) { if (e.name !== 'AbortError') alert(e.message || 'Could not open the save window.'); return false; }
      nameI.value = handle.name.replace(/\.keepnote$/i, ''); nameI.readOnly = true;
      where.textContent = '📁 ' + handle.name + ' (folder chosen in your computer’s save window)'; browse.textContent = 'Choose a different location…';
      return true;
    };
    const form = sdlg.querySelector('form');
    browse.onclick = async () => { handle = null; nameI.readOnly = false; await pick(); };
    form.onsubmit = async (e) => {
      e.preventDefault();
      if (canPick && !handle && !(await pick())) return;   // (still inside the click, so the browser allows its save window)
      done({ name: handle ? handle.name : clean(nameI.value) + ext, handle });
    };
    q('sdCancel').onclick = () => done(null);
    sdlg.onkeydown = (e) => { if (e.key === 'Escape') { e.stopPropagation(); done(null); } };
    sdlg.onmousedown = (e) => { if (e.target === sdlg) done(null); };
    sdlg.classList.remove('hidden'); nameI.focus(); nameI.select();
  });
}

async function saveNotebook(asNew) {
  const n = S.tree.notebooks.find((x) => x.id === S.nb); if (!n) return alert('Open a notebook first.');
  let suggested = (safeName(n.name) || 'notebook') + '.keepnote';
  try {
    let handle = asNew ? null : fileHandles.get(n.id);
    if (asNew && !window.AndroidBridge) {   // "Save as" shows the file name and where it goes (the phone's own save screen does that on Android)
      const r = await askSaveAs(suggested, fileHandles.get(n.id)?.name); if (!r) return;
      handle = r.handle; suggested = r.name;
    }
    // ask for the place first: the browser only allows it straight after the click
    if (!handle && !window.AndroidBridge && window.showSaveFilePicker) {
      handle = await showSaveFilePicker({ suggestedName: suggested, types: [{ description: 'KeepNotes notebook', accept: { 'application/octet-stream': ['.keepnote'] } }] });
    }
    await flush();
    await checkSize(n.id, true);
    const out = await api('GET', '/notebooks/' + n.id + '/export');
    if (handle) {
      const w = await handle.createWritable();
      for (const part of out.parts) await w.write(part);
      await w.close(); fileHandles.set(n.id, handle); setState('Saved to ' + handle.name);
    } else if (window.AndroidBridge?.beginSave) {
      await saveFile(out.filename, out.parts, out.key, asNew);
    } else {
      await saveFile(/\.keepnote$/i.test(suggested) ? suggested : suggested + '.keepnote', out.parts);
    }
  } catch (e) { if (e.name !== 'AbortError') alert(e.message || 'Could not save the file.'); }
}

// ---------- autosave to a file (for example one inside your Google Drive or OneDrive folder) ----------
// The page rewrites the chosen .keepnote file a few seconds after every change; the Drive / OneDrive app on the
// computer or phone then syncs that file. KeepNotes itself never goes online.
const auto = new Map();   // notebook id -> { handle?, mtime, paused, msg, busy, again }
const AUTO_DELAY = 6000;
const autoIDB = (mode, id, val) => new Promise((res) => {
  const r = indexedDB.open('keepnotes-auto', 1);
  r.onupgradeneeded = () => r.result.createObjectStore('h');
  r.onerror = () => res(null);
  r.onsuccess = () => {
    try {
      const db = r.result, st = db.transaction('h', mode === 'get' || mode === 'all' ? 'readonly' : 'readwrite').objectStore('h');
      const q = mode === 'get' ? st.get(id) : mode === 'put' ? st.put(val, id) : mode === 'del' ? st.delete(id) : st.getAllKeys();
      q.onsuccess = () => res(q.result); q.onerror = () => res(null);
    } catch { res(null); }
  };
});
const AUTO_KEY = 'kn-auto-android';
const androidAutoIds = () => { try { return JSON.parse(localStorage.getItem(AUTO_KEY) || '[]'); } catch { return []; } };
const saveAndroidAutoIds = () => { try { localStorage.setItem(AUTO_KEY, JSON.stringify([...auto.keys()])); } catch { } };
const pillBtn = el('button', { id: 'autoPill', type: 'button', class: 'hidden' });
// the same status as a cloud icon on the ribbon: green when saved, moving while it saves
const autoIco = el('button', { id: 'autoIco', type: 'button', class: 'st-off', 'aria-label': 'Autosave status' });
autoIco.innerHTML = '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path class="cl" d="M7 18a4 4 0 0 1-.6-7.96A5.5 5.5 0 0 1 17 9.2 4.4 4.4 0 0 1 17.4 18z"/><path class="ck" d="M9 13.6l2.2 2.2 3.8-4"/><path class="up" d="M12 16.5v-5.5M9.6 13.3 12 10.9l2.4 2.4"/><path class="bad" d="M12 10.5v3.4M12 16.1h.01"/><path class="no" d="M4.5 4.5l15 15"/></svg>';
autoIco.dataset.tip = 'Autosave';
function autoIcon(st, title) { autoIco.className = 'st-' + st; autoIco.title = title; autoIco.setAttribute('aria-label', title); autoIco.dataset.tip = title; }
$('#themeBtn').before(pillBtn);
const syncMenu = el('div', { id: 'syncMenu', class: 'hidden' });
const autoFoot = el('button', { id: 'autoFoot', type: 'button', class: 'hidden' });   // the same status again, at the bottom of the window
document.body.append(autoFoot);
const syncBarEl = el('div', { id: 'syncBar', class: 'hidden' }, el('i'));   // thin line across the top: moving while saving, green flash when done
document.body.append(syncBarEl);
let syncBarTimer = 0;
function syncBar(st) {
  clearTimeout(syncBarTimer);
  if (st === 'saving') { syncBarEl.className = 'saving'; return; }
  if (st === 'saved') { syncBarEl.className = 'saved'; syncBarTimer = setTimeout(() => (syncBarEl.className = 'hidden'), 2500); return; }
  syncBarEl.className = st === 'waiting' ? 'waiting' : st === 'error' ? 'error' : 'hidden';
}
function footText(e, st) {
  const nm = e.name ? ' ' + e.name : ' the file';
  return { saved: 'Autosaved to' + nm + (e.last ? ' at ' + e.last : '') + ' ✓', saving: 'Saving to' + nm + '…', waiting: 'Changes waiting to be saved…',
    paused: 'Autosave paused. Click for details', error: 'Autosave failed. Trying again…', on: 'Autosave on' + (e.name ? ' · ' + e.name : '') }[st];
}
document.body.append(syncMenu);
const SHORT = { on: 'Autosave on', waiting: 'Changes waiting…', saving: 'Saving…', saved: 'Saved', paused: 'Paused', error: 'Failed' };
function syncDetails(e) {
  if (!e) {
    syncMenu.replaceChildren(el('b', { text: '☁ Autosave to a file' }), el('div', { class: 'r' }, el('span', { text: 'Status' }), el('span', { text: 'Off. This notebook is only stored inside KeepNotes on this device and is not being saved to a file.' })),
      el('small', { text: 'Turn autosave on to keep a .keepnote file (for example in your Google Drive or OneDrive folder) up to date after every change.' }),
      el('button', { type: 'button', text: '☁ Turn on autosave to a file…', onclick: () => { syncMenu.classList.add('hidden'); toggleAutosave(); } }));
    return;
  }
  const rows = [['Status', e.msg], ['File', e.name || (window.AndroidBridge ? 'the file you chose on this phone' : 'the file you chose')], ['Last saved to the file', e.last || 'not yet']];
  syncMenu.replaceChildren(el('b', { text: '☁ Autosave to a file' }),
    ...rows.map(([k, v]) => el('div', { class: 'r' }, el('span', { text: k }), el('span', { text: v }))),
    el('small', { text: 'This shows that the file on this device is up to date. Your Google Drive or OneDrive app then uploads it; its own icon shows the upload.' }),
    el('button', { type: 'button', text: e.paused ? '▶ Continue autosaving' : '⟳ Save to the file now', onclick: () => { syncMenu.classList.add('hidden'); e.paused ? autoResume() : autoRun(S.nb, true); } }),
    el('button', { type: 'button', text: '✕ Stop autosave for this notebook', onclick: () => { syncMenu.classList.add('hidden'); toggleAutosave(); } }));
}
let pillSig = '';
function autoPill() {
  const e = auto.get(S.nb);
  const sig = e ? [e.state, e.msg, e.last, e.name, e.paused, S.nb].join('|') : 'off|' + S.nb;
  if (sig === pillSig && syncMenu.classList.contains('hidden')) return;   // nothing changed: do not touch the page again
  pillSig = sig;
  if (!e) {   // always visible; greyed out while this notebook is not being saved to a file
    syncBar('off'); pillBtn.className = 'st-off'; pillBtn.textContent = '☁ Autosave off'; pillBtn.title = 'This notebook is not being saved to a file automatically. Click to turn it on.';
    autoFoot.className = 'st-off'; autoFoot.textContent = '☁ Not saved to a file. Autosave is off'; autoFoot.title = pillBtn.title;
    autoIcon('off', 'Autosave is off. Click to turn it on.');
    if (!syncMenu.classList.contains('hidden')) syncDetails(null);
    return;
  }
  pillBtn.classList.remove('hidden');
  const st = e.state || (e.paused ? 'paused' : 'on');
  pillBtn.textContent = '☁ ' + (st === 'saved' && e.last ? 'Saved ' + e.last : SHORT[st]);
  pillBtn.className = 'st-' + st;
  pillBtn.title = e.msg + ' (click for details)';
  syncBar(st);
  autoFoot.classList.remove('hidden'); autoFoot.className = 'st-' + st; autoFoot.textContent = '☁ ' + footText(e, st); autoFoot.title = e.msg;
  autoIcon(st, st === 'saved' && e.last ? 'Saved ' + e.last : (SHORT[st] || 'Autosave') + (e.msg ? ' · ' + e.msg : ''));
  if (!syncMenu.classList.contains('hidden')) syncDetails(e);
}
function autoSay(e, msg, paused, state) { e.msg = msg; e.paused = !!paused; e.state = state || (paused ? 'paused' : 'on'); autoPill(); }
// A notebook that is not being saved to a file yet: on its first edit autosave is switched on by itself when its file is known
// (it was saved before), otherwise a bar asks once, because a browser or phone only lets you write to a file you have picked.
const offered = new Set();
const offerBar = el('div', { id: 'autoOffer', class: 'hidden' }, el('span', { text: '☁ This notebook is not saved to a file yet. Turn on autosave to keep every change in a file (for example in Google Drive or OneDrive).' }),
  el('button', { type: 'button', class: 'go', text: 'Turn on autosave…', onclick: () => { offerBar.classList.add('hidden'); toggleAutosave(); } }),
  el('button', { type: 'button', text: 'Not now', onclick: () => offerBar.classList.add('hidden') }),
  el('button', { type: 'button', text: "Don't ask again", onclick: () => { offerBar.classList.add('hidden'); try { const o = JSON.parse(localStorage.getItem('kn-no-offer') || '[]'); o.push(S.nb); localStorage.setItem('kn-no-offer', JSON.stringify(o)); } catch { } } }));
document.body.append(offerBar);
async function autoOffer() {
  const id = S.nb, app = window.AndroidBridge;
  if (!id || offered.has(id) || RO() || (!app && !window.showSaveFilePicker)) return;
  try { if (JSON.parse(localStorage.getItem('kn-no-offer') || '[]').includes(id)) return; } catch { }
  const n = S.tree?.notebooks.find((x) => x.id === id); if (!n) return;
  offered.add(id);
  try {
    if (app) {
      const out = await api('GET', '/notebooks/' + id + '/export');
      if (app.hasTarget(out.key)) { auto.set(id, { mtime: 0, msg: 'Autosave on', paused: false }); saveAndroidAutoIds(); autoPill(); return autoRun(id, true); }
    } else {
      const handle = fileHandles.get(id);
      if (handle && (await handle.queryPermission({ mode: 'readwrite' })) === 'granted') {
        auto.set(id, { handle, mtime: 0, name: handle.name, msg: 'Autosave on', paused: false }); autoIDB('put', id, handle); autoPill(); return autoRun(id, true);
      }
    }
    offerBar.classList.remove('hidden');
  } catch { offered.delete(id); }
}
function autoSchedule() {
  const e = auto.get(S.nb); if (!e) return typedIn.has(S.nb) ? autoOffer() : undefined;
  clearTimeout(e.timer); e.dirty = true;
  if (!e.paused) { autoSay(e, 'Changes waiting to be saved to the file…', false, 'waiting'); e.timer = setTimeout(() => autoRun(S.nb), Math.min(60000, AUTO_DELAY + (e.mb || 0) * 60)); }   // a big notebook is written out less often
}
autoHook = autoSchedule;
async function autoRun(id, force) {
  const e = auto.get(id); if (!e) return;
  if (!force && !e.dirty) return;   // nothing has changed since the last write (for example only reading in read-only mode)
  if (e.busy) { e.again = true; return; }
  e.busy = true;
  const wasDirty = e.dirty; e.dirty = false;
  try {
    const n = S.tree.notebooks.find((x) => x.id === id); if (!n) return;
    if (e.handle) {
      e.name = e.handle.name;
      if ((await e.handle.queryPermission({ mode: 'readwrite' })) !== 'granted') return autoSay(e, 'Autosave paused: the browser needs your permission to write to the file again.', true);
      if (!force && e.mtime && (await e.handle.getFile()).lastModified !== e.mtime) return autoSay(e, 'Autosave paused: the file was changed somewhere else. Nothing was overwritten.', true);
    }
    autoSay(e, 'Saving to the file…', false, 'saving'); const t0 = Date.now();
    autoFlushing = true; try { await flush(); } finally { autoFlushing = false; }
    const out = await api('GET', '/notebooks/' + id + '/export');
    e.mb = out.parts.reduce((n, p) => n + (p.size ?? p.length ?? 0), 0) / 1e6;
    if (e.handle) {
      const w = await e.handle.createWritable();
      for (const part of out.parts) await w.write(part);
      await w.close(); e.mtime = (await e.handle.getFile()).lastModified;
    } else {
      const app = window.AndroidBridge;
      if (!app?.hasTarget(out.key)) return autoSay(e, 'Autosave: choose a file with Save first', true);
      e.name = app.targetName(out.key) || e.name;
      if (!(await saveFile(out.filename, out.parts, out.key, false, true))) throw new Error('write failed');
    }
    e.last = autoClock(); e.written = true;
    const shown = Date.now() - t0; if (shown < 1200) await new Promise((r) => setTimeout(r, 1200 - shown));   // saves take milliseconds: keep the animation up long enough to be seen
    autoSay(e, 'Saved to the file at ' + e.last + '. Everything is up to date.', false, 'saved');
  } catch (err) {
    autoSay(e, 'Could not write to the file. Trying again shortly.', false, 'error'); e.timer = setTimeout(() => autoRun(id), 15000);
  } finally {
    if (wasDirty && !e.written) e.dirty = true;
    e.written = false; e.busy = false; if (e.again) { e.again = false; autoSchedule(); }
  }
}
async function autoResume() {
  const e = auto.get(S.nb); if (!e || !e.paused) return;
  if (e.handle) {
    if (!(await grantWrite(e.handle, e.name))) return;
    const f = await e.handle.getFile();
    if (e.mtime && f.lastModified !== e.mtime) {
      const r = await modal({ title: 'The file was changed somewhere else', text: '"' + e.handle.name + '" was changed after KeepNotes last saved it, perhaps on another device.\n\nIf you replace it, those changes are lost. Nothing has been overwritten so far.',
        buttons: [{ label: 'Leave the file alone', value: 'cancel', primary: true }, { label: 'Replace it with this notebook', value: 'replace' }] });
      if (!r || r.value !== 'replace') return;
      e.paused = false; return autoRun(S.nb, true);
    }
  }
  e.paused = false;
  if (RO() && !e.dirty) return autoSay(e, 'Read only: nothing to save.', false, 'on');
  autoRun(S.nb);
}
const openSync = (anchor) => () => {
  const e = auto.get(S.nb) || null;
  if (!syncMenu.classList.contains('hidden')) return syncMenu.classList.add('hidden');
  syncDetails(e); syncMenu.classList.remove('hidden');
  const r = anchor.getBoundingClientRect(), h = syncMenu.offsetHeight;
  syncMenu.style.top = (r.top > innerHeight / 2 ? Math.max(6, r.top - h - 6) : r.bottom + 6) + 'px'; syncMenu.style.left = Math.max(6, Math.min(r.left, innerWidth - 300)) + 'px';
};
pillBtn.onclick = openSync(pillBtn); autoFoot.onclick = openSync(autoFoot); autoIco.onclick = openSync(autoIco);
document.addEventListener('pointerdown', (ev) => { if (!syncMenu.contains(ev.target) && !pillBtn.contains(ev.target) && !autoFoot.contains(ev.target) && !autoIco.contains(ev.target)) syncMenu.classList.add('hidden'); });
async function toggleAutosave() {
  const n = S.tree.notebooks.find((x) => x.id === S.nb); if (!n) return alert('Open a notebook first.');
  const e = auto.get(n.id);
  if (e) { rememberSettings(n.id, false); clearTimeout(e.timer); offered.add(n.id); auto.delete(n.id); autoIDB('del', n.id); saveAndroidAutoIds(); return autoPill(); }
  const app = window.AndroidBridge;
  const ask = (title, text, buttons) => modal({ title, text, buttons: [CANCEL, ...buttons] });
  if (app) {
    await flush(); const out = await api('GET', '/notebooks/' + n.id + '/export');
    if (app.hasTarget(out.key)) { auto.set(n.id, { mtime: 0, msg: 'Autosave on', paused: false }); saveAndroidAutoIds(); return autoRun(n.id, true); }
    const r = await ask('Autosave to a file', 'Do you already have a KeepNotes file (for example in Google Drive or OneDrive) that should be kept up to date?\n\nOpen an existing file: loads its notes and keeps that file up to date. Nothing in it is erased.\n\nCreate a new file: saves this notebook to a new file. An existing file is never overwritten this way.', [{ label: 'Create a new file', value: 'replace' }, { label: 'Open an existing file', value: 'open', primary: true }]);
    if (!r || (r.value !== 'open' && r.value !== 'replace')) return;
    if (r.value === 'open') return app.pickAutoFile();   // the phone's file screen; keepnoteAutoPicked (below) continues from there
    const ent = { mtime: 0, msg: 'Autosave: choose a file to save to…', paused: true }; auto.set(n.id, ent); saveAndroidAutoIds(); autoPill();
    return saveFile(out.filename, out.parts, out.key, true);
  }
  if (!window.showSaveFilePicker) return alert('Autosave to a file works in Chrome or Edge on a computer, and in the Android app. This browser cannot write to a file on its own.');
  try {
    const had = fileHandles.get(n.id);
    const handle = had || await showSaveFilePicker({ suggestedName: safeName(n.name) + '.keepnote', types: [{ description: 'KeepNotes notebook', accept: { 'application/octet-stream': ['.keepnote'] } }] });
    let id = n.id, mtime = 0, write = true;
    if (!had) {   // nothing has been written yet, so a file that already has notes in it can still be opened instead of replaced
      const f = await handle.getFile();
      if (f.size > 0) {
        const r = await ask('This file already has notes in it', '"' + handle.name + '" already contains a notebook. Nothing has been changed yet.\n\nOpen it: loads those notes into KeepNotes as another notebook and keeps the file up to date. The file is not erased.\n\nReplace it: puts "' + n.name + '" into this file and erases what is in it now. Choose this if this file is where "' + n.name + '" came from.', [{ label: 'Replace the file…', value: 'replace' }, { label: 'Open it (safe)', value: 'open', primary: true }]);
        if (!r || (r.value !== 'open' && r.value !== 'replace')) return;
        if (r.value === 'replace') {
          const sure = await modal({ title: 'Replace the file?', text: 'Everything now in "' + handle.name + '" will be erased and replaced with "' + n.name + '". KeepNotes cannot get it back (your Drive or OneDrive version history may still have it).',
            buttons: [{ label: 'No, go back', value: 'cancel', primary: true }, { label: 'Yes, erase and replace', value: 'yes' }] });
          if (!sure || sure.value !== 'yes') return;
        }
        if (r.value === 'open') { id = await importText(f); if (!id) return; mtime = f.lastModified; write = false; }
      }
    }
    if (!(await grantWrite(handle, handle.name))) return;
    fileHandles.set(id, handle);
    const ent = { handle, mtime, name: handle.name, msg: 'Autosave on', paused: false }; auto.set(id, ent);
    autoIDB('put', id, handle); autoPill();
    if (write) autoRun(id, true);
  } catch (err) { if (err.name !== 'AbortError') alert(err.message || 'Could not set up autosave.'); }
}
// Android: continues after "Open an existing file" – the app reads the chosen file and hands it over in pieces.
window.keepnoteAutoPicked = async (ok) => {
  const app = window.AndroidBridge; if (!ok || !app) return;
  try {
    const parts = []; for (;;) { const b64 = app.autoFileRead(0xC0000); if (!b64) break; parts.push(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))); }
    app.autoFileClose();
    if (app.autoUriUsed()) return toast('That file is already open. Changes to it are saved automatically.');
    const id = await importText(new Blob(parts));
    if (!id) return;
    const out = await api('GET', '/notebooks/' + id + '/export');
    if (!app.adoptTarget(out.key)) return alert('Could not use that file.');
    auto.set(id, { mtime: 0, msg: 'Autosave on', paused: false }); saveAndroidAutoIds(); autoPill();
    toast('☁ Opened. Changes are saved to the file automatically.');
  } catch (err) { app.autoFileClose(); alert(err.message || 'Could not open that file.'); }
};
(async () => {   // after a restart: Android picks up where it left off; in the browser, click the ☁ note to allow the file again
  await new Promise((r) => { const t = setInterval(() => { if (S.tree) { clearInterval(t); r(); } }, 300); });
  if (window.AndroidBridge) androidAutoIds().forEach((id) => { if (S.tree.notebooks.some((n) => n.id === id)) auto.set(id, { mtime: 0, msg: 'Autosave on', paused: false }); });
  else for (const id of (await autoIDB('all')) || []) {
    const handle = await autoIDB('get', id); if (!handle || !S.tree.notebooks.some((n) => n.id === id)) continue;
    let ok = false; try { ok = (await handle.queryPermission({ mode: 'readwrite' })) === 'granted'; } catch { }
    let m = 0; try { m = (await handle.getFile()).lastModified; } catch { }
    fileHandles.set(id, handle); auto.set(id, { handle, mtime: m, msg: ok ? 'Autosave on' : 'Autosave paused. Click here to continue', paused: !ok });
  }
  autoPill();
})();
setInterval(autoPill, 1500);
// the read-only switch (📖 in the header) and a reminder while it is on
const roBtn = el('button', { id: 'roBtn', type: 'button', role: 'switch', 'aria-label': 'Read only' }, el('span', { class: 'lbl', text: '📖 Read only' }), el('span', { class: 'sw' }, el('i')));
const lockAll = el('button', { id: 'lockAll', type: 'button', class: 'hidden', title: 'Lock every unlocked notebook, group and page now', text: '🔒 Lock now' });
function updateLockAll() { lockAll.classList.toggle('hidden', !Object.keys(S.unlocks).length); }
lockAll.onclick = () => lockEverything('🔒 Everything is locked.');
setInterval(updateLockAll, 1000);
const roBanner = el('div', { id: 'roBanner', class: 'hidden' }, el('span', { text: '📖 Read only. Nothing can be changed.' }), el('button', { type: 'button', text: 'Turn off to edit', onclick: () => { applyRO(false); settingsChanged(); } }));
document.body.append(roBanner);
let roBannerT = 0;
function showRoBanner() {   // shown briefly, then it gets out of the way
  if (!RO()) return; roBanner.classList.remove('hidden'); clearTimeout(roBannerT);
  roBannerT = setTimeout(() => roBanner.classList.add('hidden'), 4000);
}
roBanner.addEventListener('pointerdown', () => clearTimeout(roBannerT));   // touching it keeps it until you choose
function applyRO(on) {
  if (on) flush().catch(() => {});
  document.body.classList.toggle('readonly', on);
  try { localStorage.setItem('kn-readonly', on ? '1' : '0'); } catch { }
  canvas.querySelectorAll('.body').forEach((b) => b.setAttribute('contenteditable', on ? 'false' : 'true'));
  $('#pageTitle').readOnly = on;
  if (on) { try { setTool('text'); hideSizer(); clearRange(); } catch { } document.activeElement?.blur?.(); getSelection()?.removeAllRanges(); }
  roBtn.classList.toggle('on', on); on ? showRoBanner() : (clearTimeout(roBannerT), roBanner.classList.add('hidden'));
  roBtn.title = on ? 'Read only is ON. Click to allow editing' : 'Turn on read only (prevents accidental edits)'; roBtn.setAttribute('aria-checked', on);
}
roBtn.onclick = () => { applyRO(!RO()); settingsChanged(); };
try { applyRO(localStorage.getItem('kn-readonly') === '1'); } catch { applyRO(false); }

// ---------- zoom ----------
// Pinch with two fingers zooms the page (the phone's own zoom, so taps and drags stay where the finger is).
// The Android app also gets − / + buttons that drive the same zoom.
{
  const app = window.AndroidBridge;
  if (app && app.zoomIn) {
    const pct = el('button', { type: 'button', id: 'zoomPct', title: 'Back to 100%', text: '100%' });
    // Below 100% only the page (the canvas) is drawn smaller; the header, ribbon, tabs and these buttons keep their size.
    let shown = 1;   // the phone's own pinch zoom (100% and up)
    const label = () => { pct.textContent = Math.round(pzk * shown * 100) + '%'; };
    const setOut = (v) => { setPageZoom(Math.min(1, Math.max(0.5, Math.round(v * 10) / 10))); shown = pzk < 1 ? 1 : shown; label(); };
    const ctl = el('div', { id: 'zoomCtl' },
      el('button', { type: 'button', title: 'Zoom out', 'aria-label': 'Zoom out', text: '−', onclick: () => { if (shown > 1.03) app.zoomOut(); else setOut(pzk - 0.1); } }), pct,
      el('button', { type: 'button', title: 'Zoom in', 'aria-label': 'Zoom in', text: '+', onclick: () => { if (pzk < 1) setOut(pzk + 0.1); else app.zoomIn(); } }));
    pct.onclick = () => { setOut(1); app.zoomReset(); };
    document.body.append(ctl);
    window.keepnoteZoom = (scale, base) => { shown = scale / (base || 1); label(); };
  }
}

{
  const open = el('button', { id: 'saveBtn', type: 'button', text: '💾' });
  open.className = $('#themeBtn').className; open.title = 'Save'; open.setAttribute('aria-label', 'Save');
  const menu = el('div', { id: 'saveMenu', class: 'hidden' },
    el('button', { type: 'button', text: '💾 Save (Ctrl+S)', onclick: () => { menu.classList.add('hidden'); saveNotebook(false); } }),
    el('button', { type: 'button', text: '📄 Save as… (Ctrl+Shift+S)', onclick: () => { menu.classList.add('hidden'); saveNotebook(true); } }),
    el('button', { type: 'button', id: 'autoBtn', onclick: () => { menu.classList.add('hidden'); toggleAutosave(); } }),
    el('small', { text: 'Saves this notebook as a file. Notes without a password are readable in it. Pick a file in your Google Drive or OneDrive folder for autosave to keep it in sync.' }));
  $('#themeBtn').before(open); document.body.append(menu);
  open.onclick = () => { $('#autoBtn').textContent = auto.has(S.nb) ? '☁ Autosave to file: ON (click to stop)' : '☁ Autosave to a file…'; menu.classList.toggle('hidden'); const r = open.getBoundingClientRect(); menu.style.top = r.bottom + 6 + 'px'; menu.style.left = Math.max(6, Math.min(r.left, innerWidth - 270)) + 'px'; };
  document.addEventListener('pointerdown', (e) => { if (!menu.contains(e.target) && !open.contains(e.target)) menu.classList.add('hidden'); });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') menu.classList.add('hidden');
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); saveNotebook(e.shiftKey); }
  });
}

canvas.addEventListener('input', (e) => { if (!e.inputType?.startsWith('history')) record('text'); });
// Ctrl+Z / Ctrl+Y go through the same history, so they also undo the pen
document.addEventListener('keydown', (e) => {
  const k = e.key.toLowerCase();
  if (!(e.ctrlKey || e.metaKey) || e.altKey || !['z', 'y'].includes(k) || e.target.closest?.('input,textarea')) return;
  e.preventDefault(); stepHistory(k === 'y' || e.shiftKey ? 'redo' : 'undo');
});

// ---------- notebook name in the ribbon's corner, group tabs above the page ----------
{
  const bar = $('#toolbar');
  const ribbon = el('div', { id: 'ribbon' }, ...bar.childNodes);
  const corner = el('div', { id: 'nbCorner' }, $('#nbWrap'));
  const icon = (q, label) => {   // icon only; the name shows on hover or long-press
    const b = $(q); b.classList.remove('mobile-only'); b.removeAttribute('title');
    b.dataset.tip = label; b.setAttribute('aria-label', label);
    return b;
  };
  const phone = icon('#pagesBtn', 'Pages'); phone.classList.add('phone-only');
  corner.append(el('div', { class: 'tools' }, icon('#saveBtn', 'Save'), icon('#themeBtn', 'Theme'), icon('#importBtn', 'Open'), phone), roBtn, lockAll, $('#autoPill'));
  bar.append(corner, autoIco, ribbon);
  // ----- phones: one slim row. Notebook name + one drop-down button per ribbon group; the rest lives in the notebook menu -----
  {
    const mq = matchMedia('(max-width:700px)');
    const extras = el('div', { id: 'nbExtras' }); $('#nbMenu').prepend(extras);
    const binBtn = el('button', { id: 'binBtn', type: 'button', text: '🗑 Recycle Bin', onclick: () => { closeNbMenu(); openBin(); } });
    const tools = corner.querySelector('.tools'), pill = $('#autoPill');
    const grps = [...ribbon.querySelectorAll('.grp')];
    const icons = { Undo: '↶', Clipboard: '📋', 'Basic text': '🅰', Styles: '¶', Tags: '🏷', Draw: '✎', Insert: '＋', Files: '📎', Images: '🖼', Recording: '🎤', 'Time stamp': '🕒' };
    const stay = new Set(['Basic text', 'Draw', 'Undo']);   // these are used several times in a row, so they stay open
    const closeGroups = () => grps.forEach((g) => { g.classList.remove('open'); const i = g.querySelector('.items'); i.style.left = i.style.top = ''; g.querySelector('.cap').setAttribute('aria-expanded', 'false'); });
    const place = (g) => {
      const it = g.querySelector('.items'), r = g.querySelector('.cap').getBoundingClientRect();
      it.style.left = '8px'; it.style.top = r.bottom + 4 + 'px';
      it.style.left = Math.max(8, Math.min(r.left, innerWidth - it.offsetWidth - 8)) + 'px';
      it.style.maxHeight = Math.max(120, innerHeight - r.bottom - 16) + 'px';
    };
    grps.forEach((g) => {
      const name = g.getAttribute('aria-label'), cap = g.querySelector('.cap');
      cap.dataset.ic = icons[name] || ''; cap.setAttribute('role', 'button'); cap.tabIndex = 0; cap.setAttribute('aria-expanded', 'false');
      const toggle = () => {
        if (!mq.matches) return;
        const was = g.classList.contains('open'); closeGroups(); if (was) return;
        g.classList.add('open'); cap.setAttribute('aria-expanded', 'true'); place(g);
      };
      cap.addEventListener('mousedown', (e) => e.preventDefault());   // keep the text cursor where it is
      cap.addEventListener('click', toggle);
      cap.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } });
      g.querySelector('.items').addEventListener('click', (e) => {
        if (!mq.matches || stay.has(name)) return;
        const b = e.target.closest('button'); if (b && b.id !== 'btnTableOpts') setTimeout(closeGroups, 0);
      });
    });
    document.addEventListener('pointerdown', (e) => { if (!e.target.closest?.('#ribbon .grp.open')) closeGroups(); }, true);
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeGroups(); });
    bar.addEventListener('scroll', closeGroups); window.addEventListener('resize', closeGroups);
    // Save, theme and open close the notebook menu once they have opened their own
    tools.querySelectorAll('button').forEach((b) => b.addEventListener('click', () => { if (mq.matches) setTimeout(closeNbMenu, 0); }));
    // wider screens: every control in one line as an icon; whatever does not fit goes into a "⋯" drop-down
    const more = el('button', { id: 'moreBtn', type: 'button', class: 'hidden', text: '⋯', 'aria-label': 'More tools', 'aria-expanded': 'false' }); more.dataset.tip = 'More tools';
    const moreBox = el('div', { id: 'moreBox', class: 'hidden' }); bar.append(moreBox); ribbon.append(more);
    const closeMore = () => { moreBox.classList.add('hidden'); more.setAttribute('aria-expanded', 'false'); };
    const fit = () => {
      closeMore(); grps.forEach((g) => ribbon.insertBefore(g, more)); more.classList.add('hidden');
      if (mq.matches) return;
      more.classList.remove('hidden'); let moved = 0;
      while (moved < grps.length && ribbon.scrollWidth > ribbon.clientWidth + 1) { moreBox.prepend(grps[grps.length - 1 - moved]); moved++; }
      if (!moved) more.classList.add('hidden');
    };
    more.addEventListener('mousedown', (e) => e.preventDefault());
    more.onclick = () => {
      if (!moreBox.classList.contains('hidden')) return closeMore();
      moreBox.classList.remove('hidden'); more.setAttribute('aria-expanded', 'true');
      const r = more.getBoundingClientRect();
      moreBox.style.top = r.bottom + 4 + 'px'; moreBox.style.right = Math.max(8, innerWidth - r.right) + 'px';
      moreBox.style.maxHeight = Math.max(120, innerHeight - r.bottom - 16) + 'px';
    };
    moreBox.addEventListener('click', (e) => {
      const g = e.target.closest('.grp'), b = e.target.closest('button');
      if (b && g && !stay.has(g.getAttribute('aria-label')) && b.id !== 'btnTableOpts') setTimeout(closeMore, 0);
    });
    document.addEventListener('pointerdown', (e) => { if (!e.target.closest?.('#moreBox, #moreBtn')) closeMore(); }, true);
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeMore(); });
    let fitT = 0; const refit = () => { clearTimeout(fitT); fitT = setTimeout(fit, 60); };
    window.addEventListener('resize', refit); new ResizeObserver(refit).observe(bar);
    const layout = () => {
      document.body.classList.add('xmenu');
      document.body.classList.toggle('compact', mq.matches); document.body.classList.toggle('line', !mq.matches);
      extras.append(tools, roBtn, lockAll, pill, binBtn);
      closeGroups(); fit();
    };
    mq.addEventListener('change', layout); layout();
  }
  $('#pageList').prepend($('#search'));
  $('#searchBtn').remove();
  const column = el('div', { id: 'pageCol' });
  $('#pageArea').before(column); column.append($('#tabsWrap'), $('#pageArea'));
  $('#sectionBar').remove();
  const place = () => {   // results open under the search box, kept inside the window
    const r = $('#search').getBoundingClientRect(), box = $('#results'), w = Math.min(460, innerWidth - 16);
    Object.assign(box.style, { width: w + 'px', left: Math.max(8, Math.min(r.right - w, innerWidth - w - 8)) + 'px', top: r.bottom + 6 + 'px', right: 'auto' });
  };
  for (const ev of ['focus', 'input']) $('#search').addEventListener(ev, place);
}

// ---------- click a picture to get a corner handle that resizes it ----------
const sizer = el('div', { id: 'imgSizer', class: 'hidden' }, el('div', { class: 'knob', title: 'Drag to resize' }),
  el('div', { class: 'mover', title: 'Drag to move anywhere', text: '✥' }),
  el('div', { class: 'bar' }, el('button', { type: 'button', class: 'objSave', title: 'Save a copy to your device', text: '⬇ Save' }), el('button', { type: 'button', class: 'objDel', title: 'Remove', text: '🗑' })));
document.body.append(sizer);
let sized = null;
function placeSizer() {
  if (!sized || !canvas.contains(sized)) return hideSizer();
  const r = sized.getBoundingClientRect();
  Object.assign(sizer.style, { left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px' });
  sizer.classList.toggle('att', sized.tagName !== 'IMG'); sizer.classList.toggle('below', r.top < 48);
  sizer.classList.remove('hidden');
}
function hideSizer() { sized = null; sizer.classList.add('hidden'); }
sizer.firstChild.addEventListener('pointerdown', (e) => {
  if (!sized) return;
  e.preventDefault(); e.stopPropagation();
  const img = sized, box = img.closest('.box'), knob = e.currentTarget, x = e.clientX, start = img.getBoundingClientRect().width / pzk;
  const from = [img.style.width, box.style.width], boxStart = box.offsetWidth, spare = boxStart - img.closest('.body').clientWidth + 12;
  knob.setPointerCapture(e.pointerId);
  const move = (ev) => {
    const w = Math.max(30, Math.min(4000, Math.round(start + (ev.clientX - x) / pzk)));
    img.removeAttribute('width'); img.removeAttribute('height'); img.style.height = '';
    box.style.width = Math.max(boxStart, w + spare) + 'px';   // the box grows with the picture
    img.style.width = w + 'px'; placeSizer();
  };
  const up = () => {
    knob.removeEventListener('pointermove', move); knob.removeEventListener('pointerup', up); knob.removeEventListener('pointercancel', up);
    if (img.style.width !== from[0]) { record({ img, from, to: [img.style.width, box.style.width] }); changed(); fitCanvas(); }
  };
  knob.addEventListener('pointermove', move); knob.addEventListener('pointerup', up); knob.addEventListener('pointercancel', up);
});
document.addEventListener('pointerdown', (e) => { if (!sizer.contains(e.target) && !(sized && sized.contains(e.target)) && !e.target.closest?.('#btnUndo,#btnRedo')) hideSizer(); }, true);
document.addEventListener('keydown', hideSizer, true);
$('#canvasScroll').addEventListener('scroll', hideSizer);
$('#canvasScroll').addEventListener('scroll', drawRange); window.addEventListener('resize', drawRange);
window.addEventListener('resize', hideSizer);
// pasting a picture when no note is selected makes a box for it
document.addEventListener('paste', async (e) => {
  if (e.target.closest?.('input,textarea,[contenteditable="true"]')) return;
  if (attachPasted(e)) return;
  const file = [...(e.clipboardData?.files || [])].find((f) => f.type.startsWith('image/'));
  if (!file) return;
  e.preventDefault();
  if (await ensurePage()) { await startTyping(); insertImage(file); }
});

// ---------- pictures and attached files: click to select, drag to put them where you want ----------
// Select one (click it). Then drag it: onto empty page space it becomes its own movable object; onto text it goes into that text.
// The ✥ handle (touch screens) moves it the same way; the corner knob resizes pictures; the bar saves or removes it.

// Where a new picture or file goes: at the text cursor if there is one; otherwise where you last clicked on the page; otherwise in view.
function placeObject(item, wide, pos) {
  const b = pos ? null : (focusedBody() || restoreSelection());
  if (b && canvas.contains(b)) {
    const s = getSelection();
    if (!s.rangeCount || !b.contains(s.anchorNode)) { const e = document.createRange(); e.selectNodeContents(b); e.collapse(false); s.removeAllRanges(); s.addRange(e); }
    const r = s.getRangeAt(0); r.deleteContents(); r.insertNode(item);
    if (!item.nextSibling) item.after(el('div', {}, el('br')));
    const after = document.createRange(); after.setStartAfter(item); after.collapse(true); s.removeAllRanges(); s.addRange(after);
    S.lastBox = b.closest('.box'); changed(); return S.lastBox;
  }
  const at = pos || (S.lastClick && S.lastClick.page === S.page ? S.lastClick : null) || freeSpot();
  const box = buildBox({ id: uid(), x: at.x, y: at.y, w: wide, html: '' });
  box.querySelector('.body').append(item, el('div', {}, el('br')));
  S.lastBox = box; changed(); return box;
}
canvas.addEventListener('pointerdown', (e) => {   // remember a click on empty page space (there is no text cursor there yet)
  const cr = canvas.getBoundingClientRect();
  S.lastClick = e.target === canvas || e.target === ink ? { x: Math.max(0, Math.round((e.clientX - cr.left) / pzk)), y: Math.max(0, Math.round((e.clientY - cr.top) / pzk)), page: S.page } : null;
}, true);
const OBJ = '.body img, .body .kn-att';
const objOf = (t) => { const o = t.closest?.(OBJ); return o && canvas.contains(o) ? o : null; };
function freeSpot() {   // top-left of what you can see, nudged so new objects don't land exactly on top of each other
  const sc = $('#canvasScroll').getBoundingClientRect(), cr = canvas.getBoundingClientRect(), boxes = [...canvas.querySelectorAll('.box')];
  let x = Math.max(0, Math.round((sc.left - cr.left) / pzk)) + 40, y = Math.max(0, Math.round((sc.top - cr.top) / pzk)) + 40;
  for (let i = 0; i < 40 && boxes.some((b) => Math.abs(b.offsetLeft - x) < 24 && Math.abs(b.offsetTop - y) < 24); i++) { x += 28; y += 28; }
  return { x, y };
}
function selectObj(obj) {
  if (RO()) return;
  sized = obj;
  const body = obj.closest('.body'); body.focus({ preventScroll: true });
  const r = document.createRange(); r.selectNode(obj); getSelection().removeAllRanges(); getSelection().addRange(r);   // Delete removes it too
  placeSizer();
}
const srcState = (obj) => { const box = obj.closest('.box'); return { box, parent: obj.parentNode, next: obj.nextSibling, left: box.offsetLeft, top: box.offsetTop }; };
const nothingElse = (body, obj) => [...body.childNodes].filter((n) => n !== obj).every((n) => (n.nodeType === 3 ? !n.textContent.trim() : !n.textContent.trim() && !n.querySelector('img,table,input,audio,video,a')));
function dropEmptied(box) { if (box.isConnected && isEmpty(box.querySelector('.body'))) { box.remove(); return true; } return false; }
const putBefore = (obj, parent, next) => parent.insertBefore(obj, next && next.parentNode === parent ? next : null);
function caretAt(x, y) {
  if (document.caretRangeFromPoint) return document.caretRangeFromPoint(x, y);
  const p = document.caretPositionFromPoint?.(x, y); if (!p) return null;
  const r = document.createRange(); r.setStart(p.offsetNode, p.offset); r.collapse(true); return r;
}
function dropObject(obj, x, y, sx, sy, grab, wide) {
  const hit = document.elementFromPoint(x, y);
  if (!hit || !hit.closest('#canvasScroll') || obj.contains(hit)) return;   // dropped somewhere that is not the page: nothing happens
  const src = srcState(obj), srcBody = src.box.querySelector('.body'), body = hit.closest('.box .body'), cr = canvas.getBoundingClientRect();
  const step = { src, obj };
  if (body) {   // into that text, where the pointer is
    const r = caretAt(x, y);
    if (r && body.contains(r.startContainer) && !obj.contains(r.startContainer)) r.insertNode(obj); else body.append(obj);
    if (obj.classList.contains('kn-att') && !obj.nextSibling) obj.after(el('div', {}, el('br')));
    const dstBox = body.closest('.box');
    step.dst = { box: dstBox, parent: obj.parentNode, next: obj.nextSibling }; step.srcRemoved = dstBox !== src.box && dropEmptied(src.box);
  } else if (nothingElse(srcBody, obj)) {   // it already is a free object: just move its box
    step.repo = { left: Math.max(0, src.left + (x - sx) / pzk), top: Math.max(0, src.top + (y - sy) / pzk) };
    src.box.style.left = step.repo.left + 'px'; src.box.style.top = step.repo.top + 'px';
  } else {   // out of the text onto the page: becomes a free object
    const nb = buildBox({ id: uid(), x: Math.max(0, Math.round((x - cr.left - grab[0] - 8) / pzk)), y: Math.max(0, Math.round((y - cr.top - grab[1] - 4) / pzk)), w: wide, html: '' });
    const nbody = nb.querySelector('.body'); nbody.append(obj, el('div', {}, el('br')));
    step.created = true; step.dst = { box: nb, parent: nbody, next: obj.nextSibling }; step.srcRemoved = dropEmptied(src.box);
  }
  record({ fn: {
    undo() { if (step.repo) { src.box.style.left = src.left + 'px'; src.box.style.top = src.top + 'px'; return; }
      if (step.srcRemoved) canvas.append(src.box); putBefore(obj, src.parent, src.next); if (step.created) step.dst.box.remove(); },
    redo() { if (step.repo) { src.box.style.left = step.repo.left + 'px'; src.box.style.top = step.repo.top + 'px'; return; }
      if (step.created) canvas.append(step.dst.box); putBefore(obj, step.dst.parent, step.dst.next); if (step.srcRemoved) src.box.remove(); } } });
  changed(); selectObj(obj);
}
let dragged = false;
function armDrag(obj, e0) {
  if (RO()) return;
  const sx = e0.clientX, sy = e0.clientY, rect = obj.getBoundingClientRect(), grab = [sx - rect.left, sy - rect.top];
  const wide = obj.tagName === 'IMG' ? Math.min(Math.max(Math.round(rect.width) + 14, 120), 420) : obj.querySelector('audio,video') ? 340 : 130;
  let ghost = null, hot = null;
  const move = (e) => {
    if (!ghost) {
      if (Math.hypot(e.clientX - sx, e.clientY - sy) < 5) return;
      ghost = obj.cloneNode(true); ghost.classList.add('kn-ghost'); ghost.removeAttribute('contenteditable'); if (obj.tagName === 'IMG') ghost.style.width = Math.min(rect.width, 220) + 'px';
      document.body.append(ghost); document.body.classList.add('kn-dragging'); sizer.classList.add('hidden');
    }
    ghost.style.left = e.clientX + 12 + 'px'; ghost.style.top = e.clientY + 12 + 'px';
    const b = document.elementFromPoint(e.clientX, e.clientY)?.closest('.box .body');
    if (b !== hot) { hot?.classList.remove('drop-hot'); hot = b; hot?.classList.add('drop-hot'); }
  };
  const end = (e, cancel) => {
    document.removeEventListener('pointermove', move); document.removeEventListener('pointerup', up); document.removeEventListener('pointercancel', stop); document.removeEventListener('keydown', esc, true);
    hot?.classList.remove('drop-hot'); document.body.classList.remove('kn-dragging');
    if (!ghost) return; ghost.remove(); dragged = true;
    if (cancel) placeSizer(); else dropObject(obj, e.clientX, e.clientY, sx, sy, grab, wide);
  };
  const up = (e) => end(e, false), stop = (e) => end(e, true), esc = (e) => { if (e.key === 'Escape') { e.stopPropagation(); end(e, true); } };
  document.addEventListener('pointermove', move); document.addEventListener('pointerup', up); document.addEventListener('pointercancel', stop); document.addEventListener('keydown', esc, true);
}
canvas.addEventListener('pointerdown', (e) => {
  dragged = false;
  if (S.tool !== 'text' || e.button !== 0 || e.pointerType === 'touch' || e.target.closest('audio,video')) return;
  const obj = objOf(e.target); if (!obj) return;
  e.preventDefault(); selectObj(obj); armDrag(obj, e);
}, true);
canvas.addEventListener('click', (e) => {   // taps (touch) select; the click that ends a drag does nothing
  if (dragged) { dragged = false; e.stopPropagation(); e.preventDefault(); return; }
  if (S.tool !== 'text' || e.target.closest('audio,video')) return;
  const obj = objOf(e.target); if (obj && obj !== sized) selectObj(obj);
}, true);
sizer.querySelector('.mover').addEventListener('pointerdown', (e) => { if (!sized) return; e.preventDefault(); e.stopPropagation(); armDrag(sized, e); });
function saveObj(obj) {
  if (obj.tagName === 'IMG') { const m = /^data:image\/(\w+)/.exec(obj.src); if (m) saveDataURL('picture.' + (m[1] === 'jpeg' ? 'jpg' : m[1]), obj.src); return; }
  const a = obj.querySelector('a.kn-file'), url = a && a.getAttribute('href'); if (url && url.startsWith('data:')) saveDataURL(a.getAttribute('download') || 'file', url);
}
function deleteObj(obj) {
  const src = srcState(obj); obj.remove(); const gone = dropEmptied(src.box); hideSizer();
  record({ fn: { undo() { if (gone) canvas.append(src.box); putBefore(obj, src.parent, src.next); }, redo() { obj.remove(); if (gone) src.box.remove(); } } });
  changed();
}
sizer.querySelector('.objSave').onclick = () => sized && saveObj(sized);
sizer.querySelector('.objDel').onclick = () => sized && deleteObj(sized);


$('#pageTitle').addEventListener('input', () => typedIn.add(S.nb));

// ---------- pages as coloured tabs down the right edge; click to show the names, pick one and it folds away ----------
const PAGE_COLORS = ['#2f6fd0', '#d9573b', '#2b8a57', '#8a4fbf', '#c98a0c', '#0f8c8c', '#c2406e', '#5a6b86'];
const pageRail = el('nav', { id: 'pageRail' });
pageRail.setAttribute('aria-label', 'Pages');
$('#pageCol').append(pageRail);
function showPages(on) {
  const list = $('#pageList');
  if (on) { const r = pageRail.getBoundingClientRect(); list.style.top = r.top + 'px'; list.style.right = innerWidth - r.left + 4 + 'px'; list.style.bottom = 'auto'; list.style.maxHeight = innerHeight - r.top - 8 + 'px'; }
  list.classList.toggle('open', on); pageRail.classList.toggle('open', on); pageRail.firstChild.setAttribute('aria-expanded', String(on));
  if (on) { list.querySelector('#pages li.active')?.scrollIntoView({ block: 'nearest' }); if (pageMore.isConnected) { pageIO.disconnect(); pageIO.observe(pageMore); } }
  if (!on) $('#results').classList.add('hidden');
}
const railButton = el('button', { type: 'button', title: 'Show all pages', onclick: () => showPages(!pageRail.classList.contains('open')) },
  el('span', { class: 'bars', text: '☰' }), el('span', { class: 'lbl' }, ...[...'PAGES'].map((c) => el('span', { text: c }))));
railButton.setAttribute('aria-label', 'Pages');
pageRail.append(railButton);
function drawRail() {   // each name in the list gets its own colour
  document.querySelectorAll('#pages li:not(.more)').forEach((li, i) => li.style.setProperty('--pc', PAGE_COLORS[i % PAGE_COLORS.length]));
}
new MutationObserver(drawRail).observe($('#pages'), { childList: true });
// picking a page (or a search result, or Add page) folds the list away
$('#pageList').addEventListener('click', (e) => { if (e.target.closest('#addPage') || (e.target.closest('#pages li:not(.more)') && !e.target.closest('.row-actions'))) showPages(false); });
$('#results').addEventListener('click', () => showPages(false));
document.addEventListener('pointerdown', (e) => { if (pageRail.classList.contains('open') && !e.target.closest('#pageRail,#pageList,#results,#ctxMenu,#modal,#moveDlg')) showPages(false); }, true);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') showPages(false); });
window.addEventListener('resize', () => { if (pageRail.classList.contains('open')) showPages(true); });
drawRail();

// ---------- GROUPS rail (on the right, above PAGES) ----------
const groupRail = el('nav', { id: 'groupRail' });
groupRail.setAttribute('aria-label', 'Groups');
const groupList = el('aside', { id: 'groupList', role: 'menu' });
const groupRailBtn = el('button', { type: 'button', title: 'Show all groups', 'aria-expanded': 'false', onclick: () => showGroups(!groupRail.classList.contains('open')) },
  el('span', { class: 'bars', text: '📁' }), el('span', { class: 'lbl' }, ...[...'GROUPS'].map((c) => el('span', { text: c }))));
groupRail.append(groupRailBtn); document.body.append(groupList);
// GROUPS sits above PAGES on the right, both starting where the page starts (just under the group tabs)
const railStack = el('div', { id: 'railStack' }); $('#pageCol').append(railStack); railStack.append(groupRail, pageRail);
const fitRails = () => { const t = $('#tabsWrap'); railStack.style.top = t.offsetTop + t.offsetHeight + 'px'; };
new ResizeObserver(fitRails).observe($('#tabsWrap')); window.addEventListener('resize', fitRails); fitRails();
function drawGroupList() {
  const mine = S.tree.sections.filter((s) => s.notebook_id === S.nb);
  groupList.replaceChildren(
    el('div', { class: 'ghead', text: 'Groups' }),
    ...mine.map((s) => el('div', { class: 'grow' + (s.id === S.sec ? ' on' : ''), style: '--c:' + s.color, role: 'menuitem', tabindex: '0',
      onclick: () => { showGroups(false); selectSection(s.id); } },
      el('span', { class: 'dot' }), el('span', { class: 'nm' }, ...lockPrefix('section', s), s.name),
      el('button', { type: 'button', class: 'gmore', title: 'Group menu', 'aria-label': 'Group menu', text: '⋯', onclick: (e) => { e.stopPropagation(); const r = e.currentTarget.getBoundingClientRect(); groupMenu(r.left, r.bottom + 4, s); } }))),
    mine.length ? '' : el('div', { class: 'gnone', text: 'No groups yet' }),
    el('button', { type: 'button', class: 'gadd', text: '＋ New group', ...(S.nb ? {} : { disabled: true }), onclick: () => { showGroups(false); $('#addSection').click(); } }));
}
function showGroups(on) {
  if (on) {
    drawGroupList(); const r = groupRail.getBoundingClientRect();
    groupList.style.top = r.top + 'px'; groupList.style.right = innerWidth - r.left + 4 + 'px'; groupList.style.maxHeight = innerHeight - r.top - 8 + 'px';
  }
  groupList.classList.toggle('open', on); groupRail.classList.toggle('open', on); groupRailBtn.setAttribute('aria-expanded', String(on));
  if (on) groupList.querySelector('.grow.on')?.scrollIntoView({ block: 'nearest' });
}
document.addEventListener('pointerdown', (e) => { if (groupRail.classList.contains('open') && !e.target.closest('#groupRail,#groupList,#ctxMenu,#modal,#moveDlg')) showGroups(false); }, true);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') showGroups(false); });
window.addEventListener('resize', () => { if (groupRail.classList.contains('open')) showGroups(true); });

start();


// ---------- themes ----------
const THEMES = [['violet', 'Violet', '#7719aa'], ['ocean', 'Ocean', '#0f6cbd'], ['forest', 'Forest', '#2e7d4f'], ['sunset', 'Sunset', '#d9480f'], ['rose', 'Rose', '#c2255c'], ['graphite', 'Graphite', '#1c1f24'], ['black', 'Black', '#000000']];
$('#themeBtn').onclick = async () => {
  const cur = document.documentElement.dataset.theme || 'violet';
  const p = modal({ title: '🎨 Theme', text: 'Pick a look for KeepNotes. It is remembered on this device.', buttons: [{ label: 'Close', value: 'close' }] });
  const grid = el('div', { id: 'themeGrid' });
  THEMES.forEach(([id, name, color]) => {
    const b = el('button', { type: 'button', class: 'themeBtn' + (id === cur ? ' on' : ''), onclick: () => {
      document.documentElement.dataset.theme = id === 'violet' ? '' : id;
      try { localStorage.setItem('keepnotes-theme', id === 'violet' ? '' : id); } catch {}
      settingsChanged();
      grid.querySelectorAll('.themeBtn').forEach((x) => x.classList.remove('on')); b.classList.add('on');
    } });
    const dot = el('i'); dot.style.background = color; b.append(dot, document.createTextNode(name)); grid.append(b);
  });
  const pages = el('div', { id: 'pageChoice' });
  const now = document.documentElement.dataset.page || 'theme';
  [['theme', 'Theme colour'], ['white', 'White'], ['black', 'Black']].forEach(([id, name]) => {
    const b = el('button', { type: 'button', class: 'themeBtn' + (id === now ? ' on' : ''), text: name, onclick: () => {
      document.documentElement.dataset.page = id;
      try { localStorage.setItem('keepnotes-page', id); } catch {}
      settingsChanged();
      pages.querySelectorAll('.themeBtn').forEach((x) => x.classList.remove('on')); b.classList.add('on');
    } });
    pages.append(b);
  });
  $('#mFields').replaceChildren(grid, el('p', { text: 'Page background' }), pages);
  await p;
};
})();
