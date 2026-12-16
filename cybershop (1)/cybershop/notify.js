'use strict';
/**
 * ইমেইল ও SMS পাঠানো।  সব সেটিংস Environment Variable থেকে (.env.example দেখুন)।
 * কিছু সেট না থাকলে ওই মাধ্যমটা শুধু বন্ধ থাকে, সার্ভার ঠিকই চলে।
 */
const nodemailer = require('nodemailer');
const env = process.env;

const mailOn = () => !!(env.SMTP_HOST || env.MAIL_TRANSPORT === 'json');
const smsOn = () => !!(env.SMS_PROVIDER || '').trim();
const bd = n => { n = String(n).replace(/[^0-9]/g, ''); return n.startsWith('88') ? n : n.startsWith('0') ? '88' + n : n; };

let tp = null;
const transport = () => tp || (tp = env.MAIL_TRANSPORT === 'json'
  ? nodemailer.createTransport({ jsonTransport: true })
  : nodemailer.createTransport({
    host: env.SMTP_HOST, port: Number(env.SMTP_PORT) || 587, secure: Number(env.SMTP_PORT) === 465,
    auth: env.SMTP_USER ? { user: env.SMTP_USER, pass: env.SMTP_PASS } : undefined
  }));

async function sendMail(to, subject, text) {
  if (!to || !mailOn()) return false;
  const info = await transport().sendMail({ from: env.MAIL_FROM || env.SMTP_USER || 'no-reply@localhost', to, subject, text });
  if (env.MAIL_TRANSPORT === 'json') console.log('[mail]', info.message);
  return true;
}

async function sendSms(to, msg) {
  const p = (env.SMS_PROVIDER || '').toLowerCase().trim();
  if (!p || !to) return false;
  if (p === 'console') { console.log(`[SMS → ${to}] ${msg}`); return true; }
  const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 10000);
  try {
    let r;
    if (p === 'custom') {
      if (!env.SMS_URL) throw new Error('SMS_URL দেওয়া নেই');
      const url = env.SMS_URL.replace(/\{to0\}/g, encodeURIComponent(String(to))).replace(/\{to\}/g, encodeURIComponent(bd(to))).replace(/\{msg\}/g, encodeURIComponent(msg));
      r = await fetch(url, { method: env.SMS_METHOD || 'GET', signal: ctl.signal });
    } else if (p === 'twilio') {
      const sid = env.TWILIO_SID;
      r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
        method: 'POST', signal: ctl.signal,
        headers: { Authorization: 'Basic ' + Buffer.from(sid + ':' + env.TWILIO_TOKEN).toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ To: '+' + bd(to), From: env.TWILIO_FROM || '', Body: msg })
      });
    } else throw new Error('অজানা SMS_PROVIDER: ' + p);
    if (!r.ok) throw new Error('SMS গেটওয়ে ' + r.status);
    return true;
  } finally { clearTimeout(t); }
}

/* নতুন অর্ডার → মালিকের কাছে SMS ও ইমেইল */
function notifyOrder(o, to = {}) {
  const phone = to.s, email = to.m;
  const qty = o.it.reduce((a, i) => a + i.q, 0);
  const sms = `New order ${o.id}: Tk ${o.t}, ${qty} item(s). ${o.nm} ${o.ph}. Open the admin panel to confirm.`;
  const lines = o.it.map(i => `- ${i.n} × ${i.q} = ৳${i.p * i.q}`).join('\n');
  const text = `নতুন অর্ডার #${o.id}\n\nক্রেতা: ${o.nm}\nমোবাইল: ${o.ph}\nঠিকানা: ${o.ad}\n\n${lines}\n\nডেলিভারি চার্জ: ৳${o.dl}\nমোট: ৳${o.t}\nপেমেন্ট: ক্যাশ অন ডেলিভারি\n\nঅ্যাডমিন সাইটে ঢুকে অর্ডারটি কনফার্ম করুন।`;
  return Promise.allSettled([sendSms(phone, sms), sendMail(email, `নতুন অর্ডার #${o.id} — ৳${o.t}`, text)])
    .then(rs => rs.forEach((r, i) => { if (r.status === 'rejected') console.error(`অর্ডার নোটিফিকেশন (${i ? 'ইমেইল' : 'SMS'}) পাঠানো যায়নি:`, r.reason && r.reason.message); }));
}

module.exports = { sendMail, sendSms, notifyOrder, mailOn, smsOn };
