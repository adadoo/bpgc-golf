#!/usr/bin/env python3
"""Book Sham's tee time in the BPGC Golf app on the emulator.

8:30 PM IST: opens the day 7 days ahead, picks Session 3 if it has room for 3, else Session 2, else the
Session 2 waitlist, and shows the app's CAPTCHA on Sham's page (bpgc-golf-sham.onrender.com). Sham types
the letters there; this script types them into the app and finishes the booking.
Never reads or solves the CAPTCHA itself.

Env: BPGC_MOBILE, BPGC_PASSWORD (GitHub secrets), PAGE (booking page URL),
     MODE=book (default) or test (any time; TEST_DATE=YYYY-MM-DD; stops before the final Book).
"""
import base64, hashlib, hmac, io, json, os, queue, re, sys, threading, time, urllib.request
import atexit
import xml.etree.ElementTree as ET
from datetime import datetime, timedelta, timezone
import uiautomator2 as u2

PKG = 'in.golfez.bpgc'
RID = lambda x: f'{PKG}:id/{x}'
IST = timezone(timedelta(hours=5, minutes=30))
PAGE = os.environ.get('PAGE', 'https://bpgc-golf-sham.onrender.com')
MODE = os.environ.get('MODE', 'book')
TOKEN = hmac.new(os.environ['BPGC_PASSWORD'].encode(), b'bpgc-emu', hashlib.sha256).hexdigest()
OUT = os.environ.get('OUT', '/tmp/report')
os.makedirs(OUT, exist_ok=True)
logf = open(os.path.join(OUT, 'book.log'), 'a')
d = u2.connect()
d.implicitly_wait(0)
# A slow emulator sometimes shows "... isn't responding": always choose Wait, in the background.
d.watcher('anr').when('//*[contains(@text, "isn\'t responding")]').when('//*[@text="Wait"]').click()
d.watcher.start(0.5)

now = lambda: datetime.now(IST)


def log(m, push_too=True):
    s = f'{now():%H:%M:%S} {m}'
    print(s, flush=True); logf.write(s + '\n'); logf.flush()
    if push_too:
        push(log=m)


def call(path, data=None, timeout=15):
    req = urllib.request.Request(PAGE + path, data=json.dumps(data).encode() if data is not None else None,
                                 headers={'x-emu-token': TOKEN, 'content-type': 'application/json'})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return json.loads(r.read() or b'{}') if path == '/emu/cmd' else r.read()
    except Exception as e:
        print(f'  (page not reachable: {e})', flush=True)
        return {} if path == '/emu/cmd' else None


_outq = queue.Queue()


def _sender():
    while True:
        kw = _outq.get()
        call('/emu/push', kw)
        _outq.task_done()


threading.Thread(target=_sender, daemon=True).start()


def push(**kw):
    # Sent in order by a background thread, so the app never waits for the page.
    _outq.put(kw)


def flush(timeout=10):
    end = time.time() + timeout
    while _outq.unfinished_tasks and time.time() < end:
        time.sleep(0.1)


atexit.register(flush)


def dump(label):
    try:
        open(os.path.join(OUT, f'{label}.xml'), 'w').write(d.dump_hierarchy())
        d.screenshot(os.path.join(OUT, f'{label}.png'))
    except Exception as e:
        print('dump failed', e)


def el(rid=None, text=None, wait=0):
    sel = d(resourceId=RID(rid)) if rid else d(textContains=text)
    found = sel.wait(timeout=wait) if wait else sel.exists
    return sel if found else None


def tap(rid=None, text=None, wait=5):
    e = el(rid, text, wait)
    if e is None:
        return False
    e.click()
    return True


# ---------- start and sign in ----------
def start_app():
    d.app_start(PKG)
    time.sleep(3)
    for _ in range(20):
        if d(resourceId='com.android.permissioncontroller:id/permission_deny_button').exists:
            d(resourceId='com.android.permissioncontroller:id/permission_deny_button').click()
        if d(resourceIdMatches='.*aerr_wait').exists:
            d(resourceIdMatches='.*aerr_wait').click()
        if el('ic_tee_time'):
            log('Club app open and signed in.')
            return True
        if el('sign_in_button'):
            el('sign_in_button').click(); time.sleep(1.5)
        if el('sign_in_mobile_input'):
            log('Signing in to the club app...')
            el('sign_in_mobile_input').set_text(os.environ['BPGC_MOBILE'])
            el('sign_in_input_password').set_text(os.environ['BPGC_PASSWORD'])
            d.press('back')
            tap('sign_in_btn_login'); time.sleep(5)
            continue
        if d(textContains='Update Now').exists:
            log('The club app wants an update: this copy is old.'); push(msg='The club app needs an update. Updating it now...')
            sys.exit(42)   # the workflow downloads the new version and starts again
        time.sleep(1.5)
    dump('start-failed')
    log('Could not open the club app.'); push(phase='error', msg='Could not open the club app. Please book by hand.')
    sys.exit(1)


