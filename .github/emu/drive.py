#!/usr/bin/env python3
"""Drive the BPGC Golf app on the emulator from a list of steps (steps.txt).

Steps, one per line:
  tap <text>        tap the element whose text or description contains <text> (case-insensitive)
  tapid <id>        tap the element whose resource-id ends with <id>
  taplast <text>    like tap, but the last match on screen (e.g. the button, not the title)
  typeedit <n> <env> type the value of <env> into the n-th text field
  typeid <id> <env> type the value of environment variable <env> into the field <id>
  wait <seconds>
  back
  dump <label>      save the screen's elements (text, ids, bounds) and a screenshot
The report holds the player's own club screens, so it is encrypted for Claude's key before it
reaches the (public) job log. Login values come from GitHub secrets and are never written out.
"""
import os, re, subprocess, sys, time, xml.etree.ElementTree as ET

OUT = sys.argv[2]
os.makedirs(OUT, exist_ok=True)
log = open(os.path.join(OUT, 'steps.log'), 'w')


def adb(*a, binary=False):
    r = subprocess.run(['adb', *a], capture_output=True, timeout=60)
    return r.stdout if binary else r.stdout.decode('utf-8', 'replace')


try:
    import uiautomator2 as u2   # reads the screen even while something animates (the app's live clock)
    U2 = u2.connect()
except Exception as e:
    U2 = None


def nodes(retry=3):
    x = ''
    if U2 is not None:
        try:
            x = U2.dump_hierarchy()
        except Exception as e:
            log.write(f'  (u2 dump failed: {e})\n')
    if not x:
        adb('shell', 'rm', '-f', '/sdcard/ui.xml')
        adb('shell', 'uiautomator', 'dump', '/sdcard/ui.xml')
        x = adb('shell', 'cat', '/sdcard/ui.xml')
    try:
        root = ET.fromstring(x[x.index('<'):])
    except Exception as e:
        log.write(f'  (screen read failed: {e})\n')
        return []
    ns = list(root.iter('node'))
    # Android's own "X isn't responding" popup (slow emulator): press Wait and look again.
    for n in ns:
        if n.get('resource-id', '').endswith('/aerr_wait') and retry:
            log.write('  (closed a "not responding" popup)\n')
            x, y = center(n)
            adb('shell', 'input', 'tap', str(x), str(y))
            time.sleep(2)
            return nodes(retry - 1)
    return ns


def center(n):
    a, b, c, d = map(int, re.findall(r'\d+', n.get('bounds', '[0,0][0,0]')))
    return (a + c) // 2, (b + d) // 2


def find(pred, tries=10):
    for _ in range(tries):
        for n in nodes():
            if pred(n):
                return n
        time.sleep(1.5)
    return None


def find_last(pred):
    for _ in range(10):
        m = [n for n in nodes() if pred(n)]
        if m:
            return m[-1]
        time.sleep(1.5)
    return None


def dump(label):
    lines = []
    for n in nodes():
        t, d, i = n.get('text', ''), n.get('content-desc', ''), n.get('resource-id', '')
        if n.get('password') == 'true':
            t = f'(password field, {len(t)} chars)'
        if t or d or (i and not i.startswith('android:')):
            lines.append(f"{i.split('/')[-1]:32} | {t[:80]:40} | {d[:60]:30} | {n.get('class','').split('.')[-1]} {n.get('bounds')}{' click' if n.get('clickable')=='true' else ''}")
    text = '\n'.join(lines)
    for var in ('BPGC_MOBILE', 'BPGC_PASSWORD'):
        if os.environ.get(var):
            text = text.replace(os.environ[var], f'({var})')
    open(os.path.join(OUT, f'{label}.txt'), 'w').write(text)
    open(os.path.join(OUT, f'{label}.png'), 'wb').write(adb('exec-out', 'screencap', '-p', binary=True))
    log.write(f'  saved {label} ({len(lines)} elements)\n')


def typeval(v):
    # adb input text: spaces as %s, everything shell-quoted
    adb('shell', 'input', 'text', "'" + v.replace("'", "'\\''").replace(' ', '%s') + "'")


for raw in open(sys.argv[1]):
    line = raw.strip()
    if not line or line.startswith('#'):
        continue
    cmd, _, arg = line.partition(' ')
    log.write(f'{time.strftime("%H:%M:%S")} {cmd} {arg if not cmd.startswith("type") else arg.split()[0]}\n')
    if cmd == 'wait':
        time.sleep(float(arg))
    elif cmd == 'back':
        adb('shell', 'input', 'keyevent', 'KEYCODE_BACK')
    elif cmd == 'dump':
        dump(arg)
    elif cmd == 'typeedit':   # typeedit <n> <env>: type into the n-th text field (from 1)
        k, var = arg.split()
        edits = [n for n in nodes() if n.get('class', '').endswith('EditText')]
        if len(edits) < int(k):
            log.write(f'  only {len(edits)} text fields\n')
            continue
        x, y = center(edits[int(k) - 1])
        adb('shell', 'input', 'tap', str(x), str(y))
        time.sleep(0.5)
        typeval(os.environ.get(var, ''))
    elif cmd == 'taplast':
        n = find_last(lambda n: arg.lower() in (n.get('text', '') + ' ' + n.get('content-desc', '')).lower())
        if n is None:
            log.write(f'  NOT FOUND: {arg}\n')
            continue
        x, y = center(n)
        adb('shell', 'input', 'tap', str(x), str(y))
    elif cmd in ('tap', 'tapid', 'typeid'):
        key = arg.split()[0] if cmd == 'typeid' else arg
        if cmd == 'tap':
            pred = lambda n: key.lower() in (n.get('text', '') + ' ' + n.get('content-desc', '')).lower()
        else:
            pred = lambda n: n.get('resource-id', '').endswith('/' + key) or n.get('resource-id', '') == key
        n = find(pred)
        if n is None:
            log.write(f'  NOT FOUND: {key}\n')
            dump(f'notfound-{re.sub(r"[^A-Za-z0-9]", "_", key)[:20]}')
            continue
        x, y = center(n)
        adb('shell', 'input', 'tap', str(x), str(y))
        if cmd == 'typeid':
            val = os.environ.get(arg.split()[1], '')
            for attempt in range(4):
                time.sleep(0.8)
                typeval(val)
                time.sleep(0.8)
                m = find(pred, tries=3)
                got = (m.get('text', '') if m is not None else '')
                hint = m.get('hint', '') if m is not None else ''
                filled = len(got) >= len(val) and got != hint and 'Mobile Number' not in got and got.strip() != ''
                log.write(f'  field now has {len(got)} chars (want {len(val)})\n')
                if filled:
                    break
                if m is not None:   # clear and retry
                    x, y = center(m)
                    adb('shell', 'input', 'tap', str(x), str(y))
                    adb('shell', 'input', 'keyevent', 'KEYCODE_MOVE_END')
                    for _ in range(len(got) + 2):
                        adb('shell', 'input', 'keyevent', 'KEYCODE_DEL')
    else:
        log.write('  unknown step\n')
    time.sleep(1)
# What the app said (toasts don't show in screen dumps): its own log lines
pid = adb('shell', 'pidof', 'in.golfez.bpgc').strip()
lc = adb('logcat', '-d', '-v', 'brief', *(['--pid', pid] if pid else []))
for var in ('BPGC_MOBILE', 'BPGC_PASSWORD'):
    if os.environ.get(var):
        lc = lc.replace(os.environ[var], f'({var})')
open(os.path.join(OUT, 'zz-applog.txt'), 'w').write(lc[-20000:])
log.close()
