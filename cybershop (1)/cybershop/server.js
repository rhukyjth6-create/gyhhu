'use strict';
/**
 * CyberShop সার্ভার
 *  - কাস্টমার সাইট:  /
 *  - অ্যাডমিন সাইট:  /admin
 *  - API:            /api/...
 * ডেটা থাকে SQLite ফাইলে (DB_PATH)।
 */
const express = require('express');
const { DatabaseSync } = require('node:sqlite'); // Node 22.13+ এ বিল্ট-ইন, আলাদা কিছু ইনস্টল লাগে না
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const { sendMail, sendSms, notifyOrder, mailOn, smsOn } = require('./notify');

const PORT = Number(process.env.PORT) || 3000;
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'data', 'shop.db');
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
if (ADMIN_PASSWORD.length < 8) {
  console.error('ত্রুটি: ADMIN_PASSWORD সেট করুন (কমপক্ষে ৮ অক্ষর)। .env.example দেখুন।');
  process.exit(1);
}

fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL');
const tx = fn => (...a) => { db.exec('BEGIN'); try { const r = fn(...a); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } };
db.exec(`
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, name TEXT NOT NULL, phone TEXT UNIQUE NOT NULL, email TEXT NOT NULL DEFAULT '', pass TEXT NOT NULL,
  d TEXT, j TEXT, t TEXT, a TEXT, h TEXT, z TEXT, l TEXT, k TEXT, created INTEGER);
CREATE UNIQUE INDEX IF NOT EXISTS users_email ON users(email) WHERE email <> '';
CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, kind TEXT NOT NULL, uid INTEGER, exp INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS products(id INTEGER PRIMARY KEY, n TEXT, b TEXT, c TEXT, p REAL, o REAL, r REAL, rc INTEGER, sd INTEGER, e TEXT, img TEXT, pos INTEGER);
CREATE TABLE IF NOT EXISTS media(id TEXT PRIMARY KEY, mime TEXT, data BLOB);
CREATE TABLE IF NOT EXISTS kv(k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE IF NOT EXISTS orders(id TEXT PRIMARY KEY, uid INTEGER, nm TEXT, ph TEXT, ad TEXT, it TEXT, t REAL, dl REAL, st INTEGER, h TEXT, rv INTEGER, rf INTEGER, at INTEGER);
CREATE INDEX IF NOT EXISTS orders_uid ON orders(uid);
CREATE TABLE IF NOT EXISTS resets(uid INTEGER PRIMARY KEY, h TEXT, exp INTEGER, tries INTEGER, sent INTEGER);
CREATE TABLE IF NOT EXISTS msgs(id INTEGER PRIMARY KEY, uid INTEGER, f TEXT, t TEXT, at INTEGER);
CREATE INDEX IF NOT EXISTS msgs_uid ON msgs(uid);
`);

/* ---------- প্রথমবার চালালে নমুনা ডেটা ---------- */
if (!db.prepare('SELECT 1 FROM kv WHERE k=?').get('cfg')) {
  const seed = JSON.parse(fs.readFileSync(path.join(__dirname, 'seed.json'), 'utf8'));
  const ins = db.prepare('INSERT INTO products(n,b,c,p,o,r,rc,sd,e,img,pos) VALUES(?,?,?,?,?,?,?,?,?,?,?)');
  const fromFile = rel => { // seed-media/ ফোল্ডারের ছবি ডেটাবেসে তোলে
    const f = rel && path.join(__dirname, rel);
    if (!f || !fs.existsSync(f)) return '';
    const id = crypto.randomBytes(12).toString('hex');
    db.prepare('INSERT INTO media VALUES(?,?,?)').run(id, 'image/jpeg', fs.readFileSync(f));
    return '/media/' + id;
  };
  tx(() => {
    seed.p.forEach((x, i) => ins.run(x.n, x.b, x.c, x.p, x.o, x.r, x.rc || 0, x.sd || 0, x.e, fromFile(x.img), i));
    seed.s.forEach(x => { x.img = fromFile(x.img) || undefined; });
    const { p, ...cfg } = seed;
    db.prepare('INSERT INTO kv VALUES(?,?)').run('cfg', JSON.stringify(cfg));
  })();
}

