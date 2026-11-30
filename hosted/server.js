// Hosted booking browser for bpgc.golfez.in.
// One headless Chromium stays signed in all day. A private daily link shows its
// screen so the player can sign in and, at 8:30 PM IST, type the booking CAPTCHA.
// The booking logic is the encrypted book.enc.json, decrypted with BOOK_KEY.
// Env: LINK_SECRET (daily link), BOOK_KEY (base64 key, "server" wrap), PLAYER,
//      ADMIN_TOKEN (optional fixed token for testing), RENDER_EXTERNAL_URL (set by Render),
//      <PLAYER>_MOBILE, <PLAYER>_PASSWORD (club login), <PLAYER>_PAGE_PASSWORD (for /today),
//      e.g. SHAMMY_MOBILE. Set only in Render (one environment group shared by all three services).
//      WA_PHONE + WA_APIKEY (optional CallMeBot WhatsApp).
import http from 'http';
import fs from 'fs';
import crypto from 'crypto';
import { chromium } from 'playwright';

const SITE = 'https://bpgc.golfez.in';
const PLAYER = process.env.PLAYER || 'swaminathan';
const PORT = process.env.PORT || 10000;
const W = 430, H = 880;
// Per-player settings, so one Render environment group can hold all three players.
const P = PLAYER.toUpperCase();
const env = k => process.env[`${P}_${k}`] || process.env[k === 'MOBILE' || k === 'PASSWORD' ? `BPGC_${k}` : k];
const MOBILE = (env('MOBILE') || '').replace(/\D/g, '').slice(-10), // club wants 10 digits, no +91
      PASSWORD = env('PASSWORD'), PAGE_PASSWORD = env('PAGE_PASSWORD');
const NAMES = { swaminathan: 'Swaminathan', janardan: 'Janardan', shammy: 'Shammy' };
const partners = Object.keys(NAMES).filter(n => n !== PLAYER).map(n => NAMES[n]).join(' and ');

// ---------- time (IST) ----------
const istParts = (d = new Date()) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(d).map(x => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, mins: +p.hour * 60 + +p.minute, time: `${p.hour}:${p.minute}:${p.second}` };
};
const LOGIN_AT = 20 * 60 + 15;     // 8:15 PM IST: fresh sign-in for tonight
const LINK_AT = 20 * 60 + 28;     // 8:28 PM IST: WhatsApp the day's link
const ARM_AT = 20 * 60 + 27;      // 8:27 PM IST: open tee booking and start the script
const WINDOW = [20 * 60 + 15, 20 * 60 + 45]; // no keep-alive reloads inside this window

// ---------- daily link ----------
const tokenFor = date => crypto.createHmac('sha256', process.env.LINK_SECRET || 'unset').update(`${PLAYER}|${date}`).digest('hex').slice(0, 24);
const indexKey = () => crypto.createHmac('sha256', process.env.LINK_SECRET || 'unset').update(`${PLAYER}|index`).digest('hex').slice(0, 32);
const okToken = t => {
  if (!t) return false;
  if (process.env.ADMIN_TOKEN && t === process.env.ADMIN_TOKEN) return true;
  return process.env.LINK_SECRET && t === tokenFor(istParts().date);
};

// ---------- booking script ----------
function bookingSource() {
  const enc = JSON.parse(fs.readFileSync(new URL('./book.enc.json', import.meta.url)));
  const dec = (keyB64, { iv, ct }) => {
    const buf = Buffer.from(ct, 'base64');
    const d = crypto.createDecipheriv('aes-256-gcm', Buffer.from(keyB64, 'base64'), Buffer.from(iv, 'base64'));
    d.setAuthTag(buf.subarray(buf.length - 16));
    return Buffer.concat([d.update(buf.subarray(0, buf.length - 16)), d.final()]);
  };
  const content = dec(process.env.BOOK_KEY, enc.wraps.server).toString('base64');
  return dec(content, enc.body).toString('utf8');
}

