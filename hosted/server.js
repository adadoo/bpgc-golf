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
const HAS_LOGIN = MOBILE.length === 10 && !!PASSWORD && !/todo/i.test(PASSWORD);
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
const ARM_AT = 20 * 60 + 16;      // 8:16 PM IST: signed in, tee booking open on tonight's date, script watching for 8:30
const WINDOW = [20 * 60 + 15, 20 * 60 + 50]; // no keep-alive reloads inside this window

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
  if (!process.env.WA_PHONE || !process.env.WA_APIKEY) return;   // WhatsApp dropped; stay quiet
  const q = new URLSearchParams({ phone: process.env.WA_PHONE, text, apikey: process.env.WA_APIKEY });
  try { const r = await fetch(`https://api.callmebot.com/whatsapp.php?${q}`); note(`WhatsApp sent (${r.status}).`); }
  catch (e) { note(`WhatsApp failed: ${e.message}`); }
}
const linkUrl = () => `${process.env.RENDER_EXTERNAL_URL || ''}/b/${tokenFor(istParts().date)}`;

// ---------- browser ----------
const logs = [];
const note = m => { const s = `${istParts().time} ${m}`; logs.push(s); if (logs.length > 200) logs.shift(); console.log(s); };
let clip = null, lastShot = null;   // lastShot: the last picture sent, reused while the booking (re)starts
let bookingAt = 0;   // set when Book is pressed; nothing else may touch the page for 60 s
const booking = () => Date.now() - bookingAt < 60e3;
const rearms = {};
let navAt = 0;   // when the club page last changed by itself

// After a restart, log how long the club's page took to load, and its slowest files, to see where time goes.
async function loadTimes() {
  const t = await page.evaluate(() => {
    const n = performance.getEntriesByType('navigation')[0];
    if (!n) return 'no timing';
    const slow = performance.getEntriesByType('resource').sort((a, b) => b.duration - a.duration).slice(0, 4)
      .map(r => `${r.name.split('?')[0].split('/').pop() || r.name} ${Math.round(r.duration)}ms`).join(', ');
    return `page answered ${Math.round(n.responseStart)}ms, fully received ${Math.round(n.responseEnd)}ms, form ready ${Math.round(n.domContentLoadedEventStart)}ms, all loaded ${Math.round(n.loadEventEnd)}ms. Slowest: ${slow}`;
  }).catch(e => `could not read (${e.message.split('\n')[0]})`);
  note(`Club page load: ${t}`);
}
let browser, page, armedOn = null, running = false, lastInput = 0, busy = false, wanted = null;
// armedOn: IST date the 8:16 auto-start ran (once a day, so it never books twice). running: script live in the page.