if (!db.prepare('SELECT 1 FROM kv WHERE k=?').get('notify')) {
  db.prepare('INSERT INTO kv VALUES(?,?)').run('notify', JSON.stringify({ m: process.env.OWNER_EMAIL || '', s: process.env.OWNER_PHONE || '01973338207' }));
}
const notifyGet = () => JSON.parse(db.prepare('SELECT v FROM kv WHERE k=?').get('notify').v);

/* ---------- ছোট সহায়ক ফাংশন ---------- */
const now = () => Date.now();
const str = (v, max) => String(v == null ? '' : v).trim().slice(0, max);
const num = (v, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d);
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const PHONE = /^01[3-9][0-9]{8}$/;
const sha = s => crypto.createHash('sha256').update(String(s)).digest();
const same = (a, b) => crypto.timingSafeEqual(sha(a), sha(b));
const bad = (res, m, c = 400) => res.status(c).json({ error: m });
const cfgGet = () => JSON.parse(db.prepare('SELECT v FROM kv WHERE k=?').get('cfg').v);

const hits = new Map();
const limited = (key, max, ms) => {
  const t = now(), h = hits.get(key);
  if (!h || h.r < t) { hits.set(key, { n: 1, r: t + ms }); return false; }
  return ++h.n > max;
};
setInterval(() => {
  const t = now();
  for (const [k, v] of hits) if (v.r < t) hits.delete(k);
  db.prepare('DELETE FROM sessions WHERE exp<?').run(t);
}, 3600e3).unref();

const cookies = req => Object.fromEntries((req.headers.cookie || '').split(';').map(s => s.trim()).filter(Boolean)
  .map(s => { const i = s.indexOf('='); return [s.slice(0, i), decodeURIComponent(s.slice(i + 1))]; }));
const startSession = (req, res, kind, uid, days) => {
  const token = crypto.randomBytes(32).toString('hex');
  db.prepare('INSERT INTO sessions VALUES(?,?,?,?)').run(token, kind, uid || 0, now() + days * 864e5);
  res.cookie(kind === 'a' ? 'asid' : 'sid', token, { httpOnly: true, sameSite: 'lax', secure: req.secure, maxAge: days * 864e5, path: '/' });
};
const endSession = (req, res, kind) => {
  const name = kind === 'a' ? 'asid' : 'sid', t = cookies(req)[name];
  if (t) db.prepare('DELETE FROM sessions WHERE token=?').run(t);
  res.clearCookie(name, { path: '/' });
};
const sess = (req, kind) => {
  const t = cookies(req)[kind === 'a' ? 'asid' : 'sid'];
  return t ? db.prepare('SELECT * FROM sessions WHERE token=? AND kind=? AND exp>?').get(t, kind, now()) : null;
};

/* ---------- ডেটা → ব্রাউজারের ফরম্যাট ---------- */
const userOut = r => r && ({ n: r.name, p: r.phone, e: r.email || '', d: r.d || '', j: r.j || '', t: r.t || '', a: r.a || '', h: r.h || '', z: r.z || '', l: r.l || '', k: r.k || 'বাসা' });
const orderOut = (r, phone) => ({ id: r.id, u: phone, nm: r.nm, ph: r.ph, ad: r.ad, it: JSON.parse(r.it), t: r.t, dl: r.dl, st: r.st, h: JSON.parse(r.h), rv: r.rv || undefined, rf: r.rf ? 1 : undefined, at: r.at });
const productsOut = () => db.prepare('SELECT id,n,b,c,p,o,r,rc,sd,e,img FROM products ORDER BY pos,id').all().map(x => ({ ...x, img: x.img || undefined }));
const shopCfg = () => ({ p: productsOut(), ...cfgGet() });
const myOrders = u => db.prepare('SELECT * FROM orders WHERE uid=? ORDER BY at DESC').all(u.id).map(r => orderOut(r, u.phone));
const myChat = uid => db.prepare('SELECT f,t,at FROM msgs WHERE uid=? ORDER BY id DESC LIMIT 100').all(uid).reverse().map(m => ({ r: m.f === 'u' ? 'u' : 'b', t: m.t, at: m.at }));
const state = u => ({ u: userOut(u), o: myOrders(u), c: myChat(u.id) });

/* ---------- অ্যাপ ---------- */
const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'same-origin',
    'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'"
  });
  next();
});
app.use(express.json({ limit: '200kb' }));

