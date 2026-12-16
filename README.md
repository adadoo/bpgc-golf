# bpgc-golf

Nightly tee booking for Sham at Bombay Presidency Golf Club, using the club's own **BPGC Golf** Android app.

- **`.github/workflows/wake.yml`** (nightly, 7:55 PM IST, not Mondays; started by cron-job.org) runs
  **`app-emu.yml`**: a free Android emulator on a GitHub runner installs the current app from Google Play
  (checked for Google Play's stamp), signs in, and at 8:30 PM IST opens the day 7 days ahead.
- **`.github/emu/book.py`** picks Session 3 if it has room for 3, else Session 2, else the Session 2 waitlist,
  and sends the app's CAPTCHA picture to **`hosted/`** (https://bpgc-golf-sham.onrender.com). Sham types the
  5 letters there; the emulator types them into the app, adds Janardan and Shammy, and presses SAVE.
- The CAPTCHA is always typed by Sham; nothing here reads or solves it.

Secrets live only in GitHub Actions secrets (`BPGC_MOBILE`, `BPGC_PASSWORD`, `GOOGLE_EMAIL`,
`GOOGLE_OAUTH_TOKEN`) and Render (`SWAMINATHAN_PASSWORD`), never in this repo. Screens from test runs are
encrypted (`.github/emu/report-pub.pem`) before they reach the public log.
