/**
 * The command that keeps the sign-ins the OWNER made in their Brick's browser, and puts them back for a later job (the Brick page's "Open browser": "A sign-in made here
 * can be used in any job Brick does"). Every job's browser is emptied when the job ends (`universe-clean`), so without this a sign-in the owner made themselves would be gone
 * with their own session.
 *
 * WHAT IS KEPT. The browser's cookies, read from its own DevTools as the owner's session ends, and nothing else: no profile folder, no history, no page. A site that keeps its
 * sign-in somewhere else than cookies is not carried over.
 *
 * WHERE. In a folder that belongs to root and is closed to everyone else (`/var/lib/universe/owner-signins`, one file per person, 0600), next to the parked browsers of paused
 * jobs (lib/computer-browser-profile-script): no agent can read it, it is outside the home folder (so never in the Files list or a cold-storage copy) and it goes with the machine.
 *
 * HOW. `keep` removes the old file FIRST and then writes what the browser holds now: a sign-out the owner made is never undone by an older copy, and a read that fails loses
 * sign-ins rather than bring old ones back. `load` puts the cookies into the running browser. Nothing in the command line is a secret.
 */
import { DEVTOOLS_CLIENT } from '@/lib/computer-browser-profile-script';

export type OwnerSignInsAction = 'keep' | 'load';

export interface OwnerSignInsPlaces {
  /** Root-only folder, one file per person. */
  root: string;
  /** The browser's DevTools address (loopback). */
  devtools: string;
  /** Seconds to wait for the browser to answer. */
  answerWait: number;
}

export const OWNER_SIGNINS_PLACES: OwnerSignInsPlaces = { root: '/var/lib/universe/owner-signins', devtools: '127.0.0.1:9222', answerWait: 15 };

/** A person id that may be written into the command: anything else is refused before a command is made. */
const PERSON_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export const isSafePersonId = (id: string): boolean => PERSON_ID.test(id);

export function ownerSignInsCommand(action: OwnerSignInsAction, personId: string, places: OwnerSignInsPlaces = OWNER_SIGNINS_PLACES): string {
  if (!isSafePersonId(personId)) throw new Error('Not a person id');
  return OWNER_SIGNINS_SCRIPT.replace('__ACTION__', action)
    .replace('__PERSON__', personId)
    .replace('__ROOT__', places.root)
    .replace('__DEVTOOLS__', places.devtools)
    .replace('__ANSWER_WAIT__', String(Math.max(1, Math.round(places.answerWait))));
}

/** The last line the command printed: how many cookies it kept or put back, or null when it did not do what it was asked. */
export function readOwnerSignInsAnswer(exitCode: number, stdout: string): { cookies: number } | null {
  const line = stdout.split('\n').map((one) => one.trim()).filter((one) => one.startsWith('signins=')).at(-1) ?? '';
  const done = /^signins=1 cookies=([0-9]+)$/.exec(line);
  return exitCode === 0 && done ? { cookies: Number(done[1]) } : null;
}

export const OWNER_SIGNINS_SCRIPT = String.raw`set -u
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
export PATH
ACTION="__ACTION__"
PERSON="__PERSON__"
ROOT="__ROOT__"
DEVTOOLS="__DEVTOOLS__"
ANSWER_WAIT="__ANSWER_WAIT__"
say() { echo "signins=$*"; }
[ "$(id -u)" = "0" ] || { say "0 reason=not_root"; exit 1; }
umask 077
PARENT="$(dirname "$ROOT")"
mkdir -p "$PARENT" && chown root:root "$PARENT" && chmod 0755 "$PARENT" || { say "0 reason=folder"; exit 1; }
if [ -L "$ROOT" ] || { [ -e "$ROOT" ] && [ ! -d "$ROOT" ]; }; then rm -f "$ROOT"; fi
mkdir -p "$ROOT" && chown root:root "$ROOT" && chmod 0700 "$ROOT" || { say "0 reason=folder"; exit 1; }
[ "$(stat -c '%u %a' "$ROOT" 2>/dev/null)" = "0 700" ] || { say "0 reason=folder"; exit 1; }
python3 - "$ACTION" "$ROOT/$PERSON.json" "$DEVTOOLS" "$ANSWER_WAIT" <<'PYEND'
import base64, json, os, socket, struct, sys, time, urllib.request
mode, path, address, wait = sys.argv[1], sys.argv[2], sys.argv[3], int(sys.argv[4])
host, port = address.rsplit(":", 1)
port = int(port)
${DEVTOOLS_CLIENT}
def connect():
    deadline = time.time() + wait
    while True:
        try:
            return browser()
        except Exception:
            if time.time() >= deadline:
                raise
            time.sleep(0.5)

if mode == "keep":
    # The old copy goes first: a sign-out made since is never undone by it
    if os.path.lexists(path):
        os.remove(path)
    cookies = connect().send("Storage.getCookies").get("cookies") or []
    if cookies:
        with open(path + ".new", "w") as handle:
            json.dump({"cookies": cookies}, handle)
        os.replace(path + ".new", path)
    print("signins=1 cookies=%d" % len(cookies))
    sys.exit(0)

if not os.path.isfile(path):
    print("signins=1 cookies=0")
    sys.exit(0)
with open(path) as handle:
    cookies = [item for item in json.load(handle).get("cookies") or [] if isinstance(item, dict) and item.get("name") is not None]
if not cookies:
    print("signins=1 cookies=0")
    sys.exit(0)
ready = []
for item in cookies:
    one = dict((name, item[name]) for name in ALLOWED if name in item)
    if not item.get("session") and isinstance(item.get("expires"), (int, float)) and item["expires"] > 0:
        one["expires"] = item["expires"]
    ready.append(one)
connection = connect()
put = 0
try:
    connection.send("Storage.setCookies", {"cookies": ready})
    put = len(ready)
except Exception:
    # One cookie the browser will not take must not lose the others
    for one in ready:
        try:
            connection.send("Storage.setCookies", {"cookies": [one]})
            put += 1
        except Exception:
            pass
print("signins=1 cookies=%d" % put)
PYEND
`;