const needUser = (req, res, next) => {
  const s = sess(req, 'u'), u = s && db.prepare('SELECT * FROM users WHERE id=?').get(s.uid);
  if (!u) return bad(res, 'আগে লগইন করুন', 401);
  req.user = u; next();
};
const needAdmin = (req, res, next) => (sess(req, 'a') ? next() : bad(res, 'অ্যাডমিন লগইন দরকার', 401));

/* ---------- পাতা ---------- */
const shopHtml = fs.readFileSync(path.join(__dirname, 'public', 'shop', 'index.html'), 'utf8');
app.get('/', (req, res) => {
  res.set('Cache-Control', 'no-cache').type('html')
    .send(shopHtml.replace('__CFG__', () => JSON.stringify(shopCfg()).replace(/</g, '\\u003c')));
});
// অ্যাডমিন সাইটের ঠিকানা (ডিফল্ট /admin)। ADMIN_PATH=গোপন-নাম দিলে সেটাই হবে, যেমন /panel-x7k2
const ADMIN_PATH = '/' + (process.env.ADMIN_PATH || 'admin').replace(/^\/+|\/+$/g, '');
if (!/^\/[A-Za-z0-9_-]+$/.test(ADMIN_PATH)) { console.error('ত্রুটি: ADMIN_PATH-এ শুধু ইংরেজি অক্ষর, সংখ্যা, - বা _ দিন।'); process.exit(1); }
app.use(ADMIN_PATH, (req, res, next) => { res.set('X-Robots-Tag', 'noindex, nofollow'); next(); },
  express.static(path.join(__dirname, 'public', 'admin'), { index: 'index.html', maxAge: 0 }));
app.get('/media/:id', (req, res) => {
  const m = /^[a-f0-9]{24}$/.test(req.params.id) && db.prepare('SELECT mime,data FROM media WHERE id=?').get(req.params.id);
  if (!m) return res.status(404).end();
  res.set({ 'Content-Type': m.mime, 'Cache-Control': 'public, max-age=31536000, immutable' }).send(Buffer.from(m.data));
});
app.get('/favicon.ico', (req, res) => res.status(204).end());

/* ---------- কাস্টমার API ---------- */
const FIELDS = { n: ['name', 80], p: ['phone', 20], e: ['email', 120], d: ['d', 40], j: ['j', 40], t: ['t', 60], a: ['a', 80], h: ['h', 200], z: ['z', 10], l: ['l', 120], k: ['k', 10] };

