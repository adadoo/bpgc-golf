// Opens the page in a real browser. Render only wakes a sleeping free service
// for a browser (its loading page runs JavaScript); plain curl/cron pings don't.
import { chromium } from 'playwright-core';
const url = `${process.env.PAGE.replace(/\/+$/, '')}/healthz`;   // PAGE comes from the PAGE_URL secret
const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] });
const page = await browser.newPage();
const until = Date.now() + 5 * 60e3;
let ok = false;
while (!ok && Date.now() < until) {
  try {
    const r = await page.goto(url, { timeout: 60e3 });
    await page.waitForTimeout(5000);
    ok = (await page.evaluate(() => document.body.innerText.trim())) === 'ok' || (r && (await r.text()).trim() === 'ok');
  } catch (e) { console.log('retry:', e.message.split('\n')[0]); }
  if (!ok) await page.waitForTimeout(10e3);
}
await browser.close();
console.log(ok ? `Awake: ${url}` : `Still asleep after 5 min: ${url}`);
process.exit(ok ? 0 : 1);
