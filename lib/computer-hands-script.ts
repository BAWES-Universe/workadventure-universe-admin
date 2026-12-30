/**
 * The shell Orbit sends to a Brick's computer for the Brick's own steps (lib/computer-hands). Sent with every call, like the take-over
 * fence (lib/computer-fence-script): no new image, and Orbit and the computer can never be of two versions.
 *
 * HOW A STEP RUNS. Each command runs under a small runner in its own session, carrying its job, its step and its number in its
 * environment. The runner adopts whatever the command leaves behind (it is their "subreaper"), so a program that makes a session of
 * its own or clears its environment still stands below it. Output goes to files in `$HOME/.universe/hands/<job>/<step>/`, so a long
 * command does not hold the request open: the answer says it is still running and a later look reads it. Nothing runs before the
 * runner has claimed the step (`go`), and a step that was never claimed can be claimed as "never ran" for good.
 *
 * HOW A STEP ENDS EARLY (Stop, Pause, take over). First the job's gate is moved up to the number Orbit decided on: a command still on
 * its way reads the gate and does not start. Then everything of the steps at or under it is killed: as root, then as the normal user
 * (root cannot read what the agent's processes are on a real computer), and both must find nothing left.
 *
 * WHAT IS NOT COVERED: a program handed to a service that was already running (cron, a service manager) is not below the runner and
 * need not carry its marks. Words for the person must not promise more than that. A take over also runs the fence, which stops it.
 *
 * The scripts avoid backticks and dollar-braces so they sit in a plain template string without escaping.
 */

import { createHash } from 'node:crypto';
import { HELD_EXIT, PROBE_CLICK, PROBE_FOCUS, SECRET_EXIT, SECRET_FIELD } from '@/lib/computer-hands-guard';

/** A step id: the caller's own, safe as a folder name and in a command. */
export const STEP_ID = /^[A-Za-z0-9_-]{1,64}$/;
const JOB_ID = /^[A-Za-z0-9-]{8,64}$/;

/** The most of one output that is kept: its start and its end, with a line between that says how much is left out. */
export const OUTPUT_KEPT = 60_000;
/** A picture of the screen is wanted whole: the most that still fits in one answer of the provider's (it cuts at 512 KB, and the report encodes it once more). */
export const PICTURE_KEPT = 360_000;

export const quote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;
const b64 = (s: string): string => Buffer.from(s, 'utf8').toString('base64');

function checked(jobId: string, stepId?: string): void {
  if (!JOB_ID.test(jobId) || (stepId !== undefined && !STEP_ID.test(stepId))) throw new Error('Not a job or a step');
}

const whole = (n: number): number => {
  if (!Number.isSafeInteger(n) || n < 0) throw new Error('Not a number');
  return n;
};

const folders = (jobId: string) => `d="$HOME/.universe/hands/${jobId}"`;

/** Reads the gate: the number up to which the job's steps are closed. */
const READ_GATE = `gate=0; [ -s "$d/gate" ] && read -r gate < "$d/gate"; `;

/** Ends the line without starting anything when the step's number is at or under the gate. */
const gated = (seq: number) => `${READ_GATE}[ ${whole(seq)} -gt "$gate" ] || { echo hand=cut; exit 0; }; `;

/**
 * What runs inside the step's own session. Arguments: the step's folder, the seconds it may take, the gate file, the step's number.
 * It writes down who it is (process, this boot, the tick it started at), so its number is never taken for another program's, and only
 * then claims the step. It stays while anything the command started is still running.
 */
export const RUNNER = `import ctypes, os, signal, subprocess, sys, time

folder, limit, gate, seq = sys.argv[1], float(sys.argv[2]), sys.argv[3], int(sys.argv[4])
try:
    ctypes.CDLL(None).prctl(36, 1, 0, 0, 0)
except Exception:
    pass


def fields(pid):
    with open("/proc/%s/stat" % pid) as handle:
        text = handle.read()
    return text[text.rfind(")") + 2:].split()


def write(name, text):
    with open(folder + "/" + name + ".new", "w") as handle:
        handle.write(text)
    os.rename(folder + "/" + name + ".new", folder + "/" + name)


def below():
    up = {}
    for name in os.listdir("/proc"):
        if name.isdigit():
            try:
                row = fields(name)
                if row[0] not in ("Z", "X"):
                    up[int(name)] = int(row[1])
            except Exception:
                pass
    found = set([os.getpid()])
    grew = True
    while grew:
        more = set(p for p, q in up.items() if q in found) - found
        grew = bool(more)
        found |= more
    return found - set([os.getpid()])


with open("/proc/sys/kernel/random/boot_id") as handle:
    boot = handle.read().strip()
write("sid", "%d %s %s" % (os.getpid(), boot, fields(os.getpid())[19]) + chr(10))
try:
    os.mkdir(folder + "/go")
except OSError:
    sys.exit(0)
try:
    with open(gate) as handle:
        closed = int(handle.read().strip() or 0)
except Exception:
    closed = 0
if seq <= closed:
    os.mkdir(folder + "/go/never")
    sys.exit(0)

with open(folder + "/out", "wb") as out, open(folder + "/err", "wb") as err:
    child = subprocess.Popen(["bash", folder + "/cmd"], stdin=subprocess.DEVNULL, stdout=out, stderr=err, preexec_fn=os.setpgrp, cwd=os.environ.get("HOME") or None)
deadline = time.monotonic() + limit
code = None
late = False
while True:
    try:
        pid, status = os.waitpid(-1, os.WNOHANG if code is None else 0)
    except ChildProcessError:
        break
    if pid == 0:
        if not late and time.monotonic() >= deadline:
            late = True
            write("timedout", "1" + chr(10))
            for attempt in range(40):
                left = below()
                if not left:
                    break
                for victim in left:
                    try:
                        os.kill(victim, signal.SIGKILL)
                    except Exception:
                        pass
                time.sleep(0.05)
        time.sleep(0.05)
        continue
    if pid == child.pid:
        code = os.WEXITSTATUS(status) if os.WIFEXITED(status) else 128 + os.WTERMSIG(status)
        write("rc", str(code) + chr(10))
`;