app.post('/api/register', (req, res) => {
  const b = req.body || {}, u = {};
  for (const k in FIELDS) u[FIELDS[k][0]] = str(b[k], FIELDS[k][1]);
  u.email = u.email.toLowerCase();
  const pw = String(b.w || '');
  if (limited('reg:' + req.ip, 20, 3600e3)) return bad(res, 'অনেকবার চেষ্টা হয়েছে, পরে আবার চেষ্টা করুন', 429);
  if (!u.name || !u.phone || !u.d || !u.j || !u.t || !u.h) return bad(res, '* চিহ্নিত ঘরগুলো পূরণ করুন');
  if (!PHONE.test(u.phone)) return bad(res, 'সঠিক মোবাইল নম্বর দিন (যেমন 01712345678)');
  if (u.email && !EMAIL.test(u.email)) return bad(res, 'সঠিক ইমেইল দিন');
  if (pw.length < 6 || pw.length > 100) return bad(res, 'পাসওয়ার্ড কমপক্ষে ৬ অক্ষরের হতে হবে');
  if (db.prepare("SELECT 1 FROM users WHERE phone=? OR (email<>'' AND email=?)").get(u.phone, u.email)) return bad(res, 'এই মোবাইল বা ইমেইল দিয়ে আগেই অ্যাকাউন্ট আছে', 409);
  u.k = u.k === 'অফিস' ? 'অফিস' : 'বাসা';
  const r = db.prepare('INSERT INTO users(name,phone,email,pass,d,j,t,a,h,z,l,k,created) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(u.name, u.phone, u.email, bcrypt.hashSync(pw, 10), u.d, u.j, u.t, u.a, u.h, u.z, u.l, u.k, now());
  startSession(req, res, 'u', Number(r.lastInsertRowid), 30);
  res.json(state(db.prepare('SELECT * FROM users WHERE id=?').get(Number(r.lastInsertRowid))));
});

app.post('/api/login', (req, res) => {
  const id = str(req.body && req.body.id, 120).toLowerCase(), pw = String((req.body && req.body.w) || '');
  if (limited('login:' + req.ip + id, 8, 15 * 60e3)) return bad(res, 'অনেকবার ভুল হয়েছে, ১৫ মিনিট পরে চেষ্টা করুন', 429);
  const u = db.prepare('SELECT * FROM users WHERE phone=? OR (email<>\'\' AND email=?)').get(id, id);
  if (!u || !bcrypt.compareSync(pw, u.pass)) return bad(res, 'মোবাইল/ইমেইল বা পাসওয়ার্ড সঠিক নয়', 401);
  startSession(req, res, 'u', u.id, 30);
  res.json(state(u));
});
app.post('/api/logout', (req, res) => { endSession(req, res, 'u'); res.json({ ok: 1 }); });
app.get('/api/me', (req, res) => {
  const s = sess(req, 'u'), u = s && db.prepare('SELECT * FROM users WHERE id=?').get(s.uid);
  res.json(u ? state(u) : { u: null });
});
app.put('/api/me', needUser, (req, res) => {
  const b = req.body || {}, set = {};
  for (const k in FIELDS) if (b[k] !== undefined) set[FIELDS[k][0]] = str(b[k], FIELDS[k][1]);
  if (set.email !== undefined) set.email = set.email.toLowerCase();
  if (set.name === '' || set.phone === '' || set.d === '' || set.j === '' || set.t === '' || set.h === '') return bad(res, '* চিহ্নিত ঘরগুলো পূরণ করুন');
  if (set.phone !== undefined && !PHONE.test(set.phone)) return bad(res, 'সঠিক মোবাইল নম্বর দিন');
  if (set.email && !EMAIL.test(set.email)) return bad(res, 'সঠিক ইমেইল দিন');
  if (set.k !== undefined) set.k = set.k === 'অফিস' ? 'অফিস' : 'বাসা';
  const dup = db.prepare("SELECT 1 FROM users WHERE id<>? AND (phone=? OR (email<>'' AND email=?))").get(req.user.id, set.phone || req.user.phone, set.email || '');
  if (dup) return bad(res, 'এই মোবাইল বা ইমেইল অন্য অ্যাকাউন্টে আছে', 409);
  const keys = Object.keys(set);
  if (keys.length) db.prepare(`UPDATE users SET ${keys.map(k => k + '=?').join(',')} WHERE id=?`).run(...keys.map(k => set[k]), req.user.id);
  res.json({ u: userOut(db.prepare('SELECT * FROM users WHERE id=?').get(req.user.id)) });
});

const newOrderId = () => { for (;;) { const id = 'CS' + (1000000 + crypto.randomInt(9000000)); if (!db.prepare('SELECT 1 FROM orders WHERE id=?').get(id)) return id; } };
app.post('/api/orders', needUser, (req, res) => {
  const b = req.body || {}, items = Array.isArray(b.items) ? b.items.slice(0, 50) : [];
  const nm = str(b.nm, 80), ph = str(b.ph, 20), ad = str(b.ad, 300);
  if (!nm || !ph || !ad || !items.length) return bad(res, 'অর্ডারের তথ্য অসম্পূর্ণ');
  if (limited('ord:' + req.user.id, 30, 3600e3)) return bad(res, 'অনেক অর্ডার, পরে চেষ্টা করুন', 429);
  const get = db.prepare('SELECT * FROM products WHERE id=?'), it = [];
  let sub = 0, qty = 0;
  for (const x of items) {
    const p = get.get(Math.floor(num(x.id))), q = Math.floor(num(x.q));
    if (!p || !(q >= 1 && q <= 99)) return bad(res, 'কার্টের কোনো পণ্য পাওয়া যায়নি, পেজ রিফ্রেশ করুন');
    it.push({ id: p.id, n: p.n, q, p: p.p, e: p.e, b: p.b }); sub += p.p * q; qty += q;
  }
  const D = cfgGet().dl || {};
  const dl = D.f > 0 && qty >= D.f ? 0 : num(req.user.j === 'ঢাকা' ? D.a : D.b);
  const at = now(), oid = newOrderId();
  db.prepare('INSERT INTO orders VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').run(oid, req.user.id, nm, ph, ad, JSON.stringify(it), sub + dl, dl, 0, JSON.stringify([at]), 0, 0, at);
  notifyOrder({ id: oid, nm, ph, ad, it, t: sub + dl, dl }, notifyGet()).catch(e => console.error('নোটিফিকেশন ত্রুটি:', e.message));
  res.json({ o: myOrders(req.user) });
});
const own = (req, res) => {
  const o = db.prepare('SELECT * FROM orders WHERE id=? AND uid=?').get(String(req.params.id), req.user.id);
  if (!o) bad(res, 'অর্ডার পাওয়া যায়নি', 404);
  return o;
};
app.post('/api/orders/:id/cancel', needUser, (req, res) => {
  const o = own(req, res); if (!o) return;
  if (o.st !== 0 && o.st !== 1) return bad(res, 'এই অবস্থায় অর্ডার বাতিল করা যাবে না');
  db.prepare('UPDATE orders SET st=-1 WHERE id=?').run(o.id);
  res.json({ o: myOrders(req.user) });
});
app.post('/api/orders/:id/refund', needUser, (req, res) => {
  const o = own(req, res); if (!o) return;
  if (o.st !== 2) return bad(res, 'এই অবস্থায় রিফান্ডের অনুরোধ করা যাবে না');
  db.prepare('UPDATE orders SET rf=1 WHERE id=?').run(o.id);
  res.json({ o: myOrders(req.user) });
});
app.post('/api/orders/:id/review', needUser, (req, res) => {
  const o = own(req, res); if (!o) return;
  const n = Math.floor(num(req.body && req.body.n));
  if (o.st !== 3 || o.rv || !(n >= 1 && n <= 5)) return bad(res, 'রিভিউ দেওয়া যাবে না');
  tx(() => {
    db.prepare('UPDATE orders SET rv=? WHERE id=?').run(n, o.id);
    for (const i of JSON.parse(o.it)) {
      const p = db.prepare('SELECT r,rc FROM products WHERE id=?').get(i.id);
      if (p) db.prepare('UPDATE products SET r=?, rc=? WHERE id=?').run(Math.round(((p.r * p.rc + n) / (p.rc + 1)) * 10) / 10, p.rc + 1, i.id);
    }
  })();
  res.json({ o: myOrders(req.user) });
});

/* ---------- পাসওয়ার্ড রিসেট (শুধু ক্রেতাদের জন্য; অ্যাডমিনের পাসওয়ার্ড ADMIN_PASSWORD থেকে) ---------- */
const findUser = id => db.prepare("SELECT * FROM users WHERE phone=? OR (email<>'' AND email=?)").get(id, id);
const codeHash = (uid, code) => crypto.createHash('sha256').update(`${uid}:${code}:${ADMIN_PASSWORD}`).digest('hex');
app.post('/api/password/forgot', async (req, res) => {
  const id = str(req.body && req.body.id, 120).toLowerCase();
  if (!id) return bad(res, 'মোবাইল নম্বর বা ইমেইল দিন');
  if (limited('fg-ip:' + req.ip, 10, 3600e3) || limited('fg:' + id, 3, 3600e3)) return bad(res, 'অনেকবার চেষ্টা হয়েছে, এক ঘণ্টা পরে আবার চেষ্টা করুন', 429);
  if (!smsOn() && !mailOn()) return bad(res, 'পাসওয়ার্ড রিসেট এখন চালু নেই। হোয়াটসঅ্যাপে আমাদের জানান।', 503);
  const u = findUser(id), old = u && db.prepare('SELECT sent FROM resets WHERE uid=?').get(u.id);
  if (u && !(old && now() - old.sent < 60e3)) {
    const code = String(crypto.randomInt(100000, 1000000));
    db.prepare('INSERT OR REPLACE INTO resets VALUES(?,?,?,?,?)').run(u.id, codeHash(u.id, code), now() + 10 * 60e3, 0, now());
    const rs = await Promise.allSettled([
      sendSms(u.phone, `CyberShop password reset code: ${code} (valid for 10 minutes). Do not share this code.`),
      u.email ? sendMail(u.email, 'CyberShop পাসওয়ার্ড রিসেট কোড', `আপনার কোড: ${code}\nকোডটি ১০ মিনিট চলবে। এটা কাউকে দেবেন না।`) : false
    ]);
    rs.forEach(r => { if (r.status === 'rejected') console.error('রিসেট কোড পাঠানো যায়নি:', r.reason && r.reason.message); });
  }
  res.json({ ok: 1 }); // অ্যাকাউন্ট আছে কিনা বোঝা যায় না, তাই সবসময় একই উত্তর
});
app.post('/api/password/reset', (req, res) => {
  const b = req.body || {}, id = str(b.id, 120).toLowerCase(), code = str(b.code, 10), pw = String(b.w || '');
  if (limited('rs:' + req.ip, 20, 3600e3)) return bad(res, 'অনেকবার চেষ্টা হয়েছে, পরে আবার চেষ্টা করুন', 429);
  if (pw.length < 6 || pw.length > 100) return bad(res, 'পাসওয়ার্ড কমপক্ষে ৬ অক্ষরের হতে হবে');
  const u = findUser(id), r = u && db.prepare('SELECT * FROM resets WHERE uid=?').get(u.id);
  const fail = () => bad(res, 'কোড সঠিক নয় বা মেয়াদ শেষ হয়েছে');
  if (!r || r.exp < now() || r.tries >= 5) return fail();
  if (!same(codeHash(u.id, code), r.h)) { db.prepare('UPDATE resets SET tries=tries+1 WHERE uid=?').run(u.id); return fail(); }
  tx(() => {
    db.prepare('UPDATE users SET pass=? WHERE id=?').run(bcrypt.hashSync(pw, 10), u.id);
    db.prepare('DELETE FROM resets WHERE uid=?').run(u.id);
    db.prepare("DELETE FROM sessions WHERE kind='u' AND uid=?").run(u.id);
  })();
  startSession(req, res, 'u', u.id, 30);
  res.json(state(db.prepare('SELECT * FROM users WHERE id=?').get(u.id)));
});

app.get('/api/chat', needUser, (req, res) => res.json({ c: myChat(req.user.id) }));
app.post('/api/chat', needUser, (req, res) => {
  const t = str(req.body && req.body.t, 1000);
  if (!t) return bad(res, 'মেসেজ লিখুন');
  if (limited('chat:' + req.user.id, 60, 3600e3)) return bad(res, 'অনেক মেসেজ পাঠানো হয়েছে, একটু পরে চেষ্টা করুন', 429);
  db.prepare('INSERT INTO msgs(uid,f,t,at) VALUES(?,?,?,?)').run(req.user.id, 'u', t, now());
  res.json({ c: myChat(req.user.id) });
});

/* ---------- অ্যাডমিন API ---------- */
app.post('/api/admin/login', (req, res) => {
  if (limited('adm:' + req.ip, 8, 15 * 60e3)) return bad(res, 'অনেকবার ভুল হয়েছে, ১৫ মিনিট পরে চেষ্টা করুন', 429);
  if (!same(String((req.body && req.body.w) || ''), ADMIN_PASSWORD)) return bad(res, 'পাসওয়ার্ড সঠিক নয়', 401);
  startSession(req, res, 'a', 0, 0.5);
  res.json({ ok: 1 });
});
app.post('/api/admin/logout', (req, res) => { endSession(req, res, 'a'); res.json({ ok: 1 }); });
app.get('/api/admin/me', (req, res) => res.json({ ok: !!sess(req, 'a') }));

app.get('/api/admin/all', needAdmin, (req, res) => {
  const orders = db.prepare('SELECT o.*, u.phone AS up FROM orders o LEFT JOIN users u ON u.id=o.uid ORDER BY o.at DESC LIMIT 2000').all().map(r => orderOut(r, r.up));
  res.json({ orders, products: productsOut(), cfg: cfgGet(), notify: notifyGet(), channels: { mail: mailOn(), sms: smsOn() }, customers: db.prepare('SELECT COUNT(*) c FROM users').get().c });
});
app.put('/api/admin/orders/:id', needAdmin, (req, res) => {
  const o = db.prepare('SELECT * FROM orders WHERE id=?').get(String(req.params.id)), st = Math.floor(num(req.body && req.body.st, 99));
  if (!o) return bad(res, 'অর্ডার পাওয়া যায়নি', 404);
  if (!(st >= -1 && st <= 3)) return bad(res, 'স্ট্যাটাস সঠিক নয়');
  const h = JSON.parse(o.h); if (st >= 0) h[st] = now();
  tx(() => {
    const adj = sign => { for (const i of JSON.parse(o.it)) db.prepare('UPDATE products SET sd=MAX(0,sd+?) WHERE id=?').run(sign * i.q, i.id); };
    if (o.st !== 3 && st === 3) adj(1);
    if (o.st === 3 && st !== 3) adj(-1);
    db.prepare('UPDATE orders SET st=?, h=? WHERE id=?').run(st, JSON.stringify(h), o.id);
  })();
  res.json({ ok: 1 });
});

const prod = b => {
  const x = { n: str(b.n, 160), b: str(b.b, 60), c: str(b.c, 60), p: num(b.p), o: num(b.o), r: Math.min(5, Math.max(0, num(b.r, 4.5))), rc: Math.max(0, Math.floor(num(b.rc))), sd: Math.max(0, Math.floor(num(b.sd))), e: str(b.e, 8), img: str(b.img, 60) };
  if (!x.n || !(x.p > 0)) return null;
  if (!(x.o > 0)) x.o = x.p;
  if (x.img && !/^\/media\/[a-f0-9]{24}$/.test(x.img)) x.img = '';
  return x;
};
app.post('/api/admin/products', needAdmin, (req, res) => {
  const x = prod(req.body || {}); if (!x) return bad(res, 'পণ্যের নাম ও দাম (০-র বেশি) দিন');
  const pos = db.prepare('SELECT COALESCE(MIN(pos),0)-1 m FROM products').get().m;
  const r = db.prepare('INSERT INTO products(n,b,c,p,o,r,rc,sd,e,img,pos) VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(x.n, x.b, x.c, x.p, x.o, x.r, x.rc, x.sd, x.e, x.img, pos);
  res.json({ id: Number(r.lastInsertRowid) });
});
app.put('/api/admin/products/:id', needAdmin, (req, res) => {
  const x = prod(req.body || {}); if (!x) return bad(res, 'পণ্যের নাম ও দাম (০-র বেশি) দিন');
  const r = db.prepare('UPDATE products SET n=?,b=?,c=?,p=?,o=?,r=?,rc=?,sd=?,e=?,img=? WHERE id=?').run(x.n, x.b, x.c, x.p, x.o, x.r, x.rc, x.sd, x.e, x.img, Number(req.params.id));
  r.changes ? res.json({ ok: 1 }) : bad(res, 'পণ্য পাওয়া যায়নি', 404);
});
app.delete('/api/admin/products/:id', needAdmin, (req, res) => { db.prepare('DELETE FROM products WHERE id=?').run(Number(req.params.id)); res.json({ ok: 1 }); });

const GRAD = ['সবুজ', 'কমলা', 'বেগুনি', 'নীল', 'লাল'];
const mediaUrl = v => (/^\/media\/[a-f0-9]{24}$/.test(String(v || '')) ? String(v) : '');
app.put('/api/admin/config', needAdmin, (req, res) => {
  const b = req.body || {}, D = b.dl || {}, C = b.ct || {};
  const cfg = {
    s: (Array.isArray(b.s) ? b.s : []).slice(0, 8).map(x => ({ t: str(x.t, 80), h: str(x.h, 120), p: str(x.p, 200), g: GRAD.includes(x.g) ? x.g : 'সবুজ', k: str(x.k, 40), img: mediaUrl(x.img) || undefined })),
    dl: { a: Math.max(0, num(D.a)), b: Math.max(0, num(D.b)), f: Math.max(0, Math.floor(num(D.f))), da: str(D.da, 40), db: str(D.db, 40) },
    top: str(b.top, 200), wa: str(b.wa, 20), ct: { m: str(C.m, 120), p: str(C.p, 30), a: str(C.a, 200) }
  };
  if (!cfg.s.length) return bad(res, 'কমপক্ষে একটি ব্যানার স্লাইড রাখুন');
  db.prepare('UPDATE kv SET v=? WHERE k=?').run(JSON.stringify(cfg), 'cfg');
  res.json({ ok: 1 });
});

app.put('/api/admin/notify', needAdmin, (req, res) => {
  const m = str(req.body && req.body.m, 120).toLowerCase(), sp = str(req.body && req.body.s, 20);
  if (m && !EMAIL.test(m)) return bad(res, 'সঠিক ইমেইল দিন');
  if (sp && !PHONE.test(sp)) return bad(res, 'SMS-এর জন্য সঠিক মোবাইল নম্বর দিন (যেমন 01712345678)');
  db.prepare('UPDATE kv SET v=? WHERE k=?').run(JSON.stringify({ m, s: sp }), 'notify');
  res.json({ ok: 1 });
});
app.post('/api/admin/notify/test', needAdmin, async (req, res) => {
  const n = notifyGet(), out = { mail: 'নেই', sms: 'নেই' };
  const run = async (to, ok, fn) => { if (!to) return 'নম্বর/ইমেইল দেওয়া নেই'; if (!ok) return 'সার্ভারে সেটআপ করা নেই'; try { return (await fn()) ? 'পাঠানো হয়েছে ✓' : 'পাঠানো যায়নি'; } catch (e) { return 'ব্যর্থ: ' + e.message; } };
  out.mail = await run(n.m, mailOn(), () => sendMail(n.m, 'CyberShop টেস্ট', 'এটা CyberShop-এর টেস্ট বার্তা। নতুন অর্ডারের ইমেইল এখানেই আসবে।'));
  out.sms = await run(n.s, smsOn(), () => sendSms(n.s, 'CyberShop test: new order SMS will come to this number.'));
  res.json(out);
});

const MAGIC = [['image/jpeg', b => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff], ['image/png', b => b.slice(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))],
  ['image/gif', b => b.slice(0, 3).toString() === 'GIF'], ['image/webp', b => b.slice(0, 4).toString() === 'RIFF' && b.slice(8, 12).toString() === 'WEBP']];
app.post('/api/admin/upload', needAdmin, express.raw({ type: ['image/jpeg', 'image/png', 'image/gif', 'image/webp'], limit: '6mb' }), (req, res) => {
  const b = req.body, m = Buffer.isBuffer(b) && b.length > 12 && MAGIC.find(([, f]) => f(b));
  if (!m) return bad(res, 'শুধু JPG, PNG, WEBP বা GIF ছবি দেওয়া যাবে (৬ MB পর্যন্ত)');
  const id = crypto.randomBytes(12).toString('hex');
  db.prepare('INSERT INTO media VALUES(?,?,?)').run(id, m[0], b);
  res.json({ url: '/media/' + id });
});

app.get('/api/admin/chats', needAdmin, (req, res) => {
  const rows = db.prepare(`SELECT m.uid, u.name, u.phone, MAX(m.id) lid, MAX(m.at) at FROM msgs m JOIN users u ON u.id=m.uid GROUP BY m.uid ORDER BY lid DESC`).all();
  res.json(rows.map(r => { const l = db.prepare('SELECT f,t FROM msgs WHERE id=?').get(r.lid); return { uid: r.uid, name: r.name, phone: r.phone, at: r.at, last: l.t, unread: l.f === 'u' }; }));
});
app.get('/api/admin/chats/:uid', needAdmin, (req, res) => res.json(db.prepare('SELECT f,t,at FROM msgs WHERE uid=? ORDER BY id DESC LIMIT 200').all(Number(req.params.uid)).reverse()));
app.post('/api/admin/chats/:uid', needAdmin, (req, res) => {
  const t = str(req.body && req.body.t, 1000), uid = Number(req.params.uid);
  if (!t || !db.prepare('SELECT 1 FROM users WHERE id=?').get(uid)) return bad(res, 'মেসেজ পাঠানো যায়নি');
  db.prepare('INSERT INTO msgs(uid,f,t,at) VALUES(?,?,?,?)').run(uid, 'a', t, now());
  res.json({ ok: 1 });
});

app.use('/api', (req, res) => bad(res, 'পাওয়া যায়নি', 404));
app.use((err, req, res, next) => {
  console.error(err);
  if (err && err.type === 'entity.too.large') return bad(res, 'ফাইল বা তথ্য অনেক বড়', 413);
  if (err && err.type === 'entity.parse.failed') return bad(res, 'ভুল অনুরোধ');
  bad(res, 'সার্ভারে সমস্যা হয়েছে', 500);
});

app.listen(PORT, () => {
  console.log(`CyberShop চালু হয়েছে: http://localhost:${PORT}   (অ্যাডমিন: ${ADMIN_PATH})`);
  console.log(`নতুন অর্ডারের খবর → SMS: ${smsOn() ? (process.env.OWNER_PHONE || '01973338207') : 'বন্ধ (SMS_PROVIDER সেট নেই)'} | ইমেইল: ${mailOn() && process.env.OWNER_EMAIL ? process.env.OWNER_EMAIL : 'বন্ধ (SMTP/OWNER_EMAIL সেট নেই)'}`);
  console.log(`ক্রেতার পাসওয়ার্ড রিসেট: ${smsOn() || mailOn() ? 'চালু' : 'বন্ধ (SMS বা ইমেইল সেট করলে চালু হবে)'}`);
});