// ---------- WhatsApp (CallMeBot) ----------
async function whatsapp(text) {
  if (!process.env.WA_PHONE || !process.env.WA_APIKEY) return note('WhatsApp not set up (WA_PHONE / WA_APIKEY).');
  const q = new URLSearchParams({ phone: process.env.WA_PHONE, text, apikey: process.env.WA_APIKEY });
  try { const r = await fetch(`https://api.callmebot.com/whatsapp.php?${q}`); note(`WhatsApp sent (${r.status}).`); }
  catch (e) { note(`WhatsApp failed: ${e.message}`); }
}
const linkUrl = () => `${process.env.RENDER_EXTERNAL_URL || ''}/b/${tokenFor(istParts().date)}`;

// ---------- browser ----------
const logs = [];
const note = m => { const s = `${istParts().time} ${m}`; logs.push(s); if (logs.length > 60) logs.shift(); console.log(s); };
let browser, page, armedOn = null, running = false, lastInput = 0, busy = false;
// armedOn: IST date the 8:27 auto-start ran (once a day, so it never books twice). running: script live in the page.

async function startBrowser() {
  browser = await chromium.launch({
    args: ['--disable-dev-shm-usage', '--no-zygote', '--disable-gpu', '--disable-extensions',
      '--renderer-process-limit=1', '--js-flags=--max-old-space-size=192'],
  });
  browser.on('disconnected', () => { note('Browser closed. Restarting.'); setTimeout(startBrowser, 2000); });
  const ctx = await browser.newContext({
    viewport: { width: W, height: H }, timezoneId: 'Asia/Kolkata', locale: 'en-IN',
    userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
  });
  page = await ctx.newPage();
  page.on('console', m => { const t = m.text(); if (t.startsWith('[golf]')) note(t.replace(/^\[golf\] \S+ /, '')); });
  page.on('dialog', d => { note(`Site dialog: ${d.message()}`); d.accept().catch(() => {}); });
  page.on('framenavigated', f => {
    if (f !== page.mainFrame()) return;
    const t = istParts();
    if (armedOn === t.date && /my-tee-booking/i.test(f.url()) && sent.result !== t.date) {
      sent.result = t.date;
      setTimeout(async () => {
        const txt = (await page.innerText('body').catch(() => '')).replace(/\s+/g, ' ').slice(0, 600);
        whatsapp(`BPGC booking finished. ${logs.slice(-2).join(' / ')}\nMy Bookings: ${txt}`);
      }, 3000);
    }
    running = false;
  });
  await page.goto(SITE, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(e => note(`Open failed: ${e.message}`));
  if (await onLoginPage() && !(await login())) note('Browser ready. Sign in with Remember Me ticked.');
  else note('Browser ready.');
}

const onLoginPage = async () => {
  if (!page) return true;
  if (/login/i.test(page.url())) return true;
  return !!(await page.$('input[type=password]').catch(() => null));
};

async function login() {
  if (!MOBILE || !PASSWORD) { note(`No saved login (${P}_MOBILE / ${P}_PASSWORD).`); return false; }
  note('Signing in with the saved club login...');
  await page.goto(`${SITE}/login`, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
  if (!(await page.$('#txtPassword'))) return !(await onLoginPage());
  await page.fill('#txtUserMobile', MOBILE);
  await page.fill('#txtPassword', PASSWORD);
  await page.check('#chkRemember').catch(() => {});
  await Promise.all([page.waitForURL(u => !/login/i.test(u.toString()), { timeout: 60000 }).catch(() => {}), page.click('#btnLogin')]);
  const ok = !(await onLoginPage());
  if (!ok) { const msg = await page.evaluate(() => [...document.querySelectorAll('.alert,.toast,.swal2-popup,.error,.text-danger,.modal.show,[role=alert]')].map(e => e.innerText.trim()).filter(Boolean).join(' | ')).catch(() => ''); note(`Sign-in failed at ${page.url()} ${msg ? '(site says: ' + msg.slice(0, 200) + ')' : ''}. Check ${P}_MOBILE / ${P}_PASSWORD, or sign in on the link.`); } else note('Signed in.');
  return ok;
}

async function arm(reason) {
  if (busy) return; busy = true;
  try {
    note(`Starting booking (${reason}).`);
    if (reason !== 'button') armedOn = istParts().date;
    await page.goto(`${SITE}/tee-booking`, { waitUntil: 'networkidle', timeout: 60000 }).catch(() => {});
    if (await onLoginPage()) {
      if (await login()) await page.goto(`${SITE}/tee-booking`, { waitUntil: 'networkidle', timeout: 60000 }).catch(() => {});
      if (await onLoginPage()) { note('Not signed in. Sign in now, then press Start booking.'); whatsapp(`BPGC: the booking browser is NOT signed in. Open ${linkUrl()} and sign in, then press Start booking.`); return; }
    }
    await page.waitForFunction(() => typeof window.getTeeTimeBook === 'function' && window.jQuery, null, { timeout: 30000 });
    await page.evaluate(`${bookingSource()}\n;run(${JSON.stringify(PLAYER)});`);
    running = true;
    note('Booking script running. At 8:30 the CAPTCHA appears here: type it in the box.');
  } catch (e) { note(`Start failed: ${e.message}. Press Start booking to retry.`); }
  finally { busy = false; }
}

// Scheduler: arm at 8:27 PM IST, keep the session warm the rest of the day.
setInterval(async () => {
  if (!page || busy) return;
  const t = istParts();
  if (t.mins >= LOGIN_AT && t.mins < ARM_AT && sent.login !== t.date) {
    sent.login = t.date; busy = true;
    try { await page.context().clearCookies(); await login(); } finally { busy = false; }
    return;
  }
  if (t.mins >= LINK_AT && t.mins < WINDOW[1] && sent.link !== t.date) {
    sent.link = t.date;
    whatsapp(`BPGC booking: your link for today. Keep it open; at 8:30 PM IST type the CAPTCHA there.\n${linkUrl()}`);
  }
  if (t.mins >= ARM_AT && t.mins < WINDOW[1] && armedOn !== t.date) return arm('8:27 PM IST');
  if (running && sent.captcha !== t.date && await page.$eval('#txtCaptcha', e => !!(e.offsetWidth || e.offsetHeight)).catch(() => false)) {
    sent.captcha = t.date;
    whatsapp(`CAPTCHA IS UP. Type it now: ${linkUrl()}`);
  }
}, 3000);
const sent = {};
setInterval(async () => {
  if (!page || busy) return;
  const t = istParts();
  if (t.mins >= WINDOW[0] && t.mins < WINDOW[1]) return;      // never disturb the race
  if (Date.now() - lastInput < 5 * 60e3) return;               // someone is using it
  if (await onLoginPage()) { await login(); return; }
  await page.goto(`${SITE}/tee-booking`, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
  if (await onLoginPage() && !(await login())) note('Sign-in expired. Please sign in again.');
}, 10 * 60e3);
// Keep the free Render instance awake from 8:10 to 8:40 PM IST (it sleeps after 15 idle minutes).
// Outside that window it may sleep, which keeps three players inside Render's free hours.
if (process.env.RENDER_EXTERNAL_URL) setInterval(() => {
  const m = istParts().mins;
  if (m >= 20 * 60 + 10 && m < 20 * 60 + 40) fetch(`${process.env.RENDER_EXTERNAL_URL}/healthz`).catch(() => {});
}, 4 * 60e3);

// ---------- actions from the viewer ----------
async function act(a) {
  lastInput = Date.now();
  switch (a.t) {
    case 'click': return page.mouse.click(+a.x, +a.y);
    case 'type': return page.keyboard.type(String(a.s || ''), { delay: 20 });
    case 'key': return page.keyboard.press(String(a.k));
    case 'scroll': return page.mouse.wheel(0, +a.dy || 0);
    case 'captcha': {
      const box = await page.$('#txtCaptcha');
      if (!box) return page.keyboard.type(String(a.s || ''), { delay: 20 });
      await box.click({ clickCount: 3 }).catch(() => {});
      await page.keyboard.press('Backspace');
      return page.keyboard.type(String(a.s || ''), { delay: 30 });
    }
    case 'home': return page.goto(SITE, { waitUntil: 'domcontentloaded' });
    case 'tee': return page.goto(`${SITE}/tee-booking`, { waitUntil: 'domcontentloaded' });
    case 'mine': return page.goto(`${SITE}/my-tee-booking`, { waitUntil: 'domcontentloaded' });
    case 'reload': return page.reload({ waitUntil: 'domcontentloaded' });
    case 'arm': return arm('button');
  }
}

const viewer = fs.readFileSync(new URL('./viewer.html', import.meta.url), 'utf8');
const send = (res, code, body, type = 'text/plain') => {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex', 'Referrer-Policy': 'no-referrer' });
  res.end(body);
};

http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/healthz') return send(res, 200, 'ok');
  if (u.pathname === `/i/${indexKey()}`) {
    // Secret static link (no password): a week of day links. Each link only works on its own day (IST).
    const now = istParts(), base = Date.parse(`${now.date}T12:00:00+05:30`);
    const fmt = (ms, o) => new Date(ms).toLocaleDateString('en-GB', { timeZone: 'Asia/Kolkata', ...o });
    const open = now.mins >= 20 * 60 + 15 && now.mins < 20 * 60 + 45;
    const banner = open ? '' : `<p class="ban">${now.mins < 20 * 60 + 15 ? 'Come back here after 8:15 PM IST' : "Today's booking is over. Come back tomorrow after 8:15 PM IST"} (it is ${new Date().toLocaleTimeString('en-US', { timeZone: 'Asia/Kolkata', hour: 'numeric', minute: '2-digit' })} IST now).</p>`;
    const rows = [...Array(7)].map((_, i) => {
      const ms = base + i * 864e5, date = new Date(ms).toISOString().slice(0, 10), play = ms + 7 * 864e5;
      const closed = new Date(play).getUTCDay() === 1;
      const label = `<b>${fmt(ms, { weekday: 'short', day: 'numeric', month: 'short' })}</b>, 8:30 PM IST: books ${fmt(play, { weekday: 'short', day: 'numeric', month: 'short' })}`;
      if (closed) return `<li class="off">${label} <i>(course closed Mondays)</i></li>`;
      if (i === 0 && open) return `<li class="on"><a href="/b/${tokenFor(date)}">${label}</a> &larr; today</li>`;
      return `<li class="off">${label} <i>(${i === 0 ? 'opens 8:15 PM IST' : 'link opens that day'})</i></li>`;
    }).join('');
    return send(res, 200, `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>BPGC week</title>
<style>body{font:17px system-ui,sans-serif;max-width:460px;margin:0 auto;padding:24px 16px;background:#f4f6f4;color:#1b2a1e}@media (prefers-color-scheme:dark){body{background:#121613;color:#e4ece5}}
ul{list-style:none;padding:0}li{padding:12px;margin:8px 0;border-radius:10px;border:1px solid #9aa4}li.on{background:#1f8f3a}li.on a{color:#fff;text-decoration:none;display:block}li.off{opacity:.6}.ban{background:#c0392b;color:#fff;padding:14px;border-radius:10px;font-weight:700}</style>
<h2>BPGC tee booking: ${NAMES[PLAYER] || PLAYER}</h2>${banner}<p>Session 3 first, else Session 2, else Session 2 waitlist. 18 holes with ${partners}.</p><ul>${rows}</ul>
<p><small>Signs in at 8:15 PM IST. Open today's link by 8:28 and type the CAPTCHA when it turns red at 8:30. Keep this page's address private: it works without a password.</small></p>`, 'text/html; charset=utf-8');
  }
  if (u.pathname === '/' || u.pathname === '/today') {
    // Fixed bookmarkable page (password-protected) that shows today's fresh link.
    // Password-only sign-in form; remembered for 60 days with a cookie.
    const pw = PAGE_PASSWORD || '';
    const good = crypto.createHmac('sha256', pw + (process.env.LINK_SECRET || '')).update('page').digest('hex').slice(0, 32);
    const cookie = (req.headers.cookie || '').match(/(?:^|; )bpgc=([0-9a-f]+)/)?.[1];
    if (!pw || cookie !== good) {
      let given = '';
      if (req.method === 'POST') { for await (const c of req) given += c; given = new URLSearchParams(given).get('pw') || ''; }
      if (pw && given.length === pw.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(pw))) {
        res.writeHead(303, { Location: '/today', 'Set-Cookie': `bpgc=${good}; Max-Age=5184000; Path=/; HttpOnly; Secure; SameSite=Lax` });
        return res.end();
      }
      return send(res, 200, `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>BPGC today</title>
<style>body{font:17px system-ui,sans-serif;max-width:400px;margin:0 auto;padding:32px 16px;background:#f4f6f4;color:#1b2a1e}@media (prefers-color-scheme:dark){body{background:#121613;color:#e4ece5}}
input,button{font:inherit;width:100%;box-sizing:border-box;padding:14px;border-radius:10px;border:1px solid #9aa;margin-top:10px}button{background:#1f8f3a;color:#fff;border:0;font-weight:700}</style>
<h2>BPGC tee booking</h2>${given ? '<p style="color:#c0392b">Wrong password. Try again.</p>' : ''}
<form method="post"><input type="password" name="pw" placeholder="Page password" autocomplete="current-password" autofocus><button>Open</button></form>`, 'text/html; charset=utf-8');
    }
    const t = istParts();
    const play = new Date(Date.parse(`${t.date}T12:00:00+05:30`) + 7 * 864e5)
      .toLocaleDateString('en-GB', { timeZone: 'Asia/Kolkata', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
    const today = new Date().toLocaleDateString('en-GB', { timeZone: 'Asia/Kolkata', weekday: 'long', day: 'numeric', month: 'long' });
    return send(res, 200, `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>BPGC today</title><style>body{font:17px system-ui,sans-serif;max-width:440px;margin:0 auto;padding:24px 16px;background:#f4f6f4;color:#1b2a1e}
@media (prefers-color-scheme:dark){body{background:#121613;color:#e4ece5}}a.b{display:block;text-align:center;background:#1f8f3a;color:#fff;padding:18px;border-radius:12px;font-weight:700;font-size:20px;text-decoration:none;margin:20px 0}
small{opacity:.75}</style><h2>BPGC tee booking: ${NAMES[PLAYER] || PLAYER}</h2>
<p>Today is <b>${today}</b> (IST ${t.time.slice(0, 5)}).</p>
<p>Tonight at 8:30 PM IST this books <b>${play}</b>: Session 3 first, else Session 2, 18 holes, with ${partners}.</p>
<a class="b" href="/b/${tokenFor(t.date)}">Open today's booking browser</a>
<p><small>The link changes every day and stops working at midnight IST. The browser signs in fresh at 8:15 PM. Open the link by 8:28 PM and keep it open: at 8:30 the CAPTCHA appears there for you to type.</small></p>`, 'text/html; charset=utf-8');
  }
  const m = u.pathname.match(/^\/b\/([0-9a-zA-Z]+)(\/[a-z.]+)?$/);
  if (!m || !okToken(m[1])) return send(res, 404, 'Not found. Links work only on the day they are sent.');
  const sub = m[2] || '/';
  try {
    if (sub === '/') return send(res, 200, viewer.replace(/__W__/g, W).replace(/__H__/g, H), 'text/html; charset=utf-8');
    if (!page) return send(res, 503, 'Browser starting');
    if (sub === '/shot.jpg') return send(res, 200, await page.screenshot({ type: 'jpeg', quality: 55 }), 'image/jpeg');
    if (sub === '/state') {
      const captcha = await page.$eval('#txtCaptcha', e => !!(e.offsetWidth || e.offsetHeight)).catch(() => false);
      return send(res, 200, JSON.stringify({ ist: istParts().time, url: page.url(), captcha, armed: running, logs: logs.slice(-8) }), 'application/json');
    }
    if (sub === '/act' && req.method === 'POST') {
      let b = ''; for await (const c of req) b += c;
      await act(JSON.parse(b || '{}'));
      return send(res, 200, 'ok');
    }
  } catch (e) { return send(res, 500, e.message); }
  send(res, 404, 'Not found');
}).listen(PORT, () => console.log(`listening on ${PORT}`));

try { bookingSource(); note('Booking script decrypted OK.'); } catch (e) { note(`Booking script decrypt FAILED: ${e.message}`); }
startBrowser().catch(e => note(`Browser failed: ${e.message}`));