/** Whether the runner written down in `$s/sid` is still that runner: same boot, same process number, started at the same tick. */
const ALIVE = `alive() { p=; b=; t=; [ -s "$s/sid" ] && read -r p b t < "$s/sid"; [ -n "$t" ] && [ "$b" = "$(cat /proc/sys/kernel/random/boot_id)" ] && [ "$(awk '{ if ($3 != "Z") print $22 }' "/proc/$p/stat" 2>/dev/null)" = "$t" ]; }`;

/** Waits up to `wait` seconds for the step in `$s`, then says how it stands and what it wrote. */
function report(wait: number, kept: number): string {
  const half = Math.floor(kept / 2);
  return `${ALIVE}
i=0; while [ ! -e "$s/rc" ] && [ ! -d "$s/go/never" ] && [ $i -lt ${whole(wait) * 10} ]; do
  if [ $((i % 10)) -eq 9 ] && ! alive; then sleep 0.2; break; fi
  sleep 0.1; i=$((i+1))
done
if [ -e "$s/rc" ]; then echo hand=done; echo "rc=$(cat "$s/rc")"
elif [ -d "$s/go/never" ]; then echo hand=never
elif alive; then echo hand=running
elif [ ! -d "$s/go" ]; then echo hand=unstarted
else echo hand=lost; fi
[ -e "$s/timedout" ] && echo timedout=1
clip() { f="$1"; [ -f "$f" ] || return 0; n=$(stat -c%s "$f" 2>/dev/null || echo 0); if [ "$n" -le ${kept} ]; then base64 -w0 < "$f"; else { head -c ${half} "$f"; printf '\\n[... %s bytes left out ...]\\n' $((n - ${kept})); tail -c ${half} "$f"; } | base64 -w0; fi; }
echo "out=$(clip "$s/out")"
echo "err=$(clip "$s/err")"`;
}

export interface RunSpec {
  jobId: string;
  stepId: string;
  seq: number;
  command: string;
  /** The command is ended after this long. */
  timeoutSeconds: number;
  /** How long this call waits for it before it answers that it is still running. */
  waitSeconds: number;
  kept?: number;
}

/** Starts a command once (a folder that is already there is never started again) and reports on it. */
export function runCommand(spec: RunSpec): string {
  checked(spec.jobId, spec.stepId);
  const { jobId, stepId } = spec;
  const sum = createHash('sha256').update(spec.command, 'utf8').digest('hex');
  return `# universe-hand run
${folders(jobId)}; s="$d/${stepId}"
mkdir -p "$d" || { echo hand=failed; exit 0; }
exec 9>"$d/gate.lock" || { echo hand=failed; exit 0; }
flock -s 9
${gated(spec.seq)}
if mkdir "$s" 2>/dev/null; then
  if echo ${whole(spec.seq)} > "$s/seq" && printf '%s' '${b64(spec.command)}' | base64 -d > "$s/cmd.new" && [ "$(sha256sum < "$s/cmd.new" | cut -d' ' -f1)" = ${sum} ] && mv "$s/cmd.new" "$s/cmd"; then
    UNIVERSE_HAND_JOB=${jobId} UNIVERSE_HAND_STEP=${stepId} UNIVERSE_HAND_SEQ=${whole(spec.seq)} setsid python3 -c ${quote(RUNNER)} "$s" ${whole(spec.timeoutSeconds)} "$d/gate" ${whole(spec.seq)} < /dev/null > /dev/null 2>&1 9>&- &
    runner=$!
    n=0; while [ ! -d "$s/go" ] && kill -0 "$runner" 2>/dev/null && [ $n -lt 100 ]; do sleep 0.05; n=$((n+1)); done
    [ -d "$s/go" ] || kill -0 "$runner" 2>/dev/null || { mkdir "$s/go" 2>/dev/null && mkdir "$s/go/never"; }
  else
    rm -f "$s/cmd.new"; mkdir "$s/go" 2>/dev/null && mkdir "$s/go/never"
    echo hand=never; exit 0
  fi
fi
flock -u 9
${report(spec.waitSeconds, spec.kept ?? OUTPUT_KEPT)}
`;
}

/** Looks at a command started before: never starts anything. */
export function checkCommand(jobId: string, stepId: string, waitSeconds: number, kept: number = OUTPUT_KEPT): string {
  checked(jobId, stepId);
  return `# universe-hand check
${folders(jobId)}; s="$d/${stepId}"
[ -d "$s" ] || { echo hand=gone; exit 0; }
${report(waitSeconds, kept)}
`;
}

