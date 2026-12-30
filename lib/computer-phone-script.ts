/**
 * The command that shows the Brick computer's browser as a phone page while its owner holds it from a phone, and puts it back (items 26 and 27,
 * picture b-phone, approved 25 Dec): the site lays itself out for a phone, so the person can read it, type and tap.
 *
 * HOW. The browser's own DevTools (loopback) can tell each page that it is a small touch screen. That lasts only while the program that said
 * it stays connected, so `on` leaves a small one running: it switches every page, new tabs included, and makes the window fill the screen, so
 * the phone page is drawn at the left edge (the game shows that part and no other). The answer says where it starts and how tall it is: a bar
 * the browser keeps above a page even then is left out. Nothing is reloaded and nothing typed is lost. A site that
 * picks its layout on its own server shows it after the person reloads.
 *
 * IT CANNOT STAY ON. The program leaves when `off` asks it to (every way the computer goes back to Brick does), when nobody has asked for
 * `on` again for TTL seconds (the person's phone asks while it shows the page), and when the browser closes. Leaving, it clears the phone
 * setting and gives the window back; if it was killed, the pages lose the setting by themselves and `off` gives the window back.
 *
 * The same program answers two more questions for the address field, while the browser is theirs: `where` says the site of the page on screen
 * and whether the browser vouches for its connection, and `go` opens an address in that page. Keys cannot do that on a phone page: a window
 * that fills the screen has no address bar to take them, and they would reach the site.
 *
 * It runs as the image's own user, which the browser's DevTools answer anyway, and nothing on its command line is a secret. The script avoids
 * backticks and dollar-braces on purpose, so it sits in a plain template string without escaping (as the sign-ins script does).
 */
import { DEVTOOLS_CLIENT } from '@/lib/computer-browser-profile-script';

export type PhonePageAction = 'on' | 'off' | 'where' | 'go';

export interface PhonePagePlaces {
  /** The browser's DevTools address (loopback). */
  devtools: string;
  /** Folder for the program and its small files; empty = `.universe` in the user's home. */
  state: string;
}

export const PHONE_PAGE_PLACES: PhonePagePlaces = { devtools: '127.0.0.1:9222', state: '' };

/** The phone page's size in the browser's own pixels, kept inside what a phone is and what the computer's 1440 × 900 screen can hold. */
export const PHONE_WIDTH = { min: 320, max: 480 };
export const PHONE_HEIGHT = { min: 480, max: 900 };
/** How long the phone page stays with nobody asking for it again. */
export const PHONE_TTL_SECONDS = 90;

export interface PhoneSize {
  width: number;
  height: number;
}

/** The part of the computer's screen the phone page is drawn in: it starts at the left edge, `top` pixels down. */
export interface PhonePageArea extends PhoneSize {
  top: number;
}

const clamp = (value: number, range: { min: number; max: number }): number => Math.min(range.max, Math.max(range.min, Math.round(value)));

export function phoneSize(width: number, height: number): PhoneSize {
  return { width: clamp(width, PHONE_WIDTH), height: clamp(height, PHONE_HEIGHT) };
}

export function phonePageCommand(action: PhonePageAction, size: PhoneSize = { width: 390, height: 844 }, places: PhonePagePlaces = PHONE_PAGE_PLACES, ttl: number = PHONE_TTL_SECONDS, address: string = ''): string {
  const fit = phoneSize(size.width, size.height);
  // The address travels as base64: nothing a person types is ever part of the command's own words
  return PHONE_PAGE_SCRIPT.replace('__ADDRESS__', Buffer.from(address, 'utf8').toString('base64'))
    .replace('__ACTION__', action)
    .replace('__WIDE__', String(fit.width))
    .replace('__HIGH__', String(fit.height))
    .replace('__TTL__', String(Math.max(1, Math.round(ttl))))
    .replace('__DEVTOOLS__', places.devtools)
    .replace('__STATE__', places.state);
}