# ---------- tee sheet ----------
def open_day(golf):
    day = str(int(golf[-2:]))
    for _ in range(4):                  # the tee sheet can be slow to appear on a busy emulator: try again
        tap('ic_tee_time', wait=10)
        if not el('date_Scroll', wait=10):
            continue
        for _ in range(3):
            cards = d(resourceId=RID('date'), text=day)
            if cards.exists:
                cards.click(); return True
            try:
                d(resourceId=RID('date_Scroll')).swipe('left'); time.sleep(0.5)
            except Exception:
                break
    return False


def rows():
    """[(session number, 'Available N' / 'Waitlisted' / ..., ui element)] for the open day."""
    out = []
    for cell in d(resourceId=RID('tee_booking_table_view_cell')):
        try:
            name = cell.child(resourceId=RID('tee_booking_table_view_cell_session')).get_text()
            avail = cell.child(resourceId=RID('tee_booking_table_view_cell_available')).get_text()
        except Exception:
            continue
        m = re.search(r'(\d+)', name or '')
        if m:
            out.append((int(m.group(1)), avail or '', cell))
    return out


def pick(rs):
    by = {n: (a, c) for n, a, c in rs}
    free = lambda n: int((re.search(r'Available\s*(\d+)', by[n][0]) or [0, 0])[1]) if n in by else 0
    if free(3) >= 3: return 3, by[3][1], 'Session 3 (7:11-7:35)'
    if free(2) >= 3: return 2, by[2][1], 'Session 2 (6:39-7:03)'
    if 2 in by: return 2, by[2][1], 'Session 2 waitlist'
    return None, None, None


# ---------- CAPTCHA ----------
def captcha_png():
    img = d.screenshot()          # PIL image
    b = d(resourceId=RID('imageView1')).info['bounds']
    crop = img.crop((b['left'], b['top'], b['right'], b['bottom']))
    buf = io.BytesIO(); crop.save(buf, 'PNG')
    return base64.b64encode(buf.getvalue()).decode()


def on_captcha():
    return d(resourceId=RID('txt_captch')).exists


def captcha_loop(label, deadline):
    img = captcha_png()
    push(phase='captcha', session=label, img=img, capLen=5, msg='Type the CAPTCHA letters')
    log(f'CAPTCHA up for {label}. Waiting for Sham to type it.')
    again = time.time() + 5
    while now() < deadline:
        if time.time() > again:   # say it again every 5 s, so a restarted page gets the CAPTCHA back
            push(phase='captcha', session=label, img=img, capLen=5, msg='Type the CAPTCHA letters'); again = time.time() + 5
        c = call('/emu/cmd', timeout=5) or {}
        if c.get('t') == 'newcap':
            tap('btn_reload'); time.sleep(0.8)
            img = captcha_png(); push(img=img); log('New CAPTCHA shown.')
        elif c.get('t') == 'captcha':
            log(f'Typing the {len(c["s"])} letters into the app...')
            box = d(resourceId=RID('txt_captch'))
            box.set_text(c['s'])
            d.press('enter')
            if not d(resourceId=RID('txt_captch')).wait_gone(timeout=3):   # gone = accepted
                log('The app did not accept the letters.')
                img = captcha_png(); push(wrong=1, img=img)
                box.set_text('')
            else:
                log('Letters accepted.')
                return True
        time.sleep(0.25)
    return False