/** Claims a step that nothing of was found on the computer, so it can never start: then it is true that it never ran. */
export function neverCommand(jobId: string, stepId: string): string {
  checked(jobId, stepId);
  return `# universe-hand never
${folders(jobId)}; s="$d/${stepId}"
mkdir -p "$d" || exit 1
exec 9>"$d/gate.lock" || exit 1
flock -x 9
mkdir -p "$s" || exit 1
mkdir "$s/go" 2>/dev/null && mkdir "$s/go/never"
${report(0, OUTPUT_KEPT)}
`;
}

/**
 * Moves the job's gate up to `seq` and prints the runners of the steps at or under it, for the kill that follows. With a step named,
 * the gate stays where it is: that step is claimed as never run if nothing has started it, and only its runner is printed.
 */
export function gateCommand(jobId: string, seq: number, stepId?: string): string {
  checked(jobId, stepId);
  const move =
    stepId === undefined
      ? // Written aside and moved over, so a full disk never leaves an empty gate
        `[ ${whole(seq)} -gt "$gate" ] && { echo ${whole(seq)} > "$d/gate.new" && mv -f "$d/gate.new" "$d/gate"; }`
      : `mkdir -p "$d/${stepId}" && mkdir "$d/${stepId}/go" 2>/dev/null && mkdir "$d/${stepId}/go/never"`;
  const which = stepId === undefined ? '"$d"/*/' : `"$d/${stepId}/"`;
  const proof = stepId === undefined ? `${READ_GATE}[ "$gate" -ge ${whole(seq)} ] && echo gate=ok` : 'echo gate=ok';
  return `# universe-hand gate
${folders(jobId)}; mkdir -p "$d" || exit 1
exec 9>"$d/gate.lock" || exit 1
flock -x 9
${READ_GATE}
${move}
for s in ${which}; do n=0; [ -f "$s/seq" ] && read -r n < "$s/seq"; [ "\${n:-0}" -le ${whole(seq)} ] && [ -s "$s/sid" ] && echo "sid=$(cat "$s/sid")"; done
${proof}
`;
}

export interface Runner {
  pid: number;
  boot: string;
  start: number;
}

export const sessionsOf = (stdout: string): Runner[] =>
  [...stdout.matchAll(/(?:^|\n)sid=([1-9]\d{0,9}) ([0-9a-f-]{36}) (\d{1,18})(?=\n|$)/g)].map((m) => ({ pid: Number(m[1]), boot: m[2], start: Number(m[3]) }));

/**
 * Kills every process of the job's steps at or under `seq` (or of one step), with everything they started: what stands below their
 * runners, what is in their sessions and what carries their marks. Run as root and then as the normal user. Prints `left=N`: what is
 * still running, plus what appeared since the steps began and cannot be read (not proved to be anything else).
 */
export function killCommand(jobId: string, seq: number, runners: Runner[], stepId?: string): string {
  checked(jobId, stepId);
  const listed = runners.map((r) => {
    if (!/^[0-9a-f-]{36}$/.test(r.boot)) throw new Error('Not a boot');
    return `(${whole(r.pid)},"${r.boot}",${whole(r.start)})`;
  });
  return `# universe-hand kill
python3 - <<'UNIVERSE_HAND_END'
import os, signal, time

JOB = b"UNIVERSE_HAND_JOB=${jobId}"
STEP = ${stepId === undefined ? 'None' : `b"UNIVERSE_HAND_STEP=${stepId}"`}
MOST = ${whole(seq)}
LISTED = [${listed.join(',')}]


def stat(pid):
    try:
        with open("/proc/%d/stat" % pid, "rb") as handle:
            text = handle.read().decode("utf-8", "replace")
        f = text[text.rfind(")") + 2:].split()
        return (f[0], int(f[1]), int(f[3]), int(f[19]), int(f[6]))
    except Exception:
        return None


def environ(pid):
    try:
        with open("/proc/%d/environ" % pid, "rb") as handle:
            return handle.read().split(b"\\0")
    except Exception:
        return None


def marked(env):
    if env is None or JOB not in env or (STEP is not None and STEP not in env):
        return False
    for part in env:
        if part.startswith(b"UNIVERSE_HAND_SEQ="):
            try:
                return int(part[18:]) <= MOST
            except ValueError:
                return True
    return True


def table():
    out = {}
    for name in os.listdir("/proc"):
        if name.isdigit():
            row = stat(int(name))
            if row and row[0] not in ("Z", "X"):
                out[int(name)] = row
    return out


with open("/proc/sys/kernel/random/boot_id") as handle:
    BOOT = handle.read().strip()
# A runner of this boot, unless its number has gone to another program since. One that has ended still names its session, whose
# members keep the number from being given out again
RUNNERS, SESSIONS = set(), set()
SINCE = None
for pid, boot, start in LISTED:
    if boot != BOOT:
        continue
    SINCE = start if SINCE is None else min(SINCE, start)
    row = stat(pid)
    if row is None:
        SESSIONS.add(pid)
    elif row[3] == start:
        SESSIONS.add(pid)
        RUNNERS.add(pid)


def mine(rows):
    found = set()
    pid = os.getpid()
    while pid > 1 and pid not in found:
        found.add(pid)
        pid = rows.get(pid, ("", 0, 0, 0, 0))[1]
    return found


def victims():
    rows = table()
    found = set(p for p, row in rows.items() if (row[2] in SESSIONS and row[3] >= (SINCE or 0)) or p in RUNNERS or marked(environ(p)))
    grew = True
    while grew:
        more = set(p for p, row in rows.items() if row[1] in found) - found
        grew = bool(more)
        found |= more
    return found - mine(rows) - set([1])


def blind():
    # Programs of this user that appeared since the steps began, stand below nothing older, and will not say what they are
    if SINCE is None:
        return 0
    rows = table()
    skip = mine(rows) | victims()
    count = 0
    for pid, row in rows.items():
        if pid == 1 or pid in skip or row[3] < SINCE or row[4] & 0x00200000:
            continue
        try:
            if os.stat("/proc/%d" % pid).st_uid != os.geteuid():
                continue
        except Exception:
            continue
        if environ(pid) is not None:
            continue
        up, seen = row[1], set([pid])
        while up > 1 and up in rows and up not in seen:
            if rows[up][3] < SINCE:
                break
            seen.add(up)
            up = rows[up][1]
        else:
            count += 1
    return count


def send(pids, how):
    for pid in pids:
        try:
            os.kill(pid, how)
        except Exception:
            pass


left = victims()
for attempt in range(8):
    if not left:
        break
    # Held still first, so nothing starts another or slips out from under its runner while they are being found
    held = set()
    for turn in range(5):
        new = left - held
        if not new:
            break
        send(new, signal.SIGSTOP)
        held |= new
        left |= victims()
    send(left - RUNNERS, signal.SIGKILL)
    send(left & RUNNERS, signal.SIGKILL)
    time.sleep(0.15)
    left = victims()
print("left=%d" % (len(left) + blind()))
UNIVERSE_HAND_END
`;
}