/** What the command said on its last line: the page it now shows (`on`), or that it is off; null when it did not do what it was asked. */
/** The site of the page on screen: its host, and whether the browser vouches for the connection; null when it is no web page or could not be read. */
export function readWhereAnswer(exitCode: number, stdout: string): { host: string; secure: boolean } | null {
  const line = stdout.split('\n').map((one) => one.trim()).filter((one) => one.startsWith('phone=')).at(-1) ?? '';
  const found = /^phone=2 secure=([01]) at=(https?:\/\/\S+)$/.exec(line);
  if (exitCode !== 0 || !found) return null;
  try {
    return { host: new URL(found[2]).host, secure: found[1] === '1' };
  } catch {
    return null;
  }
}

/** Whether `go` opened the address. */
export const readGoAnswer = (exitCode: number, stdout: string): boolean => exitCode === 0 && /^phone=2 go=1$/m.test(stdout);

export function readPhonePageAnswer(action: 'on' | 'off', exitCode: number, stdout: string): PhonePageArea | 'off' | null {
  const line = stdout.split('\n').map((one) => one.trim()).filter((one) => one.startsWith('phone=')).at(-1) ?? '';
  if (exitCode !== 0) return null;
  if (action === 'off') return line === 'phone=0 off=1' ? 'off' : null;
  const on = /^phone=1 w=([0-9]+) h=([0-9]+) y=([0-9]+)$/.exec(line);
  return on ? { width: Number(on[1]), height: Number(on[2]), top: Number(on[3]) } : null;
}

