# jantar-ka-mantar

Nightly tee booking for Sham, using the club's own Android app.

- **`.github/workflows/wake.yml`** (nightly, 7:55 PM IST, not Mondays; started by cron-job.org) runs
  **`app-emu.yml`**: a free Android emulator on a GitHub runner installs the current app from Google Play
  (checked for Google Play's stamp), signs in, and at 8:30 PM IST opens the day 7 days ahead.
- **`.github/emu/book.py`** picks Session 3 if it has room for 3, else Session 2, else the Session 2 waitlist,
  and sends the app's CAPTCHA picture to Sham's page in **`hosted/`**. Sham types the
  5 letters there; the emulator types them into the app, adds Janardan and Shammy, and presses SAVE.
- The CAPTCHA is always typed by Sham; nothing here reads or solves it.

Secrets live only in GitHub Actions secrets and Render, never in this repo. Screens from test runs are
encrypted (`.github/emu/report-pub.pem`) before they reach the public log.