/** The output folders of an ended job go; its gate stays, so a command that was still on its way never runs (the folder goes a week later). */
export function tidyCommand(jobId: string): string {
  checked(jobId);
  return `# universe-hand tidy
${folders(jobId)}; find "$d" -mindepth 1 -maxdepth 1 ! -name gate ! -name gate.lock -exec rm -rf {} + 2>/dev/null
find "$HOME/.universe/hands" -mindepth 1 -maxdepth 1 -type d -mtime +7 -exec rm -rf {} + 2>/dev/null
:
`;
}

/** How much of a file one command carries (a command's body is capped at 1 MB, one shell argument at 128 KB). */
export const PUT_PIECE = 90_000;

/** A path as the computer's home sees it: `~/x` is `x` in the home folder, never a folder named `~`. */
const inHome = (path: string): string => quote(path.replace(/^~(?=\/|$)/, '.'));

/** One step's part of a file that is sent in several: which file it belongs to, where it goes in it and, with the last, what the whole must be. */
export interface PutPart {
  upload: string;
  offset: number;
  sha256?: string;
}

/**
 * The commands that write a file, in order. Every one takes the job's lock and looks at the gate, so a take over waits for a write or
 * the write sees the take over. The file is put together aside and moved into place only when its checksum is right, so what was there
 * before is never left half written. A link is followed; the file keeps its mode. The last command prints `sha=` and `size=`.
 */
export function putCommands(jobId: string, stepId: string, seq: number, path: string, bytes: Buffer, part?: PutPart): string[] {
  checked(jobId, stepId);
  if (part) checked(jobId, part.upload);
  const head = `# universe-hand put
cd "$HOME" || exit 1; ${folders(jobId)}; mkdir -p "$d" || exit 1
exec 9>"$d/gate.lock" || exit 1
flock -s 9
${gated(seq)}
`;
  const piece = `"$d/${stepId}.b64"`;
  const whole_ = `"$d/${part?.upload ?? stepId}.part"`;
  const data = bytes.toString('base64');
  const out = [`${head}: > ${piece} && echo hand=done`];
  for (let at = 0; at < data.length; at += PUT_PIECE) out.push(`${head}printf '%s' '${data.slice(at, at + PUT_PIECE)}' >> ${piece} && echo hand=done`);

  const offset = whole(part?.offset ?? 0);
  const start = offset === 0 ? `: > ${whole_}` : `[ "$(stat -c%s ${whole_} 2>/dev/null)" = ${offset} ]`;
  const add = `${start} && base64 -d ${piece} >> ${whole_} && [ "$(stat -c%s ${whole_})" = ${offset + bytes.length} ] && rm -f ${piece}`;
  const want = part ? part.sha256 : createHash('sha256').update(bytes).digest('hex');
  if (want === undefined) {
    out.push(`${head}${add} && echo hand=done && echo "size=${offset + bytes.length}"`);
    return out;
  }
  if (!/^[0-9a-f]{64}$/.test(want)) throw new Error('Not a checksum');
  out.push(`${head}to=${inHome(path)}; [ -L "$to" ] && to=$(readlink -f -- "$to")
tmp="$to.universe-part-${stepId}"
if ${add} && [ "$(sha256sum < ${whole_} | cut -d' ' -f1)" = ${want} ] && [ ! -d "$to" ] && mkdir -p -- "$(dirname -- "$to")" \\
  && cat ${whole_} > "$tmp" && [ "$(sha256sum < "$tmp" | cut -d' ' -f1)" = ${want} ] && { [ ! -e "$to" ] || chmod --reference="$to" -- "$tmp"; } && mv -f -- "$tmp" "$to"; then
  rm -f ${whole_}; echo hand=done; echo "sha=$(sha256sum < "$to" | cut -d' ' -f1)"; echo "size=$(stat -c%s -- "$to")"
else
  rm -f -- "$tmp"; echo hand=failed
fi`);
  return out;
}