export const PHONE_PAGE_SCRIPT = String.raw`set -u
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
export PATH
ACTION="__ACTION__"
WIDE="__WIDE__"
HIGH="__HIGH__"
TTL="__TTL__"
DEVTOOLS="__DEVTOOLS__"
STATE="__STATE__"
ADDRESS="__ADDRESS__"
[ -n "$STATE" ] || STATE="$(getent passwd "$(id -u)" | cut -d: -f6)/.universe"
say() { echo "phone=$*"; }
umask 077
mkdir -p "$STATE" 2>/dev/null || { say "0 reason=folder"; exit 1; }
PROG="$STATE/phone-layout.py"
RUNNING="$STATE/phone.running"
# Whether this number is a copy of the program that keeps the page
ours() {
  case "$1" in ''|*[!0-9]*) return 1 ;; esac
  tr '\0' ' ' 2>/dev/null < "/proc/$1/cmdline" | grep -qF "python3 -I $PROG run "
}
# The program that is running, when the number written down still is one of ours
pid_now() {
  p="$(cut -d' ' -f1 "$RUNNING" 2>/dev/null)"
  ours "$p" || return 1
  echo "$p"
}
# Every copy, the one written down and any that two requests at once left beside it
all_now() {
  grep -la 'phone-layout.py' /proc/[0-9]*/cmdline 2>/dev/null | cut -d/ -f3 | while read -r n; do ours "$n" && echo "$n"; done
}
stop_it() {
  ps="$(all_now)"
  [ -n "$ps" ] || { rm -f "$RUNNING"; return 0; }
  kill -TERM $ps 2>/dev/null
  n=0
  while [ -n "$(all_now)" ]; do
    n=$((n+1))
    [ "$n" -ge 40 ] && { kill -KILL $(all_now) 2>/dev/null; break; }
    sleep 0.1
  done
  rm -f "$RUNNING"
}
# Written beside and moved into place: another request may be starting it this very moment
write_program() {
  cat > "$PROG.$$" <<'PYEND' && mv -f "$PROG.$$" "$PROG"
import base64, json, os, select, signal, socket, struct, sys, time, urllib.request
mode, address, state = sys.argv[1], sys.argv[2], sys.argv[3]
host, port = address.rsplit(":", 1)
port = int(port)
${DEVTOOLS_CLIENT}
until_file = os.path.join(state, "phone.until")
running_file = os.path.join(state, "phone.running")
# The windows this made fill the screen, and what each was before: kept on disk for a program that was killed
windows_file = os.path.join(state, "phone.windows")

class Events(Socket):
    """The same socket, with commands that do not wait for their answer and may be for one page."""
    def post(self, method, params=None, session=None):
        self.next += 1
        said = {"id": self.next, "method": method, "params": params or {}}
        if session:
            said["sessionId"] = session
        data = json.dumps(said).encode()
        mask = os.urandom(4)
        size = len(data)
        head = b"\x81" + (bytes([0x80 | size]) if size < 126 else (bytes([0x80 | 126]) + struct.pack(">H", size) if size < 65536 else bytes([0x80 | 127]) + struct.pack(">Q", size)))
        self.sock.sendall(head + mask + bytes(b ^ mask[i % 4] for i, b in enumerate(data)))
        return self.next

def connect():
    return Events(http("GET", "/json/version")["webSocketDebuggerUrl"])

def saved_windows():
    try:
        with open(windows_file) as handle:
            return json.load(handle)
    except (IOError, ValueError):
        return {}

def give_back(conn, windows):
    # A window that fills the screen cannot go straight to maximised
    for window, before in windows.items():
        conn.send("Browser.setWindowBounds", {"windowId": int(window), "bounds": {"windowState": "normal"}})
        if before != "normal":
            try:
                conn.send("Browser.setWindowBounds", {"windowId": int(window), "bounds": {"windowState": before}})
            except IOError:
                pass

if mode == "restore":
    windows = saved_windows()
    if windows:
        try:
            socket.create_connection((host, port), timeout=5).close()
            browser_runs = True
        except ConnectionRefusedError:
            # No browser to answer: there is no window to give back
            browser_runs = False
        if browser_runs:
            # A browser that runs and does not give a window back keeps the record (the script fails), so a later try can
            conn = connect()
            live = {}
            for target in conn.send("Target.getTargets").get("targetInfos") or []:
                if target.get("type") == "page":
                    window = str(conn.send("Browser.getWindowForTarget", {"targetId": target["targetId"]})["windowId"])
                    if window in windows:
                        live[window] = windows[window]
            give_back(conn, live)
        try:
            os.remove(windows_file)
        except OSError:
            pass
    sys.exit(0)

def front(url):
    page = Socket(url)
    # A page that is stuck answers nothing: it is not waited for long, so the others can still be asked
    page.sock.settimeout(1.5)
    # Asked from a world of our own: what the page's own JavaScript says about itself is never believed
    frame = page.send("Page.getFrameTree")["frameTree"]["frame"]["id"]
    world = page.send("Page.createIsolatedWorld", {"frameId": frame, "worldName": "universe"})["executionContextId"]
    return page.send("Runtime.evaluate", {"expression": "[document.visibilityState === 'visible', document.hasFocus()]", "contextId": world, "returnByValue": True})["result"]["value"]

def on_screen():
    """The page in front: the one with the person's focus, else the only one shown. None when that cannot be told."""
    pages = [one for one in http("GET", "/json/list") if one.get("type") == "page" and one.get("webSocketDebuggerUrl")]
    shown, silent = [], False
    for one in pages:
        try:
            visible, focused = front(one["webSocketDebuggerUrl"])
        except Exception:
            # A page that will not answer may be the one in front
            silent = True
            continue
        if visible and focused:
            return one
        if visible:
            shown.append(one)
    return shown[0] if len(shown) == 1 and not silent else None

if mode == "go":
    page = on_screen()
    # Only while the phone page is on: a hand back switches it off, and nothing is opened in a browser that is no longer theirs
    if not page or not os.path.exists(running_file):
        sys.exit(1)
    # Asked through the browser's own connection: a page that never finishes loading would hold up one of its own
    conn = connect()
    conn.sock.settimeout(5)
    session = conn.send("Target.attachToTarget", {"targetId": page["id"], "flatten": True})["sessionId"]
    asked = conn.post("Page.navigate", {"url": base64.b64decode(sys.argv[4]).decode("utf-8")}, session)
    try:
        while True:
            said = conn.receive()
            if said.get("id") == asked:
                # The browser refused it: nothing was opened
                if "error" in said:
                    sys.exit(1)
                break
    except socket.timeout:
        # A slow site: the browser has the address and goes on loading it
        pass
    sys.exit(0)

if mode == "where":
    page = on_screen()
    url = str((page or {}).get("url", ""))
    if not url.startswith(("http://", "https://")):
        sys.exit(1)
    # Secure only when the browser itself says so: an https page whose certificate it refused is not, nor is one it did not answer for
    secure = False
    if url.startswith("https://"):
        try:
            conn = Events(page["webSocketDebuggerUrl"])
            conn.sock.settimeout(2)
            conn.post("Security.enable")
            for _ in range(20):
                said = conn.receive()
                if said.get("method") == "Security.visibleSecurityStateChanged":
                    secure = said["params"]["visibleSecurityState"]["securityState"] == "secure"
                    break
        except Exception:
            pass
    parts = url.split("/")
    print("phone=2 secure=%d at=%s//%s" % (secure, parts[0], parts[2].split("@")[-1].split("?")[0].split("#")[0]))
    sys.exit(0)

wide, high, ttl = int(sys.argv[4]), int(sys.argv[5]), int(sys.argv[6])
leaving = []
signal.signal(signal.SIGTERM, lambda *_: leaving.append(True))
signal.signal(signal.SIGHUP, signal.SIG_IGN)

conn = connect()
windows = saved_windows()

def fill_screen(target):
    found = conn.send("Browser.getWindowForTarget", {"targetId": target})
    window, before = str(found["windowId"]), (found.get("bounds") or {}).get("windowState") or "normal"
    if before != "fullscreen":
        windows.setdefault(window, before)
        with open(windows_file, "w") as handle:
            json.dump(windows, handle)
        conn.send("Browser.setWindowBounds", {"windowId": int(window), "bounds": {"windowState": "fullscreen"}})

# How far down a page starts once its window fills the screen, read before the pages are told they are phones (they would answer as phones)
top, screen = 0, 900
open_pages = [one for one in http("GET", "/json/list") if one.get("type") == "page" and one.get("webSocketDebuggerUrl")]
for one in open_pages:
    fill_screen(one["id"])
if open_pages:
    time.sleep(0.6)
    try:
        value = Socket(open_pages[0]["webSocketDebuggerUrl"]).send("Runtime.evaluate", {"expression": "[outerHeight - innerHeight, outerHeight]", "returnByValue": True})["result"]["value"]
        # More than a few bars' worth is not a bar: the number is not believed
        if 0 <= value[0] <= 200 and value[1] >= 480:
            top, screen = int(value[0]), int(value[1])
    except Exception:
        pass
high = min(high, screen - top)
version = (conn.send("Browser.getVersion").get("product") or "Chrome/130.0").split("/")[-1].split(".")[0]
AGENT = "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/%s.0.0.0 Mobile Safari/537.36" % version
ABOUT = {"platform": "Android", "platformVersion": "10", "architecture": "", "model": "K", "mobile": True, "brands": [{"brand": "Chromium", "version": version}]}

asked = {}

def emulate(session):
    conn.post("Emulation.setDeviceMetricsOverride", {"width": wide, "height": high, "deviceScaleFactor": 1, "mobile": True, "screenWidth": wide, "screenHeight": high}, session)
    conn.post("Emulation.setTouchEmulationEnabled", {"enabled": True, "maxTouchPoints": 5}, session)
    conn.post("Emulation.setUserAgentOverride", {"userAgent": AGENT, "userAgentMetadata": ABOUT}, session)

def handle(message):
    method = message.get("method")
    if method == "Target.attachedToTarget":
        said = message["params"]
        session, info = said["sessionId"], said["targetInfo"]
        if info.get("type") == "page":
            emulate(session)
            asked[conn.post("Browser.getWindowForTarget", {"targetId": info["targetId"]})] = True
        # Every held target is let go, pages and the rest: none is left waiting on this program
        conn.post("Runtime.runIfWaitingForDebugger", None, session)
    elif message.get("id") in asked:
        del asked[message["id"]]
        found = message.get("result")
        if not found:
            return
        window, before = str(found["windowId"]), (found.get("bounds") or {}).get("windowState") or "normal"
        if before != "fullscreen":
            windows.setdefault(window, before)
            with open(windows_file, "w") as handle_:
                json.dump(windows, handle_)
            conn.post("Browser.setWindowBounds", {"windowId": int(window), "bounds": {"windowState": "fullscreen"}})

conn.post("Target.setAutoAttach", {"autoAttach": True, "waitForDebuggerOnStart": True, "flatten": True})
# Answered after every page that is already open has been said; one more round then answers after their commands
marker = None
first = conn.next
ready = False
try:
    while not leaving:
        try:
            if time.time() - os.path.getmtime(until_file) > ttl:
                break
        except OSError:
            break
        if not conn.buffer and not select.select([conn.sock], [], [], 0.25)[0]:
            continue
        message = conn.receive()
        handle(message)
        if not ready:
            if message.get("id") == first:
                marker = conn.post("Browser.getVersion")
            elif marker is not None and message.get("id") == marker:
                if asked:
                    marker = conn.post("Browser.getVersion")
                else:
                    ready = True
                    with open(running_file, "w") as handle_:
                        handle_.write("%d %sx%s %d %d\n" % (os.getpid(), sys.argv[4], sys.argv[5], high, top))
finally:
    try:
        with open(running_file) as handle_:
            if handle_.read().split(" ")[0] == str(os.getpid()):
                os.remove(running_file)
    except (IOError, OSError):
        pass
    try:
        # A fresh connection: the one above may hold answers nobody reads
        last = connect()
        give_back(last, windows)
        os.remove(windows_file)
    except Exception:
        pass
PYEND
}
case "$ACTION" in
on)
  touch "$STATE/phone.until" || { say "0 reason=folder"; exit 1; }
  if pid_now >/dev/null && [ "$(cut -d' ' -f2 "$RUNNING" 2>/dev/null)" = "$WIDE"x"$HIGH" ]; then say "1 w=$WIDE h=$(cut -d' ' -f3 "$RUNNING") y=$(cut -d' ' -f4 "$RUNNING")"; exit 0; fi
  stop_it
  command -v python3 >/dev/null 2>&1 || { say "0 reason=python"; exit 1; }
  write_program || { say "0 reason=folder"; exit 1; }
  nohup setsid python3 -I "$PROG" run "$DEVTOOLS" "$STATE" "$WIDE" "$HIGH" "$TTL" >"$STATE/phone.log" 2>&1 </dev/null &
  started=$!
  n=0
  until [ -s "$RUNNING" ]; do
    n=$((n+1))
    if [ "$n" -ge 60 ] || ! kill -0 "$started" 2>/dev/null; then
      kill -TERM "$started" 2>/dev/null
      say "0 reason=browser"; exit 1
    fi
    sleep 0.1
  done
  say "1 w=$WIDE h=$(cut -d' ' -f3 "$RUNNING") y=$(cut -d' ' -f4 "$RUNNING")"
  ;;
off)
  stop_it
  # Left filling the screen only when the program was killed before it could give the window back
  if [ -s "$STATE/phone.windows" ]; then
    write_program && python3 -I "$PROG" restore "$DEVTOOLS" "$STATE" >/dev/null 2>&1 || { say "0 reason=window"; exit 1; }
  fi
  say "0 off=1"
  ;;
where)
  write_program || { say "0 reason=folder"; exit 1; }
  python3 -I "$PROG" where "$DEVTOOLS" "$STATE" 2>/dev/null || { say "0 reason=browser"; exit 1; }
  ;;
go)
  write_program || { say "0 reason=folder"; exit 1; }
  python3 -I "$PROG" go "$DEVTOOLS" "$STATE" "$ADDRESS" >/dev/null 2>&1 || { say "0 reason=browser"; exit 1; }
  say "2 go=1"
  ;;
*) say "0 reason=action"; exit 1 ;;
esac
`;