async function startBrowser() {
  browser = await chromium.launch({
    args: ['--disable-dev-shm-usage', '--no-zygote', '--disable-gpu', '--disable-extensions',
      '--renderer-process-limit=1', '--js-flags=--max-old-space-size=192'],
  });
  browser.on('disconnected', () => { note('Browser closed. Restarting.'); setTimeout(startBrowser, 2000); });
  const ctx = await browser.newContext({
    viewport: { width: W, height: H }, deviceScaleFactor: 2, timezoneId: 'Asia/Kolkata', locale: 'en-IN',
    userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
  });
  page = await ctx.newPage();
  page.on('console', m => { const t = m.text(); if (!t.startsWith('[golf]')) return; note(t.replace(/^\[golf\] \S+ /, ''));
    if (/Players added/.test(t)) { bookingAt = Date.now(); [4000, 10000].forEach(ms => setTimeout(clubSays, ms)); } });
  // Every reply from the club to a booking action (not the tee-sheet polling), so a failed booking shows why.
  page.on('response', async r => {
    const q = r.request(), url = r.url();
    if (q.method() !== 'POST' || !url.startsWith(SITE) || /GetTeeTimeBook|GetServerDate|GetAllActiveMember|Login|page-tee-my/i.test(url)) return;
    const body = (await r.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 300);
    note(`Club reply ${r.status()} ${url.replace(SITE, '').split('?')[0]}: ${body}`);
    // The club answered the booking: unlock unless it is moving on to My Bookings (Booked / Waiting).
    if (/PostData/i.test(url) && !/Booked|Waiting/.test(body)) setTimeout(() => { bookingAt = 0; }, 1500);
  });
  page.on('dialog', d => { note(`Site dialog: ${d.message()}`); d.accept().catch(() => {}); });
  // Why does the club page reload itself at 8:30:01? Log what asked for each navigation (script, reload, meta refresh...).
  page.context().newCDPSession(page).then(async cdp => {
    await cdp.send('Page.enable');
    cdp.on('Page.frameRequestedNavigation', e => {
      if (running || busy) note(`Club page navigation asked: reason ${e.reason}, ${e.disposition}, to ${e.url.replace(SITE, '') || '/'}`);
    });
  }).catch(e => note(`Navigation logging off: ${e.message}`));
  page.on('framenavigated', f => {
    if (f !== page.mainFrame()) return;
    if (running) note(`Club page changed to ${f.url().replace(SITE, '') || '/'}`);
    const t = istParts();
    if (armedOn === t.date && /my-tee-booking/i.test(f.url()) && sent.result !== t.date) {
      sent.result = t.date;
      setTimeout(async () => {
        const txt = (await page.innerText('body').catch(() => '')).replace(/\s+/g, ' ').slice(0, 600);
        whatsapp(`BPGC booking finished. ${logs.slice(-2).join(' / ')}\nMy Bookings: ${txt}`);
      }, 3000);
    }
    // The booking script lives inside the club page: if that page changes by itself during the race
    // (5 Dec 8:30:01 it did, and the CAPTCHA vanished), start the booking again straight away.
    navAt = Date.now();
    const was = running, mine = /my-tee-booking/i.test(f.url());
    running = false;
    if (mine) bookingAt = 0;
    if (typeof was === 'string' && !mine && !busy && t.mins >= ARM_AT && t.mins < WINDOW[1] && (rearms[t.date] = (rearms[t.date] || 0) + 1) <= 6) {
      note('The club page reloaded. Starting the booking again...');
      setImmediate(() => { wanted = null; arm('restart after reload', was); });
    }
  });
  await page.goto(SITE, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(e => note(`Open failed: ${e.message}`));
  // Sign in straight away (user's choice), so a tapped day goes straight to the CAPTCHA.
  if (await onLoginPage() && !(await login())) note('Browser ready, but not signed in.');
  else note('Browser ready.');
}

// What the club is showing (messages, errors, open dialogs), written to the logs.
async function clubSays() {
  if (!page) return;
  const t = await page.evaluate(() => {
    const vis = e => !!(e.offsetWidth || e.offsetHeight);
    const sel = '#messageModel, #messageCaptchaModel, .modal.show .text-danger, .modal.in .text-danger, .alert, .swal2-popup, .sweet-alert, .toast, .toast-message, .error, .validation-summary-errors, [id*=lbl][id*=Msg], [id*=Error]';
    const msgs = [...document.querySelectorAll(sel)].filter(vis).map(e => e.innerText.trim()).filter(Boolean);
    const modal = [...document.querySelectorAll('.modal')].filter(vis).map(e => e.id || 'modal');
    return `${location.pathname} | open: ${modal.join(',') || 'none'} | says: ${[...new Set(msgs)].join(' / ').slice(0, 300) || 'nothing'}`;
  }).catch(e => `could not read page (${e.message.split('\n')[0]})`);
  note(`Club page: ${t}`);
}

const onLoginPage = async () => {
  if (!page) return true;
  if (/login/i.test(page.url())) return true;
  return !!(await page.$('input[type=password]').catch(() => null));
};

let loginP = null, lastViewerLogin = 0;
const login = () => (loginP ||= doLogin().finally(() => { loginP = null; }));
async function doLogin() {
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

// The club's own code calls location.reload() at about 8:30:01 (11 Dec log: reason 'reload'). Find where,
// so we can keep the CAPTCHA through it: log the code around each 'reload' in the club's own scripts.
async function findReload() {
  const hits = await page.evaluate(async () => {
    const srcs = [...document.scripts].map(s => s.src ? { name: s.src.split('?')[0].split('/').pop(), url: s.src } : { name: 'inline', text: s.textContent });
    const out = [];
    for (const s of srcs) {
      if (s.url && new URL(s.url).origin !== location.origin) continue;
      const t = s.text ?? await fetch(s.url).then(r => r.text()).catch(() => '');
      for (const m of t.matchAll(/reload\s*\(|location\.href\s*=|setInterval|GetServerDate/g)) {
        if (out.length < 12) out.push(`${s.name}: ...${t.slice(Math.max(0, m.index - 220), m.index + 80).replace(/\s+/g, ' ')}...`);
      }
    }
    return out;
  }).catch(e => [`could not read (${e.message.split('\n')[0]})`]);
  hits.forEach(h => note(`Club code: ${h}`));
  if (!hits.length) note('Club code: no reload found in the club scripts.');
}

// The club's booking code and CAPTCHA form are on the page (it may still be loading other files).
const FORM_READY = "typeof window.getTeeTimeBook === 'function' && typeof window.bookEditRow === 'function' && !!window.jQuery"
  + " && !!document.getElementById('modalBook') && !!document.getElementById('txtCaptcha')";
// Wait until the tee page's form is there, or the club has sent us to its sign-in page.
async function formOrLogin() {
  const h = await page.waitForFunction(`(/login/i.test(location.pathname) || document.querySelector('input[type=password]')) ? 'login' : ((${FORM_READY}) ? 'form' : false)`,
    null, { timeout: 30000, polling: 50 }).catch(() => null);
  return h ? h.jsonValue() : (await onLoginPage() ? 'login' : 'timeout');
}

// Start a booking as soon as the browser is free (a tap during the 8:15 sign-in waits for it).
async function armSoon(reason, golfDate) {
  for (let i = 0; i < 120 && (busy || !page); i++) await new Promise(r => setTimeout(r, 500));
  if (wanted === golfDate) return arm(reason, golfDate);
}
async function arm(reason, golfDate) {
  if (busy || booking()) return; busy = true;
  try {
    note(`Starting booking (${reason}).`);
    if (reason === '8:16 PM IST') { armedOn = istParts().date; setTimeout(findReload, 15000); }
    // After the club's own reload the tee page is already open: don't load it again (saves ~5 s at 8:30),
    // and don't wait for the whole page to finish loading either: start as soon as the club's booking
    // code and CAPTCHA form are there (9 Dec, waiting for the full load cost 2.5 s).
    const fresh = reason === 'restart after reload' && /\/tee-booking/i.test(page.url());
    // Day taps and the 8:16 start too: open the tee page but don't wait for it to finish loading (10 Dec).
    const t0 = Date.now();
    if (!fresh) await page.goto(`${SITE}/tee-booking`, { waitUntil: 'commit', timeout: 60000 }).catch(() => {});
    if (await formOrLogin() === 'login') {
      if (await login()) { await page.goto(`${SITE}/tee-booking`, { waitUntil: 'commit', timeout: 60000 }).catch(() => {}); await formOrLogin(); }
      if (await onLoginPage()) { note('Not signed in. Sign in now, then press Start booking.'); whatsapp(`BPGC: the booking browser is NOT signed in. Open ${linkUrl()} and sign in, then press Start booking.`); return; }
    }
    await page.waitForFunction(FORM_READY, null, { timeout: 30000, polling: 50 });
    note(fresh ? `Club form ready ${((Date.now() - navAt) / 1000).toFixed(1)} s after the reload.` : `Club form ready in ${((Date.now() - t0) / 1000).toFixed(1)} s.`);
    await page.evaluate(`window.__golfHosted = true; window.__golfRestart = ${fresh};\n${bookingSource()}\n;run(${JSON.stringify(PLAYER)}${golfDate ? ', ' + JSON.stringify(golfDate) : ''}).catch(e => console.log('[golf] x Booking script stopped: ' + e.message));\nundefined;`);
    // Don't wait for run() to finish: it waits for 8:30 and the CAPTCHA. 'running' must be set now, so a club reload at 8:30:01 restarts it (8 Dec it didn't).
    running = golfDate || true;
    note('Booking script running. At 8:30 the CAPTCHA appears here: type it in the box.');
    setTimeout(loadTimes, 10000);
  } catch (e) { note(`Start failed: ${e.message}. Press Start booking to retry.`); }
  finally { busy = false; }
}

// Live availability for a golf date (YYYY-MM-DD), read from the club's tee sheet. Cached 60 s.
const M3 = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
const avCache = {};
async function availability(golfDate) {
  const hit = avCache[golfDate];
  if (hit && Date.now() - hit.at < 60e3) return hit.v;
  let v = { state: 'unknown' };
  try {
    if (!page) throw new Error('browser starting');
    if (await onLoginPage()) await login();
    if (await onLoginPage()) throw new Error('not signed in');
    if (!page.url().startsWith(SITE)) await page.goto(`${SITE}/tee-booking`, { waitUntil: 'domcontentloaded', timeout: 60000 });
    const [y, m, d] = golfDate.split('-');
    const r = await page.evaluate(async date => {
      const x = await fetch('/pages/page-tee-sheet.aspx/GetTeeTimeBook', { method: 'POST', headers: { 'Content-Type': 'application/json; charset=utf-8' }, body: JSON.stringify({ date }) }).then(r => r.json());
      const data = JSON.parse(x.d);
      if (data.Message !== 'success') return { state: 'closed', msg: data.Message };
      const free = id => data.TeeTimeBook.filter(s => s.TeeTimeBlockID === id && !s.Status).length;
      return { state: 'open', s3: free(3), s2: free(2) };
    }, `${d}-${M3[+m - 1]}-${y}`);
    v = r;
  } catch (e) { v = { state: 'unknown', msg: e.message }; }
  avCache[golfDate] = { at: Date.now(), v };
  return v;
}

// Scheduler: arm at 8:16 PM IST, keep the session warm the rest of the day.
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
  if (t.mins >= ARM_AT && t.mins < WINDOW[1] && armedOn !== t.date) { wanted = null; return arm('8:16 PM IST', golfOf(t.date)); }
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
  if (Date.now() - lastInput < 5 * 60e3 || running) return;    // someone is using it
  if (await onLoginPage()) { await login(); return; }       // stay signed in
  await page.goto(`${SITE}/tee-booking`, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
}, 10 * 60e3);
// Keep the free Render instance awake from 7:55 to 8:50 PM IST (booking retries run to about 8:47) (it sleeps after 15 idle minutes).
// Outside that window it may sleep, which keeps three players inside Render's free hours.
if (process.env.RENDER_EXTERNAL_URL) setInterval(() => {
  const m = istParts().mins;
  if (m >= 19 * 60 + 55 && m < 20 * 60 + 50) fetch(`${process.env.RENDER_EXTERNAL_URL}/healthz`).catch(() => {});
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
      await page.keyboard.type(String(a.s || ''), { delay: 0 });
      // The player typed it: from now on this booking may go ahead.
      return page.evaluate(() => { window.__golfTyped = true; if (window.__golfConfirm) setTimeout(window.__golfConfirm, 300); });
    }
    case 'newcap': return page.evaluate(() => {   // same as the club's own refresh button next to its CAPTCHA
      if (window.Helper && Helper.getCaptcha) Helper.getCaptcha('canvas');
      const t = document.getElementById('txtCaptcha'); if (t) t.value = '';
    });
    case 'confirm': return page.evaluate(() => { window.__golfTyped = true; if (window.__golfConfirm) window.__golfConfirm(); });
    case 'home': return page.goto(SITE, { waitUntil: 'domcontentloaded' });
    case 'tee': return page.goto(`${SITE}/tee-booking`, { waitUntil: 'domcontentloaded' });
    case 'mine': return page.goto(`${SITE}/my-tee-booking`, { waitUntil: 'domcontentloaded' });
    case 'reload': return page.reload({ waitUntil: 'domcontentloaded' });
    case 'arm': return arm('button');
  }
}

// ---------- public pages (no password, by request) ----------
const OPEN_FROM = 20 * 60 + 15, OPEN_TO = 20 * 60 + 35;    // /today opens the CAPTCHA screen 8:15-8:35 PM IST
const fmtDay = (ms, o = { weekday: 'long', day: 'numeric', month: 'long' }) => new Date(ms).toLocaleDateString('en-GB', { timeZone: 'Asia/Kolkata', ...o });
const noonIST = date => Date.parse(`${date}T12:00:00+05:30`);
const nowText = () => new Date().toLocaleTimeString('en-US', { timeZone: 'Asia/Kolkata', hour: 'numeric', minute: '2-digit' });
const isOpen = () => { const m = istParts().mins; return m >= OPEN_FROM && m < OPEN_TO; };
const playClosed = date => new Date(noonIST(date) + 7 * 864e5).getUTCDay() === 1;   // Mondays: course closed
const barText = g => `<b>Golf ${fmtDay(noonIST(g), { weekday: 'short', day: 'numeric', month: 'short' })}</b> &middot; Session 3, else 2, else 2 waitlist &middot; with ${partners}`;
const golfOf = date => new Date(noonIST(date) + 7 * 864e5).toISOString().slice(0, 10);   // evening date -> golf date
const target = g => `<b style="font-size:20px">Golf on ${fmtDay(noonIST(g))}</b><br>Session 3 (7:11-7:35), else Session 2 (6:39-7:03), else the Session 2 waitlist. 18 holes with ${partners}.`;
const shell = (title, body) => `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${title}</title>
<style>body{font:19px/1.4 system-ui,sans-serif;max-width:460px;margin:0 auto;padding:24px 16px;background:#f4f6f4;color:#1b2a1e}@media (prefers-color-scheme:dark){body{background:#121613;color:#e4ece5}}
a{color:inherit}ul{list-style:none;padding:0}li a,li span{display:block;padding:16px;margin:10px 0;border-radius:10px;border:1px solid #9aa6;text-decoration:none}li.green a{background:#1f8f3a;color:#fff;border-color:#1f8f3a}li.red a,li.red span{background:#c0392b;color:#fff;border:1px solid #c0392b;border-radius:10px}
.ban{background:#c0392b;color:#fff;padding:14px;border-radius:10px;font-weight:700}.info{background:#1f8f3a22;border:1px solid #1f8f3a;padding:14px;border-radius:10px}</style>
<h2>BPGC tee booking: ${NAMES[PLAYER] || PLAYER}</h2>${HAS_LOGIN ? '' : nudge()}${body}`;
// Shown while this player's club login is not saved in Render yet.
const nudge = () => `<div class="ban" style="background:#1f8f3a;font-weight:400;font-size:18px;line-height:1.45">
<b style="font-size:22px">${NAMES[PLAYER] || PLAYER}, your best tee time is one message away! &#9971;</b><br>
Send Sham your club mobile number and password, and this page books for you, right on the dot at 8:30 PM, while others are still waking up their phones.
All you will ever do is type 5 letters. Early starts, fresh greens, great company. Let's get you on the first tee!</div>`;

async function weekPage(res) {
  // Next 7 golf days (7th day at the top). Assumes slots are open (user's choice) except Mondays and tonight's 7th day before 8:30.
  const now = istParts(), base = noonIST(now.date), short = { weekday: 'short', day: 'numeric', month: 'short' };
  const days = [7, 6, 5, 4, 3, 2, 1].map(k => new Date(base + k * 864e5).toISOString().slice(0, 10));
  const rows = days.map((g, i) => {
    const head = `<b style="font-size:20px">Golf ${fmtDay(noonIST(g), short)}</b>`;
    if (new Date(noonIST(g)).getUTCDay() === 1) return `<li class="red"><span>${head}<br><small>Course closed (Monday)</small></span></li>`;
    if (i === 0 && now.mins < 20 * 60 + 30) return `<li class="red"><a href="/d/${g}">${head}<br><small>Slots open tonight at 8:30 PM IST.</small></a></li>`;
    return `<li class="green"><a href="/d/${g}">${head}<br><small>Tap to book.</small></a></li>`;
  }).join('');
  return send(res, 200, shell('BPGC week', `<p class="info">Tap a <b>green</b> day to book it. You'll get <b>Session 3</b> (7:11-7:35), else Session 2 (6:39-7:03), else the Session 2 waitlist, 18 holes with ${partners}.</p><ul>${rows}</ul><p><small>It is ${nowText()} IST. Each new day opens at 8:30 PM IST.</small></p>`), 'text/html; charset=utf-8');
}

async function dayPage(res, g) {
  const now = istParts(), seventh = golfOf(now.date);
  const go = () => { res.writeHead(302, { Location: `/b/${tokenFor(now.date)}`, 'Cache-Control': 'no-store' }); return res.end(); };
  const info = msg => send(res, 200, shell('BPGC booking', `<p class="info">${target(g)}</p><p class="ban">${msg}</p><p><a href="/">&larr; All days</a></p>`), 'text/html; charset=utf-8');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(g) || g <= now.date || g > seventh) return info('That date is outside the next 7 days.');
  if (new Date(noonIST(g)).getUTCDay() === 1) return info('The course is closed on Mondays.');
  if (!HAS_LOGIN) return info('Booking starts working as soon as your login is saved. Send it to Sham today!');
  if (g === seventh && now.mins < 20 * 60 + 30) {
    if (isOpen()) return go();                     // 8:15-8:30: the 8:16 auto-start handles tonight's 7th day
    return info(`Slots for this day open tonight at 8:30 PM IST. Come back here after 8:15 PM IST (it is ${nowText()} IST now).`);
  }
  if (booking()) return go();                    // a booking is being made: just show it
  wanted = g;
  if (running !== g) armSoon(`day ${g}`, g);       // opens the session; the CAPTCHA appears on the next screen
  return go();
}