/** Reads a piece of a file: `size=`, `sha=` (of the whole file, with the first piece) and `data=` in base64. */
export function getCommand(path: string, offset: number, length: number): string {
  const file = inHome(path);
  return `# universe-hand get
cd "$HOME" || exit 1
[ -f ${file} ] && [ -r ${file} ] || { echo hand=gone; exit 0; }
echo hand=done
echo "size=$(stat -c%s -- ${file})"
${whole(offset) === 0 ? `echo "sha=$(sha256sum < ${file} | cut -d' ' -f1)"\n` : ''}echo "data=$(tail -c +${offset + 1} -- ${file} | head -c ${whole(length)} | base64 -w0)"
`;
}

export interface Report {
  /** never: claimed as never run. unstarted: nothing has claimed it yet. lost: it ran and nothing says how it ended. gone: no folder of it. */
  hand: 'done' | 'running' | 'lost' | 'gone' | 'cut' | 'failed' | 'never' | 'unstarted';
  exitCode?: number;
  timedOut?: boolean;
  stdout?: string;
  stderr?: string;
  sha256?: string;
  size?: number;
  data?: string;
}

/** What a step's command printed, or null when it printed nothing of ours (the command did not run to its report). */
export function parseReport(stdout: string): Report | null {
  const line = (key: string): string | undefined => new RegExp(`(?:^|\\n)${key}=([^\\n]*)`).exec(stdout)?.[1];
  const hand = line('hand');
  if (hand !== 'done' && hand !== 'running' && hand !== 'lost' && hand !== 'gone' && hand !== 'cut' && hand !== 'failed' && hand !== 'never' && hand !== 'unstarted') return null;
  const report: Report = { hand };
  const rc = line('rc');
  if (rc !== undefined && /^\d{1,3}$/.test(rc)) report.exitCode = Number(rc);
  if (line('timedout') === '1') report.timedOut = true;
  const out = line('out');
  if (out !== undefined) report.stdout = Buffer.from(out, 'base64').toString('utf8');
  const err = line('err');
  if (err !== undefined) report.stderr = Buffer.from(err, 'base64').toString('utf8');
  const sha = line('sha');
  if (sha !== undefined && /^[0-9a-f]{64}$/.test(sha)) report.sha256 = sha;
  const size = line('size');
  if (size !== undefined && /^\d{1,15}$/.test(size)) report.size = Number(size);
  const data = line('data');
  if (data !== undefined) report.data = data;
  return report;
}

/**
 * Drives the browser that is on the computer's screen, over its DevTools port (loopback, the computer's own). One action, one answer.
 * Arguments: base64 of `{ action, url?, selector?, x?, y?, toX?, toY?, text?, key?, direction?, path?, tab?, double?, phone?,
 * does?, approved? }`. A point is in thousandths of the screen, so it means the same whatever size a model was shown the picture.
 */
