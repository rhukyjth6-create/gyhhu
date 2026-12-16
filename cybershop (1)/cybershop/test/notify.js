// অর্ডারের SMS/ইমেইল ও পাসওয়ার্ড রিসেট পরীক্ষা (নকল SMS সার্ভার দিয়ে, আসল SMS যায় না)।  চালান: node test/notify.js
const http = require('http'), { spawn } = require('child_process'), path = require('path'), os = require('os'), fs = require('fs');
const PORT = 3996, SMSP = 4996, BASE = `http://localhost:${PORT}`;
const sms = [];
const mock = http.createServer((req, res) => { const u = new URL(req.url, 'http://x'); sms.push({ to: u.searchParams.get('to'), msg: u.searchParams.get('msg') }); res.end('OK'); }).listen(SMSP);
const db = path.join(os.tmpdir(), 'cs-notify-' + Date.now() + '.db');
let log = '';
const srv = spawn('node', ['server.js'], { cwd: path.join(__dirname, '..'), env: { ...process.env, PORT, DB_PATH: db, ADMIN_PASSWORD: 'testpass123', OWNER_EMAIL: 'owner@example.com', MAIL_TRANSPORT: 'json',
  SMS_PROVIDER: 'custom', SMS_URL: `http://localhost:${SMSP}/send?to={to}&msg={msg}` } });
srv.stdout.on('data', d => log += d); srv.stderr.on('data', d => log += d);
const jar = {};
const call = async (m, u, b) => { const r = await fetch(BASE + u, { method: m, headers: { ...(b ? { 'Content-Type': 'application/json' } : {}), ...(jar.c ? { Cookie: jar.c } : {}) }, body: b ? JSON.stringify(b) : undefined });
  const sc = r.headers.getSetCookie(); if (sc.length) jar.c = sc.map(c => c.split(';')[0]).join('; '); return { s: r.status, j: await r.json().catch(() => null) }; };
const wait = ms => new Promise(r => setTimeout(r, ms));
let fail = 0; const ok = (c, m) => { console.log((c ? '✓ ' : '✗ ') + m); if (!c) fail++; };
(async () => {
  await wait(1500);
  const phone = '019' + String(Date.now()).slice(-8);
  await call('POST', '/api/register', { n: 'রিসেট টেস্ট', p: phone, e: 'cust@example.com', w: 'oldpass1', d: 'ঢাকা', j: 'ঢাকা', t: 'ধানমন্ডি', h: 'বাড়ি ১' });
  const cfg = JSON.parse((await (await fetch(BASE + '/')).text()).match(/id="cfg">(.*?)<\/script>/s)[1].replace(/\\u003c/g, '<'));
  await call('POST', '/api/orders', { items: [{ id: cfg.p[0].id, q: 2 }], nm: 'রহিম', ph: phone, ad: 'ঢাকা' });
  await wait(600);
  const o = sms.find(x => /New order/.test(x.msg));
  ok(o && o.to === '8801973338207', 'নতুন অর্ডারে মালিকের নম্বরে (01973338207) SMS গেছে');
  ok(o && /Tk \d+/.test(o.msg) && o.msg.includes(phone), 'SMS-এ অর্ডার নম্বর, টাকা ও ক্রেতার ফোন আছে');
  ok(/নতুন অর্ডার #CS/.test(log) && /owner@example\.com/.test(log), 'মালিকের ইমেইলে অর্ডারের বিবরণ গেছে');
  sms.length = 0;
  await call('POST', '/api/logout', {}); jar.c = '';
  let r = await call('POST', '/api/password/forgot', { id: '01700000000' }); ok(r.s === 200 && sms.length === 0, 'অচেনা নম্বরে একই উত্তর, কিছু পাঠানো হয় না');
  r = await call('POST', '/api/password/forgot', { id: phone }); await wait(500);
  const c = sms.find(x => /reset code/.test(x.msg)); ok(r.s === 200 && c && c.to === '88' + phone, 'ক্রেতার ফোনে রিসেট কোড গেছে');
  const code = c.msg.match(/code: (\d{6})/)[1];
  ok(/cust@example\.com/.test(log) && log.includes(code), 'ক্রেতার ইমেইলেও কোড গেছে');
  r = await call('POST', '/api/password/reset', { id: phone, code: '000000', w: 'newpass1' }); ok(r.s === 400, 'ভুল কোডে রিসেট হয় না');
  r = await call('POST', '/api/password/reset', { id: phone, code, w: 'abc' }); ok(r.s === 400, 'ছোট পাসওয়ার্ড আটকানো');
  r = await call('POST', '/api/password/reset', { id: phone, code, w: 'newpass1' }); ok(r.s === 200 && r.j.u.p === phone, 'সঠিক কোডে পাসওয়ার্ড বদলে গেল ও লগইন হলো');
  r = await call('POST', '/api/password/reset', { id: phone, code, w: 'another1' }); ok(r.s === 400, 'একই কোড দ্বিতীয়বার চলে না');
  await call('POST', '/api/logout', {}); jar.c = '';
  r = await call('POST', '/api/login', { id: phone, w: 'oldpass1' }); ok(r.s === 401, 'পুরনো পাসওয়ার্ডে আর ঢোকা যায় না');
  r = await call('POST', '/api/login', { id: phone, w: 'newpass1' }); ok(r.s === 200, 'নতুন পাসওয়ার্ডে লগইন');
  r = await call('POST', '/api/password/forgot', { id: 'admin' }); ok(r.s === 200, 'অ্যাডমিনের জন্য কোনো রিসেট নেই (সাধারণ অজানা আইডির মতোই)');
  r = await call('POST', '/api/admin/login', { w: 'newpass1' }); ok(r.s === 401, 'ক্রেতার পাসওয়ার্ডে অ্যাডমিনে ঢোকা যায় না');
  console.log(fail ? `\n${fail}টি ব্যর্থ` : '\nসব টেস্ট পাস ✓');
  srv.kill(); mock.close(); try { fs.rmSync(db, { force: true }); } catch (e) {}
  process.exit(fail ? 1 : 0);
})();
