/* KeepNotes local store: everything the old server did, now inside the app, with no network.
 *
 *  - Notebooks / sections / pages live in the device's IndexedDB.
 *  - Any notebook, section or page can be locked with a password. Locking encrypts the notes inside with
 *    AES-256-GCM (WebCrypto). Each lock has a random data key that is stored only wrapped under a key derived
 *    from the password with PBKDF2-HMAC-SHA256 (600,000 iterations). A page's key is derived from the data keys of
 *    EVERY lock above it, so nested locks all have to be open.
 *  - A notebook can be saved as a .keepnote file and opened again. Locked items stay encrypted in the file.
 */
(() => {
'use strict';
const enc = new TextEncoder(), dec = new TextDecoder(), subtle = crypto.subtle;
const KDF_ITER = 600000, MIN_LOCK_PW = 10, FILE_VERSION = 2;

class ApiError extends Error { constructor(status, msg, locked) { super(msg); this.status = status; if (locked) this.locked = locked; } }

// ---------- bytes / base64 ----------
const rand = (n) => crypto.getRandomValues(new Uint8Array(n));
function toB64(buf) { const b = new Uint8Array(buf); let s = ''; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000)); return btoa(s); }
function fromB64(s) { const bin = atob(s), b = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) b[i] = bin.charCodeAt(i); return b; }
const newAad = () => toB64(rand(12)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const now = () => new Date().toISOString();
const sha256hex = async (text) => [...new Uint8Array(await subtle.digest('SHA-256', enc.encode(text)))].map((x) => x.toString(16).padStart(2, '0')).join('');

// ---------- crypto ----------
// AES-256-GCM. Output = base64(iv[12] | ciphertext+tag). `aad` binds the ciphertext to its purpose and owner.
async function seal(key, bytes, aad) {
  const iv = rand(12), ct = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(aad) }, key, bytes));
  const out = new Uint8Array(12 + ct.length); out.set(iv); out.set(ct, 12); return toB64(out);
}
async function unseal(key, b64, aad) {
  const raw = fromB64(b64); if (raw.length < 28) throw new Error('bad ciphertext');
  return new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv: raw.subarray(0, 12), additionalData: enc.encode(aad) }, key, raw.subarray(12)));
}
async function deriveKek(password, salt, iter) {
  const km = await subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveKey']);
  return subtle.deriveKey({ name: 'PBKDF2', salt, iterations: iter, hash: 'SHA-256' }, km, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
async function wrapDek(password, dek, kind, aad) {
  const salt = rand(16), kek = await deriveKek(password, salt, KDF_ITER);
  return { v: 1, kdf: 'pbkdf2-sha256', iter: KDF_ITER, salt: toB64(salt), wrap: await seal(kek, dek, `dek|${kind}|${aad}`) };
}
async function unwrapDek(password, it) {
  if (typeof password !== 'string' || !it.lock) return null;
  try { return await unseal(await deriveKek(password, fromB64(it.lock.salt), it.lock.iter), it.lock.wrap, `dek|${it.kind}|${it.aad}`); } catch { return null; }
}
// Key for a page = HKDF over the data keys of every lock above it (notebook, section, page).
// Returns { key, mask } ('' / null = stored in the clear) or { missing } when a needed data key isn't available.
async function keyFor(items, getDek) {
  let mask = ''; const parts = [];
  for (const it of items) {
    if (!it.lock) continue;
    const d = getDek(it); if (!d) return { missing: it };
    mask += it.kind[0]; parts.push(d);
  }
  if (!parts.length) return { key: null, mask: '' };
  const ikm = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let o = 0; for (const p of parts) { ikm.set(p, o); o += p.length; }
  const km = await subtle.importKey('raw', ikm, 'HKDF', false, ['deriveKey']);
  const key = await subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: enc.encode('keepnotes-page-key-v1|' + mask) }, km, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  return { key, mask };
}

// ---------- storage ----------
// Records: notebooks {id,name,color,position,aad,lock}, sections {+notebook_id}, pages {id,section_id,title,content,plain,tags,enc,aad,lock,position,created_at,updated_at}
// `lock` = { v, kdf, iter, salt, wrap } or null. A locked page has enc = { mask, meta, plain } and content = ciphertext.
const D = { notebooks: new Map(), sections: new Map(), pages: new Map() };
const STORES = ['notebooks', 'sections', 'pages'];
const next = { notebooks: 1, sections: 1, pages: 1 };
let idb = null, curName = null, gen = 1;
const dbName = (g) => `keepnotes-g${g}`;
const reqP = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
function openDb(name) {
  return new Promise((res, rej) => {
    const r = indexedDB.open(name, 2);
    r.onupgradeneeded = (ev) => {
      for (const s of [...STORES, 'meta', 'pcontent']) if (!r.result.objectStoreNames.contains(s)) r.result.createObjectStore(s, { keyPath: 'id' });
      if (ev.oldVersion === 1) {   // version 1 kept each page's content inside the page. Move it to its own store, so that starting the app does not have to read every picture and file
        const ps = r.transaction.objectStore('pages'), cs = r.transaction.objectStore('pcontent');
        ps.openCursor().onsuccess = (e) => {
          const c = e.target.result; if (!c) return;
          const rec = c.value; if (rec.content !== undefined) { cs.put({ id: rec.id, content: rec.content }); rec.csize = rec.content.length; delete rec.content; c.update(rec); }
          c.continue();
        };
      }
    };
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
}
const deleteDb = (name) => new Promise((res) => { const r = indexedDB.deleteDatabase(name); r.onsuccess = r.onerror = r.onblocked = () => res(); });
// A page's content (which holds its pictures and files) lives in its own store: the page record itself stays small and
// is all that is kept in memory. Page records leave out `content`; a record that has a `content` writes it.
function commit(items, dels) {
  return new Promise((res, rej) => {
    const names = new Set([...items.map((x) => x[0]), ...dels.map((x) => x[0])]); if (!names.size) return res();
    if (names.has('pages')) names.add('pcontent');
    const tx = idb.transaction([...names], 'readwrite');
    for (const [s, o, content] of items) { tx.objectStore(s).put(o); if (s === 'pages' && content !== undefined) tx.objectStore('pcontent').put({ id: o.id, content }); }
    for (const [s, id] of dels) { tx.objectStore(s).delete(id); if (s === 'pages') tx.objectStore('pcontent').delete(id); }
    tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error); tx.onabort = () => rej(tx.error || new Error('Could not save'));
  });
}
// Write to disk first, then update memory, so memory never claims something that isn't saved.
async function save(puts, dels = []) {
  const items = puts.map(([s, o]) => {
    if (s !== 'pages') return [s, o];
    const { content, ...rest } = o; if (content !== undefined) rest.csize = content.length;
    return [s, rest, content];
  });
  await commit(items, dels);
  for (const [s, o] of items) { D[s].set(o.id, o); if (o.id >= next[s]) next[s] = o.id + 1; }
  for (const [s, id] of dels) D[s].delete(id);
}
const BLANK = JSON.stringify({ boxes: [], strokes: [] });
async function rawContent(p) {   // the stored text of a page's content (ciphertext for a locked page)
  const r = await reqP(idb.transaction('pcontent').objectStore('pcontent').get(p.id));
  return r ? r.content : BLANK;
}
// Rewrite the whole database into a fresh one and delete the old one, so superseded plaintext copies of notes that
// were just locked don't linger in the old database's files. The new database only counts once its marker is written
// (in the same transaction as the data), so a crash part-way can never leave a half-copied database in use.
async function rotate() {
  const old = idb, oldName = curName, g = gen + 1, name = dbName(g);
  await deleteDb(name);
  const nd = await openDb(name);
  const contents = await reqP(old.transaction('pcontent').objectStore('pcontent').getAll());
  await new Promise((res, rej) => {
    const tx = nd.transaction([...STORES, 'meta', 'pcontent'], 'readwrite');
    for (const s of STORES) for (const o of D[s].values()) tx.objectStore(s).put(o);
    for (const c of contents) tx.objectStore('pcontent').put(c);
    tx.objectStore('meta').put({ id: 'complete', gen: g, at: now() });
    tx.oncomplete = () => res(); tx.onerror = tx.onabort = () => rej(tx.error || new Error('rotate failed'));
  });
  idb = nd; curName = name; gen = g; old.close(); await deleteDb(oldName);
}
async function init() {
  let names = [];
  try { names = (await indexedDB.databases()).map((d) => d.name).filter((n) => /^keepnotes-g\d+$/.test(n)); } catch { names = [dbName(+localStorage.getItem('kn_gen') || 1)]; }
  names.sort((a, b) => +b.slice(11) - +a.slice(11));
  let best = null;
  for (const n of names) { const d = await openDb(n); if (await reqP(d.transaction('meta').objectStore('meta').get('complete'))) { best = { n, d }; break; } d.close(); }
  if (best) {
    idb = best.d; curName = best.n; gen = +best.n.slice(11);
    for (const s of STORES) for (const o of await reqP(idb.transaction(s).objectStore(s).getAll())) { D[s].set(o.id, o); if (o.id >= next[s]) next[s] = o.id + 1; }
    for (const n of names) if (n !== best.n) await deleteDb(n);   // leftovers of an interrupted rotation
  } else {
    for (const n of names) await deleteDb(n);
    gen = 1; curName = dbName(1); idb = await openDb(curName);
    const nb = { id: 1, name: 'My Notebook', color: '#7719aa', position: 0, aad: newAad(), lock: null };
    const sec = { id: 1, notebook_id: 1, name: 'Quick Notes', color: '#2b7cd3', position: 0, aad: newAad(), lock: null };
    const html = 'Welcome to KeepNotes! Everything is stored on this device only. Tap anywhere on the page to add a text box, or pick the pen to draw. Lock a notebook, group or page with the 🔒 button. To back up or move a notebook, use ⬇ to save it as a .keepnote file.';
    let pg = { id: 1, section_id: 1, title: 'Welcome', content: JSON.stringify({ boxes: [{ id: 'b1', x: 40, y: 40, w: 420, html }], strokes: [] }), plain: html, tags: [], enc: null, aad: newAad(), lock: null, position: 0, created_at: now(), updated_at: now() };
    await new Promise((res, rej) => {
      const tx = idb.transaction([...STORES, 'meta', 'pcontent'], 'readwrite');
      const { content: pgContent, ...pgRec } = pg; pgRec.csize = pgContent.length; pg = pgRec;
      tx.objectStore('pcontent').put({ id: 1, content: pgContent });
      tx.objectStore('notebooks').put(nb); tx.objectStore('sections').put(sec); tx.objectStore('pages').put(pg); tx.objectStore('meta').put({ id: 'complete', gen: 1, at: now() });
      tx.oncomplete = () => res(); tx.onerror = tx.onabort = () => rej(tx.error);
    });
    D.notebooks.set(1, nb); D.sections.set(1, sec); D.pages.set(1, pg); next.notebooks = next.sections = next.pages = 2;
  }
  await purgeOldTrash();   // anything in the recycle bin for more than 30 days goes now
  try { localStorage.setItem('kn_gen', String(gen)); navigator.storage && navigator.storage.persist && navigator.storage.persist(); } catch {}
}

// ---------- unlock tokens (memory only) ----------
// The UI holds opaque tokens; the matching data keys live here, in memory, and only while the UI still holds the token.
const tokenMap = new Map();   // token -> { key, dek, t0 }
const fpOf = (it) => it.lock.wrap.slice(0, 24);
const unlockKey = (it) => `${it.kind}:${it.id}:${fpOf(it)}`;
function makeCtx(tokens) {
  const set = new Set(tokens || []), open = new Map(), t = Date.now();
  for (const [tok, v] of tokenMap) { if (set.has(tok)) open.set(v.key, v.dek); else if (t - v.t0 > 60000) tokenMap.delete(tok); }   // forget keys the UI no longer holds
  return { open };
}
const isOpen = (ctx, it) => !it.lock || ctx.open.has(unlockKey(it));
const dekOf = (ctx) => (it) => ctx.open.get(unlockKey(it)) || null;
const issueToken = (it, dek) => { const tok = toB64(rand(18)); tokenMap.set(tok, { key: unlockKey(it), dek, t0: Date.now() }); return tok; };

// ---------- unlock attempt limits (cosmetic protection against someone guessing in the UI) ----------
const attempts = () => { try { return JSON.parse(localStorage.getItem('kn_attempts') || '{}'); } catch { return {}; } };
function waitSeconds(key) { const r = attempts()[key]; return r && r.until > Date.now() ? Math.ceil((r.until - Date.now()) / 1000) : 0; }
function recordFail(key, limit = 5) {
  const all = attempts(), t = Date.now(), r = all[key] || { n: 0, until: 0, last: 0 };
  if (t - r.last > 15 * 60e3) r.n = 0;
  r.n++; r.last = t; if (r.n >= limit) r.until = t + Math.min(60e3 * 2 ** (r.n - limit), 15 * 60e3);
  all[key] = r; try { localStorage.setItem('kn_attempts', JSON.stringify(all)); } catch {}
}
function clearAttempts(key) { const all = attempts(); delete all[key]; try { localStorage.setItem('kn_attempts', JSON.stringify(all)); } catch {} }
const fmtWait = (s) => (s >= 60 ? `${Math.ceil(s / 60)} min` : `${s}s`);

// ---------- hierarchy ----------
const itemOf = (kind, r) => ({ kind, id: r.id, name: kind === 'page' ? (r.enc ? '' : r.title) : r.name, lock: r.lock || null, aad: r.aad });
function chainOf(kind, id) {
  id = Number(id);
  if (kind === 'page') { const p = D.pages.get(id); if (!p) return null; const s = D.sections.get(p.section_id), n = D.notebooks.get(s.notebook_id); return { items: [itemOf('notebook', n), itemOf('section', s), itemOf('page', p)] }; }
  if (kind === 'section') { const s = D.sections.get(id); if (!s) return null; return { items: [itemOf('notebook', D.notebooks.get(s.notebook_id)), itemOf('section', s)] }; }
  const n = D.notebooks.get(id); return n ? { items: [itemOf('notebook', n)] } : null;
}
const above = (chain) => chain && { items: chain.items.slice(0, -1) };
function guard(ctx, chain) {
  if (!chain) throw new ApiError(404, 'Not found');
  for (const it of chain.items) if (!isOpen(ctx, it)) throw new ApiError(423, 'Locked', { kind: it.kind, id: it.id, name: it.name });
}

// ---------- page encryption ----------
const PAD = (p, f) => `page|${p.aad}|${f}`;
async function readMeta(p, key) { if (!p.enc) return { title: p.title, tags: p.tags }; if (!key) throw new Error('missing key'); return JSON.parse(dec.decode(await unseal(key, p.enc.meta, PAD(p, 'meta')))); }
const readPlain = async (p, key) => (p.enc ? dec.decode(await unseal(key, p.enc.plain, PAD(p, 'plain'))) : p.plain);
async function readPage(p, key, withContent = true) {
  const m = await readMeta(p, key);
  if (!withContent) return { title: m.title, tags: m.tags, plain: await readPlain(p, key), content: null };
  const raw = p.content !== undefined ? p.content : await rawContent(p);
  const content = p.enc ? dec.decode(await unseal(key, raw, PAD(p, 'content'))) : raw;
  return { title: m.title, tags: m.tags, plain: await readPlain(p, key), content: JSON.parse(content) };
}
// Returns the new record (not yet saved).
async function writePage(p, rec, key, mask, sectionId, touch = true) {
  const n = { ...p }; if (sectionId != null) n.section_id = sectionId; if (touch) n.updated_at = now();
  if (!key) { n.title = rec.title; n.content = JSON.stringify(rec.content); n.plain = rec.plain; n.tags = rec.tags; n.enc = null; }
  else {
    n.title = ''; n.plain = ''; n.tags = [];
    n.content = await seal(key, enc.encode(JSON.stringify(rec.content)), PAD(p, 'content'));
    n.enc = { mask, meta: await seal(key, enc.encode(JSON.stringify({ title: rec.title, tags: rec.tags })), PAD(p, 'meta')), plain: await seal(key, enc.encode(rec.plain), PAD(p, 'plain')) };
  }
  return n;
}
// Re-encrypt every page under X when X's lock is added (xNew) or removed (xOld), saving them together with X's new lock
// in ONE transaction. Returns { blocked: item } if another lock that protects those pages is closed.
async function rekeyScope(ctx, X, xOld, xNew, newLock) {
  const pages = X.kind === 'page' ? [D.pages.get(X.id)]
    : X.kind === 'section' ? [...D.pages.values()].filter((p) => p.section_id === X.id)
    : [...D.pages.values()].filter((p) => D.sections.get(p.section_id).notebook_id === X.id);
  const puts = [];
  for (const p of pages) {
    const ch = chainOf('page', p.id), isX = (it) => it.kind === X.kind && it.id === X.id;
    const withX = (flag) => ch.items.map((it) => (isX(it) ? { ...it, lock: flag ? { x: 1 } : null } : it));
    const getDek = (dek) => (it) => (isX(it) ? dek : dekOf(ctx)(it));
    const oldK = await keyFor(withX(xOld), getDek(xOld)); if (oldK.missing) return { blocked: oldK.missing };
    const newK = await keyFor(withX(xNew), getDek(xNew)); if (newK.missing) return { blocked: newK.missing };
    if ((p.enc ? p.enc.mask : '') !== oldK.mask) throw new Error('Inconsistent encryption state for a page');
    puts.push(['pages', await writePage(p, await readPage(p, oldK.key), newK.key, newK.mask, null, false)]);
  }
  const store = TABLE[X.kind], rec = { ...D[store].get(X.id), lock: newLock };
  await save([...puts, [store, rec]]);
  await rotate();
  return { ok: true };
}
const TABLE = { notebook: 'notebooks', section: 'sections', page: 'pages' };

// ---------- operations ----------
const sorted = (m) => [...m.values()].sort((a, b) => (a.position || 0) - (b.position || 0) || a.id - b.id);
const live = (p) => !p.deleted_at && !D.sections.get(p.section_id)?.deleted_at;   // not in the recycle bin
const clip = (v, n) => (typeof v === 'string' ? v.slice(0, n) : null);
const cleanTags = (t) => (Array.isArray(t) ? t.filter((x) => typeof x === 'string').map((x) => x.slice(0, 30)).slice(0, 50) : null);
const colorOk = (c, d) => (typeof c === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(c) ? c : d);
const pub = (r) => ({ id: r.id, ...(r.notebook_id ? { notebook_id: r.notebook_id } : {}), name: r.name, color: r.color, position: r.position, locked: false, open: true });

async function tree(ctx) {
  const nbs = sorted(D.notebooks), secs = sorted(D.sections).filter((s) => !s.deleted_at), pgs = sorted(D.pages).filter(live);
  const nbItem = new Map(nbs.map((n) => [n.id, itemOf('notebook', n)])), secItem = new Map(secs.map((s) => [s.id, itemOf('section', s)]));
  const getDek = dekOf(ctx);
  return {
    notebooks: nbs.map((n) => ({ id: n.id, aad: n.aad, name: n.name, color: n.color, position: n.position, locked: !!n.lock, open: isOpen(ctx, nbItem.get(n.id)) })),
    sections: secs.map((s) => ({ id: s.id, aad: s.aad, notebook_id: s.notebook_id, name: s.name, color: s.color, position: s.position, locked: !!s.lock, open: isOpen(ctx, secItem.get(s.id)) })),
    pages: await Promise.all(pgs.map(async (p) => {
      const pi = itemOf('page', p), chain = [nbItem.get(D.sections.get(p.section_id).notebook_id), secItem.get(p.section_id), pi];
      const base = { id: p.id, aad: p.aad, section_id: p.section_id, position: p.position, updated_at: p.updated_at, locked: !!p.lock, open: isOpen(ctx, pi) };
      const hidden = { ...base, title: '', tags: [], hidden: true };   // closed container or closed page: nothing is revealed
      if (!chain.every((it) => isOpen(ctx, it))) return hidden;
      try { const m = await readMeta(p, (await keyFor(chain, getDek)).key); return { ...base, title: m.title, tags: m.tags }; } catch { return hidden; }
    })),
  };
}

async function unlock(ctx, b) {
  const { kind, id, password } = b || {}; if (!TABLE[kind]) throw new ApiError(400, 'Bad request');
  const chain = chainOf(kind, id); guard(ctx, above(chain));
  const it = chain.items[chain.items.length - 1]; if (!it.lock) return { token: null };
  const key = `unlock:${kind}:${it.id}:${it.aad}`, w = waitSeconds(key);
  if (w) throw new ApiError(429, `Too many attempts. Try again in ${fmtWait(w)}.`);
  const dek = await unwrapDek(password, it);
  if (!dek) { recordFail(key); throw new ApiError(403, 'Incorrect password'); }
  clearAttempts(key);
  return { token: issueToken(it, dek) };
}

// Set, change or remove a password. Changing/removing needs the current password. Changing only re-wraps the data key
// (nothing is re-encrypted); setting/removing re-encrypts the notes in scope.
async function lock(ctx, b) {
  const { kind, id, password, current } = b || {}; if (!TABLE[kind]) throw new ApiError(400, 'Bad request');
  const chain = chainOf(kind, id); guard(ctx, above(chain));
  const it = chain.items[chain.items.length - 1];
  let dekOld = null;
  if (it.lock) {
    const key = `unlock:${kind}:${it.id}:${it.aad}`, w = waitSeconds(key);
    if (w) throw new ApiError(429, `Too many attempts. Try again in ${fmtWait(w)}.`);
    dekOld = await unwrapDek(current, it);
    if (!dekOld) { recordFail(key); throw new ApiError(403, 'Incorrect password'); }
    clearAttempts(key);
  }
  const X = { kind, id: it.id };
  if (password === '' || password == null) {   // remove
    if (!it.lock) return { locked: false };
    const r = await rekeyScope(ctx, X, dekOld, null, null);
    if (r.blocked) throw new ApiError(423, 'Locked', { kind: r.blocked.kind, id: r.blocked.id, name: r.blocked.name });
    return { locked: false };
  }
  if (typeof password !== 'string' || password.length < MIN_LOCK_PW || password.length > 200) throw new ApiError(400, `Password must be at least ${MIN_LOCK_PW} characters`);
  if (it.lock) {   // change: same data key, new password
    const lk = await wrapDek(password, dekOld, kind, it.aad), store = TABLE[kind];
    await save([[store, { ...D[store].get(it.id), lock: lk }]]);
    return { locked: true, token: issueToken({ ...it, lock: lk }, dekOld) };
  }
  const dek = rand(32), lk = await wrapDek(password, dek, kind, it.aad);
  const r = await rekeyScope(ctx, X, null, dek, lk);
  if (r.blocked) throw new ApiError(423, 'Locked', { kind: r.blocked.kind, id: r.blocked.id, name: r.blocked.name });
  return { locked: true, token: issueToken({ ...it, lock: lk }, dek) };
}

async function createPage(ctx, b) {
  const sc = chainOf('section', b.section_id); guard(ctx, sc);
  const title = String(b.title || 'Untitled page').slice(0, 200), blank = { boxes: [], strokes: [] };
  const base = { id: next.pages, section_id: sc.items[1].id, title, content: JSON.stringify(blank), plain: '', tags: [], enc: null, aad: newAad(), lock: null, position: Math.max(0, ...[...D.pages.values()].filter((x) => x.section_id === sc.items[1].id).map((x) => x.position || 0)) + 1, created_at: now(), updated_at: now() };
  const k = await keyFor([...sc.items, { kind: 'page', lock: null }], dekOf(ctx));   // born encrypted inside a locked section/notebook
  const rec = k.key ? await writePage(base, { title, tags: [], plain: '', content: blank }, k.key, k.mask, null, false) : base;
  await save([['pages', rec]]);
  return { id: rec.id, section_id: rec.section_id, title, tags: [], updated_at: rec.updated_at };
}
async function getPage(ctx, id) {
  const ch = chainOf('page', id); guard(ctx, ch);
  const p = D.pages.get(Number(id)), rec = await readPage(p, (await keyFor(ch.items, dekOf(ctx))).key);
  return { id: p.id, section_id: p.section_id, title: rec.title, content: rec.content, tags: rec.tags, created_at: p.created_at, updated_at: p.updated_at };
}
async function putPage(ctx, id, b) {
  const ch = chainOf('page', id); guard(ctx, ch);
  const p = D.pages.get(Number(id)); let newItems = ch.items, newSection = null;
  if (b.section_id !== undefined) {   // move: the target must be open too, and the page is re-encrypted for its new home
    const sc = chainOf('section', b.section_id); guard(ctx, sc); newItems = [...sc.items, ch.items[2]]; newSection = sc.items[1].id;
  }
  const getDek = dekOf(ctx), oldK = await keyFor(ch.items, getDek), newK = await keyFor(newItems, getDek);
  const replacing = !!(b.content && typeof b.content === 'object');   // a save brings the whole content, so the old one need not be read
  const rec = await readPage(p, oldK.key, !replacing);
  if (b.title !== undefined) rec.title = String(b.title).slice(0, 200);
  if (b.content && typeof b.content === 'object') rec.content = b.content;
  if (b.plain !== undefined) rec.plain = String(b.plain).slice(0, 200000);
  const t = cleanTags(b.tags); if (t) rec.tags = t;
  await save([['pages', await writePage(p, rec, newK.key, newK.mask, newSection)]]);
  if (newK.key && !oldK.key) await rotate();   // moved from plaintext to encrypted storage
  return { ok: true, updated_at: now() };
}

async function search(ctx, q, tag, o = {}) {
  q = String(q || '').trim().toLowerCase().slice(0, 200); tag = String(tag || '').trim();
  const since = Number(o.since) || 0, nbId = Number(o.nb) || 0, secId = Number(o.sec) || 0;   // modified since / only this notebook / only this group
  if (!q && !tag && !since) return [];
  const getDek = dekOf(ctx), out = [];
  for (const p of [...D.pages.values()].sort((a, b) => (b.updated_at > a.updated_at ? 1 : -1))) {
    if (!live(p)) continue;
    const s = D.sections.get(p.section_id), n = D.notebooks.get(s.notebook_id);
    if ((secId && s.id !== secId) || (nbId && n.id !== nbId) || (since && Date.parse(p.updated_at) < since)) continue;
    const chain = [itemOf('notebook', n), itemOf('section', s), itemOf('page', p)];
    if (!chain.every((it) => isOpen(ctx, it))) continue;
    let meta, plain; try { const k = (await keyFor(chain, getDek)).key; meta = await readMeta(p, k); plain = await readPlain(p, k); } catch { continue; }
    if (q && !meta.title.toLowerCase().includes(q) && !plain.toLowerCase().includes(q)) continue;
    if (tag && !meta.tags.includes(tag)) continue;
    const i = q ? plain.toLowerCase().indexOf(q) : -1;
    out.push({ id: p.id, title: meta.title, tags: meta.tags, section: s.name, notebook: n.name, updated_at: p.updated_at, snippet: i >= 0 ? plain.slice(Math.max(0, i - 40), i + 80) : plain.slice(0, 100) });
    if (out.length >= 100) break;
  }
  return out;
}

// Moving a group to another notebook re-encrypts its pages for the new notebook, all in one transaction.
async function moveSection(ctx, id, notebookId) {
  const from = chainOf('section', id), to = chainOf('notebook', notebookId); guard(ctx, from); guard(ctx, to);
  const puts = [], getDek = dekOf(ctx); let encrypted = false;
  for (const p of [...D.pages.values()].filter((x) => x.section_id === id)) {
    const ch = chainOf('page', p.id), oldK = await keyFor(ch.items, getDek), newK = await keyFor([...to.items, ...ch.items.slice(1)], getDek);
    if (oldK.missing || newK.missing) throw new ApiError(423, 'Unlock every password-protected page in this group first.');
    puts.push(['pages', await writePage(p, await readPage(p, oldK.key), newK.key, newK.mask, null, false)]);
    if (newK.key && !oldK.key) encrypted = true;
  }
  puts.push(['sections', { ...D.sections.get(id), notebook_id: notebookId, position: Math.max(0, ...[...D.sections.values()].map((x) => x.position || 0)) + 1 }]);
  await save(puts);
  if (encrypted) await rotate();
  return { ok: true };
}

// ---------- recycle bin ----------
// A deleted page or group stays in the database with a `deleted_at` time, still encrypted if it was locked, and is
// hidden everywhere. It is removed for good after 30 days, or when emptied from the bin.
const TRASH_DAYS = 30;
async function trashList(ctx) {
  const getDek = dekOf(ctx), out = [];
  for (const s of D.sections.values()) if (s.deleted_at) {
    const n = D.notebooks.get(s.notebook_id);
    out.push({ kind: 'section', id: s.id, name: s.name, notebook: n.name, deleted_at: s.deleted_at, count: [...D.pages.values()].filter((p) => p.section_id === s.id && !p.deleted_at).length });
  }
  for (const p of D.pages.values()) if (p.deleted_at && !D.sections.get(p.section_id)?.deleted_at) {
    const s = D.sections.get(p.section_id), n = D.notebooks.get(s.notebook_id), chain = [itemOf('notebook', n), itemOf('section', s), itemOf('page', p)];
    let title = '', hidden = true;
    if (chain.every((it) => isOpen(ctx, it))) { try { title = (await readMeta(p, (await keyFor(chain, getDek)).key)).title; hidden = false; } catch { /* stays hidden */ } }
    out.push({ kind: 'page', id: p.id, title, hidden, section: s.name, notebook: n.name, deleted_at: p.deleted_at });
  }
  return { days: TRASH_DAYS, items: out.sort((a, b) => b.deleted_at - a.deleted_at) };
}
async function trashRestore(b) {
  const { kind, id } = b || {};
  if (kind === 'section') { const s = D.sections.get(+id); if (!s || !s.deleted_at) throw new ApiError(404, 'Not found'); const { deleted_at, ...r } = s; await save([['sections', r]]); }
  else if (kind === 'page') { const p = D.pages.get(+id); if (!p || !p.deleted_at) throw new ApiError(404, 'Not found'); const { deleted_at, ...r } = p; await save([['pages', r]]); }
  else throw new ApiError(400, 'Bad request');
  return { ok: true };
}
const purgeDels = (kind, id) => (kind === 'section'
  ? [['sections', id], ...[...D.pages.values()].filter((p) => p.section_id === id).map((p) => ['pages', p.id])]
  : [['pages', id]]);
async function trashPurge(ctx, b) {
  const { kind, id } = b || {}; if (kind !== 'page' && kind !== 'section') throw new ApiError(400, 'Bad request');
  const rec = (kind === 'page' ? D.pages : D.sections).get(+id); if (!rec || !rec.deleted_at) throw new ApiError(404, 'Not found');
  guard(ctx, chainOf(kind, id));
  await save([], purgeDels(kind, +id)); return { ok: true };
}
async function trashEmpty(ctx) {
  let removed = 0, skipped = 0; const dels = [];
  for (const [kind, map] of [['section', D.sections], ['page', D.pages]]) for (const r of map.values()) {
    if (!r.deleted_at || dels.some(([st, i]) => st === (kind === 'page' ? 'pages' : 'sections') && i === r.id)) continue;
    try { guard(ctx, chainOf(kind, r.id)); } catch { skipped++; continue; }
    dels.push(...purgeDels(kind, r.id)); removed++;
  }
  if (dels.length) await save([], dels);
  return { removed, skipped };
}
async function purgeOldTrash() {
  const cutoff = Date.now() - TRASH_DAYS * 864e5, dels = [];
  for (const s of D.sections.values()) if (s.deleted_at && s.deleted_at < cutoff) dels.push(...purgeDels('section', s.id));
  for (const p of D.pages.values()) if (p.deleted_at && p.deleted_at < cutoff && !dels.some(([st, i]) => st === 'pages' && i === p.id)) dels.push(['pages', p.id]);
  if (dels.length) await save([], dels);
}

// ---------- .keepnote files ----------
async function exportNotebook(id, only) {
  const nb = D.notebooks.get(Number(id)); if (!nb) throw new ApiError(404, 'Not found');
  const secs = sorted(D.sections).filter((s) => !s.deleted_at && s.notebook_id === nb.id && (!only || s.id === only));
  // One line per page, each with its own checksum, so a big notebook is never held in memory as a single string.
  const line = async (o) => { const json = JSON.stringify(o); return new Blob([await sha256hex(json), '\t', json, '\n']); };
  const ls = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
  let kept; try { kept = JSON.parse(ls('kn-prefs'))[nb.aad]; } catch {}
  const settings = kept || { theme: ls('keepnotes-theme') || '', page: ls('keepnotes-page') || 'theme', readonly: ls('kn-readonly') === '1', autosave: true, at: Date.now() };
  const head = { format: 'keepnote', version: PAGED, app: 'KeepNotes', settings, exported_at: now(), notebook: { aad: only && !nb.lock ? newAad() : nb.aad, name: only ? secs[0].name : nb.name, color: nb.color, lock: nb.lock,
    sections: secs.map((s) => ({ aad: s.aad, name: s.name, color: s.color, lock: s.lock, count: sorted(D.pages).filter((p) => p.section_id === s.id && !p.deleted_at).length })) } };
  const parts = [await line(head)];
  for (const s of secs) for (const p of sorted(D.pages).filter((x) => x.section_id === s.id && !x.deleted_at)) {
    const raw = await rawContent(p);
    parts.push(await line(p.enc
      ? { aad: p.aad, lock: p.lock, created_at: p.created_at, updated_at: p.updated_at, enc: { mask: p.enc.mask, meta: p.enc.meta, plain: p.enc.plain, content: raw } }
      : { aad: p.aad, lock: null, created_at: p.created_at, updated_at: p.updated_at, title: p.title, tags: p.tags, plain: p.plain, content: JSON.parse(raw) }));
  }
  const safe = (only ? secs[0].name : nb.name).replace(/[^\p{L}\p{N} ._-]/gu, '').trim().slice(0, 60) || 'notebook';
  return { parts, filename: safe + '.keepnote', key: nb.aad + ':' + nb.id };
}

const PAGED = FILE_VERSION + 1, verified = new WeakSet();   // documents whose lines have already been checked
async function readBackup(file) {
  const start = await file.slice(0, 66).text();
  if (!/^[0-9a-f]{64}\t/.test(start)) return JSON.parse(await file.text());   // older single-document backups
  const reader = file.stream().pipeThrough(new TextDecoderStream()).getReader();
  let pieces = [], doc = null, s = 0;
  const damaged = () => bad('The file is damaged or incomplete (checksum mismatch).');
  const take = async (text) => {
    const json = text.slice(65); if (text.slice(0, 64) !== await sha256hex(json)) throw damaged();
    const o = JSON.parse(json);
    if (!doc) { doc = o; doc.notebook.sections.forEach((x) => (x.pages = [])); return; }
    while (s < doc.notebook.sections.length && doc.notebook.sections[s].pages.length >= doc.notebook.sections[s].count) s++;
    if (s >= doc.notebook.sections.length) throw damaged();
    doc.notebook.sections[s].pages.push(o);
  };
  for (;;) {
    const { value, done } = await reader.read(); if (done) break;
    let from = 0, nl;
    while ((nl = value.indexOf('\n', from)) >= 0) { pieces.push(value.slice(from, nl)); await take(pieces.join('')); pieces = []; from = nl + 1; }
    pieces.push(value.slice(from));
  }
  if (!doc || pieces.join('') || doc.notebook.sections.some((x) => x.pages.length !== x.count)) throw damaged();
  verified.add(doc);
  return doc;
}

const B64 = /^[A-Za-z0-9+/]+={0,2}$/, AADRE = /^[A-Za-z0-9_-]{1,64}$/, TSRE = /^\d{4}-\d\d-\d\d[ T][\d:.]+Z?$/;
const bad = (m) => new ApiError(400, m);
const str = (v, max, what) => { if (typeof v !== 'string' || v.length > max) throw bad(`Invalid ${what}`); return v; };
const b64 = (v, max, what) => { if (typeof v !== 'string' || v.length > max || !B64.test(v)) throw bad(`Invalid ${what}`); return v; };
function lockOf(l, what) {
  if (l == null) return null;
  if (l.kdf !== 'pbkdf2-sha256' || !Number.isInteger(l.iter) || l.iter < 100000 || l.iter > 5000000) throw bad(`Invalid ${what}`);   // bounded so a crafted file can't freeze the device
  return { v: 1, kdf: l.kdf, iter: l.iter, salt: b64(l.salt, 64, what), wrap: b64(l.wrap, 400, what) };
}
async function importFile(ctx, doc) {
  if (doc instanceof Blob) doc = await readBackup(doc);
  const nb = doc && doc.notebook;
  if (!doc || doc.format !== 'keepnote' || !nb || typeof nb !== 'object') throw bad('This is not a KeepNotes file.');
  if (doc.version === 1) throw bad('This file was made by an earlier test version of KeepNotes that used a server, and can\'t be opened here.');
  if (doc.version !== FILE_VERSION && !verified.has(doc)) throw bad('This file was made by a newer version of KeepNotes.');
  if (!verified.has(doc) && doc.checksum !== await sha256hex(JSON.stringify(nb))) throw bad('The file is damaged or was edited (checksum mismatch).');
  if (!Array.isArray(nb.sections) || nb.sections.length > 500) throw bad('Invalid sections');
  const plan = { name: str(nb.name, 100, 'notebook name').trim() || 'Imported notebook', color: colorOk(nb.color, '#7719aa'), aad: str(nb.aad, 64, 'id'), lock: lockOf(nb.lock, 'notebook lock'), sections: [] };
  if (!AADRE.test(plan.aad)) throw bad('Invalid id');
  let pageCount = 0;
  for (const s of nb.sections) {
    if (!s || !Array.isArray(s.pages)) throw bad('Invalid section');
    const sp = { name: str(s.name, 100, 'section name').trim() || 'Group', color: colorOk(s.color, '#2b7cd3'), aad: str(s.aad, 64, 'id'), lock: lockOf(s.lock, 'section lock'), pages: [] };
    if (!AADRE.test(sp.aad)) throw bad('Invalid id');
    for (const p of s.pages) {
      if (!p || ++pageCount > 10000) throw bad('Too many pages');
      const pl = lockOf(p.lock, 'page lock'), mask = (plan.lock ? 'n' : '') + (sp.lock ? 's' : '') + (pl ? 'p' : '');
      const pp = { aad: str(p.aad, 64, 'id'), lock: pl, created_at: TSRE.test(p.created_at) ? p.created_at : now(), updated_at: TSRE.test(p.updated_at) ? p.updated_at : now() };
      if (!AADRE.test(pp.aad)) throw bad('Invalid id');
      if (mask) {   // must be encrypted under exactly the locks above it, otherwise it could never be opened
        if (!p.enc || p.enc.mask !== mask) throw bad('A locked page does not match its locks.');
        Object.assign(pp, { enc: { mask, meta: b64(p.enc.meta, 2e6, 'data'), plain: b64(p.enc.plain, 2e6, 'data') }, content: b64(p.enc.content, 500e6, 'data'), title: '', tags: [], plainText: '' });
      } else {
        if (p.enc) throw bad('A page is encrypted but nothing locks it.');
        const c = p.content; if (!c || typeof c !== 'object' || !Array.isArray(c.boxes) || !Array.isArray(c.strokes)) throw bad('Invalid page content');
        Object.assign(pp, { enc: null, title: str(p.title, 200, 'title'), tags: cleanTags(p.tags) || [], plainText: str(p.plain ?? '', 200000, 'text'), content: JSON.stringify(c) });
      }
      sp.pages.push(pp);
    }
    plan.sections.push(sp);
  }
  // never overwrite or merge: an import always becomes a new notebook
  if ([...D.notebooks.values()].some((n) => n.name === plan.name)) plan.name = plan.name.slice(0, 80) + ' (imported)';
  let nid = next.notebooks, sid = next.sections, pid = next.pages; const puts = [];
  puts.push(['notebooks', { id: nid, name: plan.name, color: plan.color, position: 0, aad: plan.aad, lock: plan.lock }]);
  for (const sp of plan.sections) {
    const thisS = sid++; puts.push(['sections', { id: thisS, notebook_id: nid, name: sp.name, color: sp.color, position: 0, aad: sp.aad, lock: sp.lock }]);
    for (const pp of sp.pages) puts.push(['pages', { id: pid++, section_id: thisS, title: pp.title, content: pp.content, plain: pp.plainText, tags: pp.tags, enc: pp.enc, aad: pp.aad, lock: pp.lock, position: 0, created_at: pp.created_at, updated_at: pp.updated_at }]);
  }
  await save(puts);
  return { id: nid, aad: plan.aad, settings: doc.settings, name: plan.name, sections: plan.sections.length, pages: pageCount };
}

// ---------- router: same shape as the old HTTP API, so the UI code didn't have to change ----------
const routes = [
  ['GET', /^\/tree$/, (c) => tree(c)],
  ['POST', /^\/notebooks$/, async (c, m, b) => { const id = next.notebooks, r = { id, name: clip(String(b.name || '').trim(), 100) || 'New Notebook', color: colorOk(b.color, '#7719aa'), position: 0, aad: newAad(), lock: null }; await save([['notebooks', r]]); return pub(r); }],
  ['PATCH', /^\/notebooks\/(\d+)$/, async (c, m, b) => { guard(c, chainOf('notebook', m[1])); const r = { ...D.notebooks.get(+m[1]) }; if (typeof b.name === 'string') r.name = b.name.slice(0, 100); if (typeof b.color === 'string') r.color = colorOk(b.color, r.color); await save([['notebooks', r]]); return { ok: true }; }],
  ['DELETE', /^\/notebooks\/(\d+)$/, async (c, m) => {
    guard(c, chainOf('notebook', m[1])); const secs = [...D.sections.values()].filter((s) => s.notebook_id === +m[1]).map((s) => s.id);
    await save([], [['notebooks', +m[1]], ...secs.map((s) => ['sections', s]), ...[...D.pages.values()].filter((p) => secs.includes(p.section_id)).map((p) => ['pages', p.id])]); return { ok: true };
  }],
  ['POST', /^\/sections$/, async (c, m, b) => { guard(c, chainOf('notebook', b.notebook_id)); const r = { id: next.sections, notebook_id: Number(b.notebook_id), name: clip(String(b.name || '').trim(), 100) || 'New Group', color: colorOk(b.color, '#2b7cd3'), position: Math.max(0, ...[...D.sections.values()].map((x) => x.position || 0)) + 1, aad: newAad(), lock: null }; await save([['sections', r]]); return pub(r); }],
  ['PATCH', /^\/sections\/(\d+)$/, async (c, m, b) => { guard(c, chainOf('section', m[1])); const r = { ...D.sections.get(+m[1]) }; if (typeof b.name === 'string') r.name = b.name.slice(0, 100); if (typeof b.color === 'string') r.color = colorOk(b.color, r.color); await save([['sections', r]]); return { ok: true }; }],
  ['DELETE', /^\/sections\/(\d+)$/, async (c, m) => { guard(c, chainOf('section', m[1])); await save([['sections', { ...D.sections.get(+m[1]), deleted_at: Date.now() }]]); return { ok: true }; }],
  ['POST', /^\/pages$/, (c, m, b) => createPage(c, b)],
  ['GET', /^\/sections\/(\d+)\/export$/, (c, m) => { const s = D.sections.get(+m[1]); if (!s) throw new ApiError(404, 'Not found'); return exportNotebook(s.notebook_id, s.id); }],
  ['GET', /^\/sections\/(\d+)\/aad$/, (c, m) => ({ aad: D.sections.get(+m[1]).aad })],
  ['GET', /^\/group-link\/([\w=-]+)$/, (c, m) => ({ id: [...D.sections.values()].find((s) => s.aad === m[1])?.id })],
  ['PUT', /^\/notebooks\/(\d+)\/section-order$/, async (c, m, b) => {
    guard(c, chainOf('notebook', m[1]));
    await save((b.ids || []).map((id, i) => { const s = D.sections.get(id); return s && s.notebook_id === +m[1] ? ['sections', { ...s, position: i + 1 }] : null; }).filter(Boolean));
    return { ok: true };
  }],
  ['POST', /^\/sections\/(\d+)\/move$/, (c, m, b) => moveSection(c, +m[1], +b.notebook_id)],
  ['PUT', /^\/sections\/(\d+)\/order$/, async (c, m, b) => {   // new order of the pages in a group (only positions change, no page is re-encrypted)
    const sc = chainOf('section', m[1]); guard(c, sc);
    const ids = (Array.isArray(b.ids) ? b.ids : []).map(Number), sid = sc.items[1].id;
    const recs = ids.map((id, i) => { const p = D.pages.get(id); return p && p.section_id === sid ? ['pages', { ...p, position: i + 1 }] : null; }).filter(Boolean);
    if (recs.length) await save(recs);
    return { ok: true };
  }],
  ['GET', /^\/pages\/(\d+)$/, (c, m) => getPage(c, m[1])],
  ['PUT', /^\/pages\/(\d+)$/, (c, m, b) => putPage(c, m[1], b)],
  ['DELETE', /^\/pages\/(\d+)$/, async (c, m) => { guard(c, chainOf('page', m[1])); await save([['pages', { ...D.pages.get(+m[1]), deleted_at: Date.now() }]]); return { ok: true }; }],   // goes to the recycle bin
  ['GET', /^\/trash$/, (c) => trashList(c)],
  ['POST', /^\/trash\/restore$/, (c, m, b) => trashRestore(b)],
  ['POST', /^\/trash\/purge$/, (c, m, b) => trashPurge(c, b)],
  ['POST', /^\/trash\/empty$/, (c) => trashEmpty(c)],
  ['POST', /^\/unlock$/, (c, m, b) => unlock(c, b)],
  ['PUT', /^\/lock$/, (c, m, b) => lock(c, b)],
  ['GET', /^\/notebooks\/(\d+)\/export$/, (c, m) => exportNotebook(m[1])],
  ['GET', /^\/notebooks\/(\d+)\/aad$/, (c, m) => ({ aad: D.notebooks.get(+m[1]).aad })],
  ['GET', /^\/history-pages$/, () => ({ pages: [...D.pages.values()].filter((p) => {
    const s = D.sections.get(p.section_id), n = s && D.notebooks.get(s.notebook_id);
    return n && !p.enc && !p.lock && !s.lock && !n.lock;
  }).map((p) => ({ id: p.id, aad: p.aad })) })],
  ['GET', /^\/notebooks\/(\d+)\/size$/, async (c, m) => {
    const secs = new Set([...D.sections.values()].filter((s) => s.notebook_id === +m[1]).map((s) => s.id));
    return { bytes: [...D.pages.values()].filter((p) => secs.has(p.section_id)).reduce((n, p) => n + (p.csize || 0), 0) };
  }],
  ['POST', /^\/import$/, (c, m, b) => importFile(c, b.file)],
];
let queue = Promise.resolve();   // one operation at a time, so multi-step changes can never interleave
function call(method, url, body, tokens) {
  const run = async () => {
    const [path, qs] = url.split('?'), q = new URLSearchParams(qs || '');
    if (method === 'GET' && path === '/search') return search(makeCtx(tokens), q.get('q'), q.get('tag'), { nb: q.get('nb'), sec: q.get('sec'), since: q.get('since') });
    for (const [mth, re, fn] of routes) { const m = re.exec(path); if (mth === method && m) return fn(makeCtx(tokens), m, body || {}); }
    throw new ApiError(404, 'Not found');
  };
  const p = queue.then(run, run); queue = p.catch(() => {}); return p;
}

window.Store = { init, call, ApiError };
})();
