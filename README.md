# bpgc-golf

Encrypted booking helper. `book.enc.json` is AES-GCM encrypted; each player's
bookmark carries its own key and decrypts it in the browser. Nothing here is
readable without a key.

## hosted/

A small always-on browser (Render, Docker) that stays signed in to the club site,
starts the booking at 8:27 PM IST and shows its screen on a private daily link so
the CAPTCHA can be entered manually from a phone. All secrets (club login, keys,
passwords) live only in Render environment variables, never in this repo.