# ---------- main ----------
def main():
    t = now()
    golf = os.environ.get('TEST_DATE') if MODE in ('test', 'fulltest') else (t + timedelta(days=7)).strftime('%Y-%m-%d')
    if MODE == 'book' and t.strftime('%a') == 'Mon':
        log('Monday: no booking tonight (course closed on Mondays).'); push(phase='done', msg='No booking on Monday nights.'); return
    push(phase='starting', golf=golf, session='', msg='Starting the club app...')
    start_app()
    open_time = t.replace(hour=20, minute=30, second=0, microsecond=0) if MODE == 'book' else now()
    end = t.replace(hour=20, minute=45, second=0, microsecond=0) if MODE == 'book' else now() + timedelta(minutes=12)
    if not open_day(golf):
        log(f'Could not find {golf} in the app.'); push(phase='error', msg=f'The app does not show {golf}. Please book by hand.'); dump('no-day'); return
    open_time -= timedelta(seconds=15)   # start refreshing early: the club has opened a few seconds before 8:30
    while now() < open_time - timedelta(seconds=1):
        left = (open_time - now()).total_seconds()
        push(phase='waiting', msg=f'Signed in. Waiting for 8:30 PM IST ({int(left // 60)}:{int(left % 60):02d})')
        time.sleep(min(10, max(0.2, left - 1)))
    log('Opening the tee sheet...')
    label = None
    tries, said = 0, time.time() + 5
    while now() < end:
        tries += 1
        if time.time() > said:   # every 5 s, note what the app shows, so a late night can be explained
            shows = 'Tee Time Not Published' if d(textContains='Not Published').exists else 'no sessions yet'
            log(f'Still waiting: {tries} refreshes, the app shows "{shows}"', push_too=False); said = time.time() + 5
        rs = rows()
        if rs:
            n, cell, label = pick(rs)
            log(f'Sessions (after {tries} refreshes): ' + ', '.join(f'S{n} {a}' for n, a, _ in rs[:5]))
            if n:
                cell.click(); break
        open_day(golf); time.sleep(0.4)          # not published yet: tap the day again to refresh
    else:
        log('The tee sheet never opened.'); push(phase='error', msg='The tee sheet did not open by 8:45. Please check the app.'); return
    if not el('txt_captch', wait=8):
        dump('after-session'); log('No CAPTCHA screen after choosing the session.')
        if d(textContains='already exist').exists:
            log('The app says: Booking already exist.')
            push(phase='error', msg='You already have a booking that day, so the app will not book another.'); return
        push(phase='error', msg='The app did not show the CAPTCHA. Please book by hand.'); return
    d.watcher.stop()   # from here every bit of CPU goes to the booking (pop-ups are switched off anyway)
    if not captcha_loop(label, end):
        push(phase='error', msg='No letters typed by 8:45. Not booked.'); return
    push(phase='booking', msg='Letters accepted. Booking...')
    book_form(label)


PARTNERS = ['Janardan', 'Shammy']


def players():
    return [e.get_text() for e in d(resourceId=RID('tee_player_tvName'))]


def screen_text():
    try:
        return ' | '.join(t for t in re.findall(r'text="([^"]+)"', d.dump_hierarchy()) if t.strip())[:400]
    except Exception:
        return ''


def _bounds(n):
    x1, y1, x2, y2 = map(int, re.findall(r'\d+', n.get('bounds', '')))
    return (x1 + x2) // 2, (y1 + y2) // 2


def member_cells():
    """One screen read: {title: (checked, (x, y) of its tick box)} for the favourites list."""
    out = {}
    for cell in ET.fromstring(d.dump_hierarchy()).iter('node'):
        if cell.get('resource-id') != RID('player_table_view_cell'):
            continue
        title = box = None
        for n in cell.iter('node'):
            if n.get('resource-id') == RID('player_table_view_cell_title'):
                title = n.get('text') or ''
            elif n.get('resource-id') == RID('player_table_view_cell_check'):
                box = n
        if title and box is not None:
            out[title] = (box.get('checked') == 'true', _bounds(box))
    return out


def add_partners():
    tap('tee_booking_member_add_button', wait=5)
    el('player_table_view_cell_check', wait=8)
    cells = member_cells()
    for name in PARTNERS:
        hit = [(t, c) for t, c in cells.items() if name.lower() in t.lower()]
        if not hit:
            log(f'{name} is not in the favourites list.'); continue
        title, (checked, xy) = hit[0]
        if not checked:
            d.click(*xy)
    cells = member_cells()
    for name in PARTNERS:
        hit = [(t, c[0]) for t, c in cells.items() if name.lower() in t.lower()]
        if hit:
            log(f'Picked {hit[0][0].split()[0]}.' if hit[0][1] else f'Could not tick {name}.')
    tap('score_card_add_member', wait=3)
    el('tee_booking_user_save_button', wait=5)
    got = players()
    for _ in range(20):                 # wait for the list to show all three (up to 2 s)
        if len(got) >= 3:
            break
        time.sleep(0.1); got = players()
    log('Players now: ' + ', '.join(got))
    return got


def book_form(label):
    got = add_partners()
    if len(got) < 3:
        push(phase='error', msg='Could not add Janardan and Shammy. Finish in your phone app now.'); return
    if MODE == 'test':
        log('Test run: players added; stopping before SAVE. Nothing booked.')
        push(phase='done', msg='Test finished: 3 players on the form, stopped before SAVE. Nothing was booked.')
        return
    tap('tee_booking_user_save_button')
    log('SAVE pressed. Waiting for the club...')
    time.sleep(3)
    dump('after-save')
    said = screen_text()
    log('App says: ' + said)
    result = [p.strip() for p in said.split('|') if re.search(r'success|booked|waitlist|already|exist|fail|error|not', p, re.I)]
    push(phase='done', msg=f'{label}: ' + (result[-1] if result else 'finished. Check My Bookings in the app.'))


if __name__ == '__main__':
    try:
        main()
    except SystemExit:
        raise
    except Exception as e:
        dump('crash')
        log(f'Stopped: {e}')
        push(phase='error', msg='Something went wrong. Please book in the app by hand.')
        raise