const viewer = fs.readFileSync(new URL('./viewer.html', import.meta.url), 'utf8');
const send = (res, code, body, type = 'text/plain') => {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex', 'Referrer-Policy': 'no-referrer' });
  res.end(body);
};

http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/healthz') return send(res, 200, 'ok');
  if (u.pathname === '/' || u.pathname === '/today' || u.pathname.startsWith('/i/')) {
    // The link was clicked: make sure we're signed in now, in parallel with serving the page.
    if (page && !busy && !loginP && HAS_LOGIN) onLoginPage().then(out => out && login()).catch(() => {});
    const t = istParts();
    if (isOpen() && !playClosed(t.date)) return dayPage(res, golfOf(t.date));   // 8:15-8:35: straight to tonight's CAPTCHA screen
    return weekPage(res);
  }
  const dm = u.pathname.match(/^\/d\/(\d{4}-\d{2}-\d{2})$/);
  if (dm) return dayPage(res, dm[1]);
  const m = u.pathname.match(/^\/b\/([0-9a-zA-Z]+)(\/[a-z.]+)?$/);
  if (m && !okToken(m[1])) { res.writeHead(302, { Location: '/', 'Cache-Control': 'no-store' }); return res.end(); }
  if (!m) return send(res, 404, 'Not found');
  const sub = m[2] || '/';
  try {
    if (sub === '/') return send(res, 200, viewer.replace(/__W__/g, W).replace(/__H__/g, H).replace('__TARGET__', barText(wanted || (typeof running === 'string' ? running : golfOf(istParts().date)))), 'text/html; charset=utf-8');
    if (!page) return send(res, 503, 'Browser starting');
    if (sub === '/shot.jpg') {
      // While the page (re)starts the booking (8:30:01 reload), don't take screenshots: on the free server they
      // slow the club page's rebuild (11 Dec: 4.4 s with the viewer open, 3.0 s without). Resend the last one.
      if (busy && lastShot) return send(res, 200, lastShot.buf, lastShot.type);
      // While the CAPTCHA is up, send only its dialog, so it fills the phone screen.
      clip = await page.evaluate(() => {
        const c = document.getElementById('txtCaptcha');
        if (!c || !(c.offsetWidth || c.offsetHeight)) return null;
        const modal = c.closest('.modal-content') || c.closest('.modal-dialog') || document.body;
        // Prefer just the CAPTCHA picture (and its refresh button), so it shows as large as possible.
        const pic = document.querySelector('#modalCaptcha canvas, canvas#canvas') || [...modal.querySelectorAll('img,canvas')].find(e => /captcha/i.test(e.id + e.className + (e.src || '')) && e.offsetWidth)
          || [...modal.querySelectorAll('img,canvas')].find(e => e.offsetWidth > 60 && e.offsetHeight > 20);
        const box = pic || modal;   // just the letters picture: our own big box replaces the site's input line
        box.scrollIntoView({ block: 'center' });
        let r = box.getBoundingClientRect();
        // The club draws small letters in the middle of a wide canvas: crop to where the ink is
        // (only the area, never what the letters say), so the letters fill the phone width.
        try {
          if (box.tagName === 'CANVAS') {
            const d = box.getContext('2d').getImageData(0, 0, box.width, box.height).data, W = box.width, H = box.height;
            let x0 = W, x1 = -1, y0 = H, y1 = -1;
            for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const i = (y * W + x) * 4; if (d[i + 3] > 0 && Math.abs(d[i] - d[0]) + Math.abs(d[i + 1] - d[1]) + Math.abs(d[i + 2] - d[2]) > 60) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; } }
            if (x1 > x0 + 20 && y1 > y0 + 8) {
              const sx = (r.width - 2) / W, sy = (r.height - 2) / H, pad = 6;
              r = { left: r.left + 1 + Math.max(0, x0 * sx - pad), top: r.top + 1 + Math.max(0, y0 * sy - pad), right: r.left + 1 + Math.min(W * sx, x1 * sx + pad), bottom: r.top + 1 + Math.min(H * sy, y1 * sy + pad) };
            }
          }
        } catch {}
        const x = Math.max(0, r.left), y = Math.max(0, r.top);
        return { x: Math.max(0, x - 2), y: Math.max(0, y - 2), width: Math.min(innerWidth, r.right + 2) - Math.max(0, x - 2), height: Math.min(innerHeight, r.bottom + 2) - Math.max(0, y - 2) };
      }).catch(() => null);
      if (clip && (clip.width < 40 || clip.height < 20)) clip = null;
      lastShot = clip ? { buf: await page.screenshot({ type: 'png', clip }), type: 'image/png' }   // crisp letters
        : { buf: await page.screenshot({ type: 'jpeg', quality: 70 }), type: 'image/jpeg' };
      return send(res, 200, lastShot.buf, lastShot.type);
    }
    if (sub === '/state') {
      const captcha = await page.$eval('#txtCaptcha', e => !!(e.offsetWidth || e.offsetHeight)).catch(() => false);
      // How many letters this CAPTCHA has (only the count, never the letters), so the viewer sends at the right moment.
      const captchaLen = captcha ? await page.evaluate(() => { try { return (window.$ && $.session && ($.session.get('captcha') || '').length) || 0; } catch { return 0; } }).catch(() => 0) : 0;
      // Someone is watching and the club logged us out: sign in for them (never show the login form).
      if (!captcha && !busy && !loginP && HAS_LOGIN && Date.now() - lastViewerLogin > 60e3 && await onLoginPage()) {
        lastViewerLogin = Date.now();
        login().then(ok => ok && page.goto(`${SITE}/tee-booking`, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {}));
      }
      return send(res, 200, JSON.stringify({ ist: istParts().time, url: page.url(), captcha, captchaLen, clip, armed: !!running, signingIn: !!loginP, booking: booking(), confirm: /READY: waiting for you to confirm/.test(logs[logs.length - 1] || ''), beforeOpen: istParts().mins < 20 * 60 + 30 && !wanted, day: fmtDay(noonIST(wanted || (typeof running === 'string' ? running : golfOf(istParts().date))), { weekday: 'short', day: 'numeric', month: 'short' }), logs }), 'application/json');
    }
    if (sub === '/act' && req.method === 'POST') {
      let b = ''; for await (const c of req) b += c;
      const a = JSON.parse(b || '{}');
      if (booking() && a.t !== 'confirm') return send(res, 200, 'busy booking');   // locked while the club books
      if (running && !['captcha', 'confirm', 'newcap'].includes(a.t)) return send(res, 200, 'busy waiting');   // stray taps must not move the club page while the script waits
      await act(a);
      return send(res, 200, 'ok');
    }
  } catch (e) { return send(res, 500, e.message); }
  send(res, 404, 'Not found');
}).listen(PORT, () => console.log(`listening on ${PORT}`));

try { bookingSource(); note('Booking script decrypted OK.'); } catch (e) { note(`Booking script decrypt FAILED: ${e.message}`); }
startBrowser().catch(e => note(`Browser failed: ${e.message}`));
