// Sham's booking page for the BPGC Golf app.
// The app runs on a free Android emulator (GitHub Actions, .github/workflows/wake.yml) from 8:15 to 8:45 PM IST,
// not on Mondays. The emulator sends this page the app's CAPTCHA picture and its progress; Sham types the
// letters here and the emulator types them into the app, then books Session 3, else Session 2, else the
// Session 2 waitlist, 18 holes with Janardan and Shammy.
// Env (Render only): SWAMINATHAN_PASSWORD (club password; used here only as the key that proves a caller is
// our emulator, which signs with the same password kept as a GitHub secret). Nothing else is stored.
import http from 'http';
import fs from 'fs';
import crypto from 'crypto';

const PORT = process.env.PORT || 10000;
const KEY = process.env.SWAMINATHAN_PASSWORD || process.env.BPGC_PASSWORD || '';
const TOKEN = KEY ? crypto.createHmac('sha256', KEY).update('bpgc-emu').digest('hex') : '';

// ---------- time (IST) ----------
const istParts = (d = new Date()) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(d).map(x => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, wd: p.weekday, mins: +p.hour * 60 + +p.minute, time: `${p.hour}:${p.minute}:${p.second}` };
};
const WINDOW = [20 * 60 + 15, 20 * 60 + 45];   // 8:15-8:45 PM IST
const noonIST = d => new Date(`${d}T12:00:00+05:30`);
const addDays = (d, n) => new Date(noonIST(d).getTime() + n * 864e5).toISOString().slice(0, 10);
const fmtDay = d => noonIST(d).toLocaleDateString('en-GB', { timeZone: 'Asia/Kolkata', weekday: 'short', day: 'numeric', month: 'short' });
const tonight = () => { const t = istParts(); return { ...t, golf: addDays(t.date, 7), monday: t.wd === 'Mon' }; };

// ---------- what the emulator told us ----------
let emu = { at: 0, phase: 'idle', msg: '', session: '', golf: '', capLen: 0, img: null, imgAt: 0, wrong: 0 };
let cmd = null;          // the next thing for the emulator: { t: 'captcha', s } or { t: 'newcap' }
const logs = [];
const note = m => { const s = `${istParts().time} ${m}`; logs.push(s); if (logs.length > 100) logs.shift(); console.log(s); };
const live = () => Date.now() - emu.at < 20e3;   // the emulator checked in recently

const okToken = req => {
  const got = String(req.headers['x-emu-token'] || '');
  return TOKEN && got.length === TOKEN.length && crypto.timingSafeEqual(Buffer.from(got), Buffer.from(TOKEN));
};
const send = (res, code, body, type = 'text/plain') => {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex', 'Referrer-Policy': 'no-referrer' });
  res.end(body);
};
const body = async req => { let b = ''; for await (const c of req) { b += c; if (b.length > 2e6) break; } return b; };

const viewer = fs.readFileSync(new URL('./viewer.html', import.meta.url), 'utf8');
const shell = inner => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>BPGC booking</title><style>body{margin:0;font:18px system-ui,sans-serif;background:#f4f6f4;color:#1b2a1e}
.w{max-width:460px;margin:0 auto;padding:28px 16px}h2{color:#1f8f3a}.b{background:#fff;border:1px solid #cfd8d0;border-radius:10px;padding:16px;margin-top:14px}
@media (prefers-color-scheme:dark){body{background:#121613;color:#e4ece5}.b{background:#1c221d;border-color:#334036}}</style></head><body><div class="w">${inner}</div></body></html>`;

function homePage(res) {
  const t = tonight();
  if (live() || (t.mins >= WINDOW[0] && t.mins < WINDOW[1] && !t.monday)) return send(res, 200, viewer, 'text/html; charset=utf-8');
  const after = t.mins >= WINDOW[1];
  const msg = t.monday ? 'No booking tonight (Monday).<br>Come back <b>tomorrow at 8:25 PM IST</b>.'
    : after ? (t.wd === 'Sun' ? 'Come back <b>Tuesday at 8:25 PM IST</b>.' : 'Come back <b>tomorrow at 8:25 PM IST</b>.')
    : 'Come back <b>today at 8:25 PM IST</b>.';
  return send(res, 200, shell(`<h2>BPGC tee booking</h2><div class="b" style="font-size:24px;line-height:1.4">${msg}</div>
<p><small>It is ${t.time.slice(0, 5)} IST, ${t.wd}.</small></p>`), 'text/html; charset=utf-8');
}

http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  try {
    if (u.pathname === '/healthz') return send(res, 200, 'ok');
    if (u.pathname === '/') return homePage(res);
    // ---- for the viewer ----
    if (u.pathname === '/state') {
      const t = tonight();
      return send(res, 200, JSON.stringify({ ist: t.time, live: live(), phase: emu.phase, msg: emu.msg, session: emu.session,
        day: fmtDay(emu.golf || t.golf), capLen: emu.capLen, imgAt: emu.imgAt, wrong: emu.wrong, pending: !!cmd, logs: logs.slice(-30) }), 'application/json');
    }
    if (u.pathname === '/captcha.png') return emu.img ? send(res, 200, emu.img, 'image/png') : send(res, 404, 'none');
    if (u.pathname === '/act' && req.method === 'POST') {
      const a = JSON.parse(await body(req) || '{}');
      if (a.t === 'captcha' && typeof a.s === 'string' && a.s.length <= 12 && emu.phase === 'captcha') { cmd = { t: 'captcha', s: a.s, at: Date.now() }; note(`Letters typed (${a.s.length}).`); }
      else if (a.t === 'newcap' && emu.phase === 'captcha') { cmd = { t: 'newcap', at: Date.now() }; note('New CAPTCHA asked.'); }
      else if (a.t === 'seen' && emu.phase === 'captcha') note('CAPTCHA picture showing on your phone.');   // timing only
      else if (a.t === 'first' && emu.phase === 'captcha') note('First letter typed.');
      return send(res, 200, 'ok');
    }
    // ---- for the emulator (signed) ----
    if (u.pathname.startsWith('/emu/')) {
      if (!okToken(req)) return send(res, 403, 'no');
      emu.at = Date.now();
      if (u.pathname === '/emu/push' && req.method === 'POST') {
        const p = JSON.parse(await body(req) || '{}');
        for (const k of ['phase', 'msg', 'session', 'golf', 'capLen']) if (p[k] !== undefined) emu[k] = p[k];
        if (p.img) { const b = Buffer.from(p.img, 'base64'); if (!emu.img || !b.equals(emu.img)) { emu.img = b; emu.imgAt = Date.now(); } }   // same picture re-sent: no change
        if (p.wrong) emu.wrong++;
        if (p.phase && p.phase !== 'captcha') cmd = null;
        if (p.log) note(p.log);
        return send(res, 200, 'ok');
      }
      if (u.pathname === '/emu/cmd') { const c = cmd; cmd = null; return send(res, 200, JSON.stringify(c || {}), 'application/json'); }
    }
  } catch (e) { return send(res, 500, e.message); }
  send(res, 404, 'Not found');
}).listen(PORT, () => note(`listening on ${PORT}${TOKEN ? '' : ' (no SWAMINATHAN_PASSWORD: the emulator cannot connect)'}`));