export const BROWSER_SCRIPT = `import { createHash } from "node:crypto";
import { fstatSync, openSync, readFileSync as readBytes, readlinkSync, statSync } from "node:fs";
const args = JSON.parse(Buffer.from(process.argv[2], "base64").toString("utf8"));
const PORT = Number(process.env.UNIVERSE_DEVTOOLS_PORT || 9222);
const PICTURE_MOST = ${PICTURE_KEPT};
const UPLOAD_MOST = 25 * 1024 * 1024;
const TYPES = { pdf: "application/pdf", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml", txt: "text/plain", md: "text/markdown", csv: "text/csv", json: "application/json", html: "text/html", zip: "application/zip", mp3: "audio/mpeg", wav: "audio/wav", mp4: "video/mp4", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation" };
const base = "http://127.0.0.1:" + PORT;
const pages = await (await fetch(base + "/json/list")).json();
let page = pages.find((p) => p.type === "page");
if (!page) page = await (await fetch(base + "/json/new", { method: "PUT" })).json();
const socket = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = () => reject(new Error("cannot reach the browser")); });
let id = 0;
const waiting = new Map();
socket.onmessage = (event) => { const message = JSON.parse(event.data); waiting.get(message.id)?.(message); waiting.delete(message.id); };
const send = (method, params = {}) => new Promise((resolve, reject) => {
  waiting.set(++id, (m) => (m.error ? reject(new Error(m.error.message)) : resolve(m.result)));
  socket.send(JSON.stringify({ id, method, params }));
});
const evaluate = async (expression, contextId) => {
  const r = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true, userGesture: true, ...(contextId ? { contextId } : {}) });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
  return r.result.value;
};
// A world of the script's own on the same page: what the page's scripts replaced is not replaced here
const apart = async () => {
  const { frameTree } = await send("Page.getFrameTree");
  const { executionContextId } = await send("Page.createIsolatedWorld", { frameId: frameTree.frame.id });
  return (expression) => evaluate(expression, executionContextId);
};
const settle = () => new Promise((r) => setTimeout(r, 1200));
const read = () => evaluate('document.title + "\\\\n" + location.href + "\\\\n\\\\n" + (document.body?.innerText ?? "").slice(0, 15000)');
const element = "document.querySelector(" + JSON.stringify(args.selector ?? "") + ")";
// Not done without the mark of exactly this: the person is asked first
let pressApproved = false;
const gate = (held) => {
  if (!held) return;
  const mark = createHash("sha256").update(JSON.stringify(held.holds)).digest("hex");
  if (args.approved === mark) { pressApproved = true; return; }
  process.stdout.write(JSON.stringify({ ask: held.kind, what: held.what, where: held.where, total: held.total, filled: held.filled, mark }));
  process.exit(${HELD_EXIT});
};
const mouse = (type, at, more = {}) => send("Input.dispatchMouseEvent", { type, x: at.x, y: at.y, ...more });
// Where a press on a selector or a point would land, with the mouse moved there and what it would do judged
const aim = async (check, target) => {
  const probe = "(" + ${JSON.stringify(PROBE_CLICK)} + ")";
  const ask = (command) => check(probe + "(" + JSON.stringify(command) + ", " + JSON.stringify(target) + ", " + JSON.stringify(args.does ?? "") + ")");
  const found = await ask("look");
  if (!found) throw new Error("nothing on the page to click matches " + (typeof target === "string" ? target : "that point"));
  // The mouse goes there first: what is judged is what the button says with the mouse over it
  await mouse("mouseMoved", found.at);
  await new Promise((r) => setTimeout(r, 250));
  const { held, moved } = await ask("judge");
  if (moved) throw new Error("the page moved before the click: look at it again");
  return { at: found.at, held };
};
const point = (x, y) => {
  if (![x, y].every((n) => typeof n === "number" && n >= 0 && n <= 1000)) throw new Error("say where with x and y from 0 to 1000 across the screen");
  return { x, y };
};
// Name, code, key number, and the text the key writes
const KEYS = {
  Enter: ["Enter", "Enter", 13, "\\r"], Tab: ["Tab", "Tab", 9], Escape: ["Escape", "Escape", 27], Backspace: ["Backspace", "Backspace", 8],
  Delete: ["Delete", "Delete", 46], Space: [" ", "Space", 32, " "], Home: ["Home", "Home", 36], End: ["End", "End", 35],
  PageUp: ["PageUp", "PageUp", 33], PageDown: ["PageDown", "PageDown", 34], ArrowUp: ["ArrowUp", "ArrowUp", 38],
  ArrowDown: ["ArrowDown", "ArrowDown", 40], ArrowLeft: ["ArrowLeft", "ArrowLeft", 37], ArrowRight: ["ArrowRight", "ArrowRight", 39],
  a: ["a", "KeyA", 65], z: ["z", "KeyZ", 90],
};
const COMBOS = ["Shift+Tab", "Shift+Enter", "Control+Enter", "Control+a", "Control+z"];
const press = async (name) => {
  const parts = name.split("+");
  const [key, code, number, text] = KEYS[parts[parts.length - 1]];
  const modifiers = parts.includes("Control") ? 2 : parts.includes("Shift") ? 8 : 0;
  const writes = text && modifiers !== 2 ? { text, unmodifiedText: text } : {};
  const commands = name === "Control+a" ? { commands: ["selectAll"] } : name === "Control+z" ? { commands: ["undo"] } : {};
  const event = { key, code, windowsVirtualKeyCode: number, modifiers };
  await send("Input.dispatchKeyEvent", { type: writes.text ? "keyDown" : "rawKeyDown", ...event, ...writes, ...commands });
  await send("Input.dispatchKeyEvent", { type: "keyUp", ...event });
};
const focused = (check, key) => check("(" + ${JSON.stringify(PROBE_FOCUS)} + ")(" + JSON.stringify(key) + ", " + JSON.stringify(args.does ?? "") + ")");
// A page's own "are you sure?" box would stop every later action, and no later connection can close it. While something is pressed
// the box answers itself: an alert is noted, a question is "no" until the person has said yes to its very words
const print = (text) => { let h = 0xcbf29ce484222325n; for (const c of text) h = ((h ^ BigInt(c.codePointAt(0))) * 0x100000001b3n) & 0xffffffffffffffffn; return h.toString(16).padStart(16, "0"); };
const BOXES_ON = "((yes) => { const print = " + print.toString() + "; const said = []; const kept = { confirm: window.confirm, alert: window.alert, prompt: window.prompt }; window.__universeBoxes = { said, kept }; window.alert = (m) => { said.push({ kind: 'alert', text: String(m ?? '') }); }; window.prompt = (m) => { said.push({ kind: 'prompt', text: String(m ?? '') }); return null; }; window.confirm = (m) => { const text = String(m ?? ''); const ok = yes === 'any' || (!!yes && print(text) === yes); said.push({ kind: 'confirm', text, yes: ok }); return ok; }; })";
const BOXES_OFF = "(() => { const held = window.__universeBoxes; if (!held) return []; Object.assign(window, held.kept); delete window.__universeBoxes; return held.said; })()";
const acting = async (act) => {
  const where = await evaluate("location.origin + location.pathname");
  await evaluate(BOXES_ON + "(" + JSON.stringify(pressApproved ? "any" : String(args.approved ?? "").slice(0, 16)) + ")");
  let said = [];
  try { await act(); await settle(); } finally { said = await evaluate(BOXES_OFF); }
  const refused = said.find((box) => box.kind === "confirm" && !box.yes);
  if (refused) {
    const mark = print(refused.text) + createHash("sha256").update(where + "\\n" + refused.text).digest("hex").slice(0, 48);
    process.stdout.write(JSON.stringify({ ask: "send", what: "the page asks: " + refused.text.slice(0, 300), where, total: [], filled: [], mark }));
    process.exit(${HELD_EXIT});
  }
  const notes = said.filter((box) => box.kind !== "confirm").map((box) => (box.kind === "alert" ? "The page said: " : "The page asked for typed input, which was cancelled: ") + box.text.slice(0, 500) + "\\n");
  console.log(notes.join("") + (await read()));
};
const tabs = async () => (await send("Target.getTargets")).targetInfos.filter((t) => t.type === "page" && !t.url.startsWith("devtools:"));
try {
  if (args.action === "open") { await send("Page.navigate", { url: args.url }); await settle(); console.log(await read()); }
  else if (args.action === "text") console.log(await read());
  else if (args.action === "click") {
    const { at, held } = await aim(await apart(), args.selector ?? point(args.x, args.y));
    gate(held);
    await acting(async () => {
      for (const clickCount of args.double ? [1, 2] : [1]) {
        await mouse("mousePressed", at, { button: "left", clickCount });
        await mouse("mouseReleased", at, { button: "left", clickCount });
      }
    });
  } else if (args.action === "drag") {
    const check = await apart();
    // Both ends are judged: a drag that goes nowhere is a click, and what it is dropped on can be what deletes or sends
    const to = await aim(check, point(args.toX, args.toY));
    const from = await aim(check, point(args.x, args.y));
    const both = [from.held, to.held].filter(Boolean);
    gate(both.length ? { ...both[both.length - 1], holds: both.map((h) => h.holds) } : null);
    await acting(async () => {
    await mouse("mousePressed", from.at, { button: "left", clickCount: 1 });
    for (let step = 1; step <= 10; step++) await mouse("mouseMoved", { x: from.at.x + ((to.at.x - from.at.x) * step) / 10, y: from.at.y + ((to.at.y - from.at.y) * step) / 10 }, { button: "left", buttons: 1 });
    await mouse("mouseReleased", to.at, { button: "left", clickCount: 1 });
    });
  } else if (args.action === "key") {
    if (!(args.key in KEYS && args.key.length > 1) && !COMBOS.includes(args.key)) throw new Error("not a key to press. Use one of: " + Object.keys(KEYS).filter((k) => k.length > 1).concat(COMBOS).join(", "));
    gate((await focused(await apart(), args.key)).held);
    await acting(() => press(args.key));
  } else if (args.action === "scroll") {
    const view = await evaluate("({ width: innerWidth, height: innerHeight })");
    let at = { x: view.width / 2, y: view.height / 2 };
    if (args.selector) {
      at = await evaluate("(() => { const el = " + element + "; if (!el) return null; el.scrollIntoView({ block: 'center' }); const b = el.getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; })()");
      if (!at) throw new Error("nothing on the page matches " + args.selector);
    } else if (args.x !== undefined) at = { x: (point(args.x, args.y).x * view.width) / 1000, y: (args.y * view.height) / 1000 };
    const way = { up: [0, -1], down: [0, 1], left: [-1, 0], right: [1, 0] }[args.direction ?? "down"];
    if (!way) throw new Error("scroll up, down, left or right");
    await mouse("mouseWheel", at, { deltaX: way[0] * view.width * 0.8, deltaY: way[1] * view.height * 0.8 });
    await settle(); console.log(await read());
  } else if (args.action === "select") {
    const check = await apart();
    if (await check("(" + ${JSON.stringify(SECRET_FIELD)} + ")(" + element + ")")) {
      console.log("Not chosen: a password or card field is filled by the person themselves.");
      process.exit(${SECRET_EXIT});
    }
    await evaluate(BOXES_ON + "('')");
    const chose = await check("((want) => { const el = " + element + "; if (!el || el.tagName !== 'SELECT') return null; const all = Array.from(el.options); const same = (t) => t.trim().toLowerCase() === want.trim().toLowerCase(); const found = all.find((o) => o.value === want) || all.find((o) => same(o.text)); if (!found || found.disabled) return { options: all.map((o) => o.text.trim()).slice(0, 100) }; el.scrollIntoView({ block: 'center' }); el.focus(); found.selected = true; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); return { chose: found.text.trim() }; })(" + JSON.stringify(String(args.text ?? "")) + ")");
    if (!chose) throw new Error("no dropdown on the page matches " + args.selector);
    if (chose.options) throw new Error("the dropdown has no such choice. It has: " + chose.options.join(" | "));
    await settle(); await evaluate(BOXES_OFF); console.log("chosen: " + chose.chose + "\\n\\n" + (await read()));
  } else if (args.action === "upload") {
    const check = await apart();
    const isFile = "(() => { const el = " + element + "; return !!el && el.tagName === 'INPUT' && el.type === 'file'; })()";
    if (!(await check(isFile))) throw new Error("no file field on the page matches " + args.selector);
    // Only a file of the Brick's own, inside its home folder. Where the opened file really is, not what its name says
    const root = process.env.UNIVERSE_FILES_ROOT || "/home/node";
    const asked = String(args.path ?? "").replace(/^~\\//, "");
    const file = openSync(asked.startsWith("/") ? asked : root + "/" + asked, "r");
    const real = readlinkSync("/proc/self/fd/" + file);
    const stat = fstatSync(file);
    if (!real.startsWith(root + "/") || !stat.isFile() || stat.uid !== statSync(root).uid) throw new Error("only a file of your own in your home folder can be given to a page");
    if (stat.size > UPLOAD_MOST) throw new Error("that file is over 25 MB");
    const bytes = readBytes(file);
    const name = real.slice(real.lastIndexOf("/") + 1);
    const { href, origin, pathname, protocol, hostname } = await check("({ href: location.href, origin: location.origin, pathname: location.pathname, protocol: location.protocol, hostname: location.hostname })");
    // Giving a file to a site sends it there
    if (protocol !== "file:" && !["localhost", "127.0.0.1", "[::1]"].includes(hostname))
      gate({ kind: "send", what: "giving the file " + name + " to this site", where: origin + pathname, total: [], filled: [["file", real.slice(root.length + 1)]], holds: [href, args.selector, real, createHash("sha256").update(bytes).digest("hex")] });
    const data = bytes.toString("base64");
    await check("window.__universeUpload = []; 0");
    for (let i = 0; i < data.length; i += 1000000) await check("window.__universeUpload.push(" + JSON.stringify(data.slice(i, i + 1000000)) + ")");
    const type = TYPES[name.slice(name.lastIndexOf(".") + 1).toLowerCase()] || "application/octet-stream";
    const given = await check("((name, type) => { const el = " + element + "; if (!el || el.type !== 'file') return false; const raw = atob(window.__universeUpload.join('')); delete window.__universeUpload; const bytes = new Uint8Array(raw.length); for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i); const list = new DataTransfer(); list.items.add(new File([bytes], name, { type })); el.files = list.files; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); return true; })(" + JSON.stringify(name) + ", " + JSON.stringify(type) + ")");
    if (!given) throw new Error("the page moved before the file was given");
    await settle(); console.log("given: " + name + ", " + stat.size + " bytes\\n\\n" + (await read()));
  } else if (args.action === "tabs") {
    const { targetInfo } = await send("Target.getTargetInfo");
    console.log((await tabs()).map((t) => t.targetId.slice(0, 8) + (t.targetId === targetInfo.targetId ? " (showing)" : "") + "  " + t.title.slice(0, 100) + "  " + t.url.slice(0, 200)).join("\\n"));
  } else if (args.action === "tab") {
    const found = (await tabs()).find((t) => args.tab && t.targetId.startsWith(String(args.tab)));
    if (!found) throw new Error("no such tab: list them with the tabs action");
    await send("Target.activateTarget", { targetId: found.targetId });
    await settle(); console.log("switched to " + found.title + "  " + found.url);
  } else if (args.action === "type" && !args.selector) {
    // Where the cursor is: editors and drawn pages have no field to name
    const at = await focused(await apart(), "type");
    if (at.secret || at.frame) {
      console.log("Not typed: " + (at.frame ? "the cursor is in a frame from another site, where the person types." : "a password or card field is typed by the person themselves."));
      process.exit(${SECRET_EXIT});
    }
    const oneLine = await evaluate("(() => { let el = document.activeElement; while (el && el.contentDocument) el = el.contentDocument.activeElement; return !!el && el.tagName === 'INPUT'; })()");
    await send("Input.insertText", { text: oneLine ? String(args.text ?? "").replace(/[\\r\\n]+/g, " ") : String(args.text ?? "") });
    await settle(); console.log("typed where the cursor is\\n\\n" + (await read()));
  } else if (args.action === "type") {
    const check = await apart();
    if (await check("(" + ${JSON.stringify(SECRET_FIELD)} + ")(" + element + ")")) {
      console.log("Not typed: a password or card field is typed by the person themselves.");
      process.exit(${SECRET_EXIT});
    }
    // Typed as a keyboard does it, so a page that keeps its own copy of the field (React and the like) sees it
    const found = await check("(() => { const el = " + element + "; if (!el) return false; el.scrollIntoView({ block: 'center' }); el.focus(); if (el.select) el.select(); else if (el.isContentEditable) getSelection().selectAllChildren(el); else return false; return true; })()");
    if (!found) throw new Error("no field on the page matches " + args.selector);
    // A line break in a one-line field would send its form
    const oneLine = await check(element + ".tagName === 'INPUT'");
    if (args.text) await send("Input.insertText", { text: oneLine ? args.text.replace(/[\\r\\n]+/g, " ") : args.text });
    else for (const type of ["keyDown", "keyUp"]) await send("Input.dispatchKeyEvent", { type, key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 });
    await new Promise((r) => setTimeout(r, 300));
    const holds = await check("(() => { const el = " + element + "; if (!el) return null; const v = el.value ?? el.innerText ?? ''; return el.type === 'password' ? v.length + ' characters' : JSON.stringify(v.slice(0, 2000)); })()");
    console.log(holds === null ? "typed; the field is no longer on the page" : "the field now holds " + holds);
  } else if (args.action === "look") {
    if (args.phone) await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await settle();
    const size = (await send("Page.getLayoutMetrics")).cssVisualViewport;
    let data = "";
    // Taken again smaller until it fits whole in one answer
    for (const [quality, scale] of [[60, 1], [40, 1], [40, 0.6], [30, 0.4], [20, 0.25]]) {
      const clip = { x: size.pageX, y: size.pageY, width: size.clientWidth, height: size.clientHeight, scale };
      data = (await send("Page.captureScreenshot", { format: "jpeg", quality, ...(scale === 1 ? {} : { clip }) })).data;
      if (data.length <= PICTURE_MOST) break;
    }
    if (args.phone) await send("Emulation.clearDeviceMetricsOverride");
    if (data.length > PICTURE_MOST) throw new Error("the picture of the screen is too large to send");
    process.stdout.write(data);
  } else throw new Error("unknown action " + args.action);
  process.exit(0);
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
`;

export function browserCommand(args: object): string {
  return `node --input-type=module - ${b64(JSON.stringify(args))} <<'UNIVERSE_HAND_END'\n${BROWSER_SCRIPT}UNIVERSE_HAND_END\n`;
}
