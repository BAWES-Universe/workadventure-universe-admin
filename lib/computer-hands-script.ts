/**
 * The shell Orbit sends to a Brick's computer for the Brick's own steps (lib/computer-hands). Sent with every call, like the take-over
 * fence (lib/computer-fence-script): no new image, and Orbit and the computer can never be of two versions.
 *
 * HOW A STEP RUNS. Each command is started in its own session, carrying its job, its step and its number in its environment, which
 * everything it starts inherits. Its output goes to files in `$HOME/.universe/hands/<job>/<step>/`, so a long command does not hold the
 * request open: the answer says it is still running and a later look reads it.
 *
 * HOW A STEP ENDS EARLY (Stop, Pause, take over). First the job's gate is moved up to the last step Orbit admitted: a command that was
 * still on its way reads the gate under its lock and does not start. Then everything carrying a number at or under the gate is killed,
 * with what it started, as root.
 *
 * The scripts avoid backticks and dollar-braces so they sit in a plain template string without escaping.
 */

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

/** Ends the line without starting anything when the step's number is at or under the gate. */
const gated = (seq: number) => `gate=0; [ -f "$d/gate" ] && read -r gate < "$d/gate"; [ ${whole(seq)} -gt "$gate" ] || { echo hand=cut; exit 0; }; `;

/** What runs inside the step's own session. Arguments: the step's folder and the seconds it may take. */
const RUNNER = `echo $$ > "$1/sid"; cd "$HOME" || exit 1; began=$(date +%s); timeout -s KILL "$2" bash "$1/cmd" > "$1/out" 2> "$1/err" < /dev/null; rc=$?; [ "$rc" -eq 137 ] && [ $(( $(date +%s) - began )) -ge "$2" ] && echo 1 > "$1/timedout"; echo "$rc" > "$1/rc.new" && mv "$1/rc.new" "$1/rc"`;

/** Waits up to `wait` seconds for the step in `$s`, then says how it stands and what it wrote. */
function report(wait: number, kept: number): string {
  const half = Math.floor(kept / 2);
  return `n=0; while [ ! -s "$s/sid" ] && [ ! -e "$s/rc" ] && [ $n -lt 50 ]; do sleep 0.1; n=$((n+1)); done
i=0; while [ ! -e "$s/rc" ] && [ $i -lt ${whole(wait) * 10} ]; do
  if [ -s "$s/sid" ] && ! kill -0 "$(cat "$s/sid")" 2>/dev/null; then sleep 0.2; break; fi
  sleep 0.1; i=$((i+1))
done
if [ -e "$s/rc" ]; then echo hand=done; echo "rc=$(cat "$s/rc")"
elif [ -s "$s/sid" ] && kill -0 "$(cat "$s/sid")" 2>/dev/null; then echo hand=running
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
  return `# universe-hand run
${folders(jobId)}; s="$d/${stepId}"
mkdir -p "$d" || { echo hand=failed; exit 0; }
exec 9>"$d/gate.lock"; flock -s 9
${gated(spec.seq)}
if mkdir "$s" 2>/dev/null; then
  echo ${whole(spec.seq)} > "$s/seq"
  printf '%s' '${b64(spec.command)}' | base64 -d > "$s/cmd"
  UNIVERSE_HAND_JOB=${jobId} UNIVERSE_HAND_STEP=${stepId} UNIVERSE_HAND_SEQ=${whole(spec.seq)} setsid bash -c ${quote(RUNNER)} universe-hand "$s" ${whole(spec.timeoutSeconds)} < /dev/null > /dev/null 2>&1 9>&- &
  n=0; while [ ! -s "$s/sid" ] && [ $n -lt 50 ]; do sleep 0.1; n=$((n+1)); done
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

/** Moves the job's gate up to `seq` and prints the sessions of the steps at or under it, for the kill that follows. */
export function gateCommand(jobId: string, seq: number, stepId?: string): string {
  checked(jobId, stepId);
  // One step being ended leaves the gate where it is: only that step is touched
  // For one step its folder is made instead: a command of it still on its way finds the folder and never starts
  const move = stepId === undefined ? `[ ${whole(seq)} -gt "$gate" ] && echo ${whole(seq)} > "$d/gate"` : `mkdir "$d/${stepId}" 2>/dev/null`;
  const which = stepId === undefined ? '"$d"/*/' : `"$d/${stepId}/"`;
  return `# universe-hand gate
${folders(jobId)}; mkdir -p "$d" || exit 1
exec 9>"$d/gate.lock"; flock -x 9
gate=0; [ -f "$d/gate" ] && read -r gate < "$d/gate"
${move}
for s in ${which}; do n=0; [ -f "$s/seq" ] && read -r n < "$s/seq"; [ "$n" -le ${whole(seq)} ] && [ -s "$s/sid" ] && echo "sid=$(cat "$s/sid")"; done
echo gate=ok
`;
}

export const sessionsOf = (stdout: string): number[] => [...stdout.matchAll(/(?:^|\n)sid=([1-9]\d{0,9})(?=\n|$)/g)].map((m) => Number(m[1]));

/** Kills, as root, every process of the job's steps at or under `seq` (or of one step), with everything they started. Prints `left=N`. */
export function killCommand(jobId: string, seq: number, sessions: number[], stepId?: string): string {
  checked(jobId, stepId);
  return `# universe-hand kill
python3 - <<'UNIVERSE_HAND_END'
import os, signal, time

JOB = b"UNIVERSE_HAND_JOB=${jobId}"
STEP = ${stepId === undefined ? 'None' : `b"UNIVERSE_HAND_STEP=${stepId}"`}
MOST = ${whole(seq)}
SESSIONS = set([${sessions.map(whole).join(',')}])


def stat(pid):
    try:
        with open("/proc/%d/stat" % pid, "rb") as handle:
            text = handle.read().decode("utf-8", "replace")
        fields = text[text.rfind(")") + 2:].split()
        return fields[0], int(fields[1]), int(fields[3])
    except Exception:
        return None


def marked(pid):
    try:
        with open("/proc/%d/environ" % pid, "rb") as handle:
            env = handle.read().split(b"\\0")
    except Exception:
        return False
    if JOB not in env or (STEP is not None and STEP not in env):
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


def victims():
    rows = table()
    mine = set()
    pid = os.getpid()
    while pid > 1 and pid not in mine:
        mine.add(pid)
        pid = rows.get(pid, ("", 0, 0))[1]
    found = set(p for p, row in rows.items() if row[2] in SESSIONS or marked(p))
    grew = True
    while grew:
        more = set(p for p, row in rows.items() if row[1] in found) - found
        grew = bool(more)
        found |= more
    return found - mine - set([1])


left = victims()
for attempt in range(8):
    if not left:
        break
    for pid in left:
        try:
            os.kill(pid, signal.SIGSTOP)
        except Exception:
            pass
    for pid in left | victims():
        try:
            os.kill(pid, signal.SIGKILL)
        except Exception:
            pass
    time.sleep(0.15)
    left = victims()
print("left=%d" % len(left))
UNIVERSE_HAND_END
`;
}

/** The output folders of an ended job go; its gate stays, so a command that was still on its way never runs (the folder goes a week later). */
export function tidyCommand(jobId: string): string {
  checked(jobId);
  return `# universe-hand tidy
${folders(jobId)}; find "$d" -mindepth 1 -maxdepth 1 -type d -exec rm -rf {} + 2>/dev/null
find "$HOME/.universe/hands" -mindepth 1 -maxdepth 1 -type d -mtime +7 -exec rm -rf {} + 2>/dev/null
:
`;
}

/** How much of a file one command carries (a command's body is capped at 1 MB, one shell argument at 128 KB). */
export const PUT_PIECE = 90_000;

/** The commands that write a file, in order. The last one prints `sha=` of what the computer now holds at that path. */
export function putCommands(jobId: string, stepId: string, seq: number, path: string, bytes: Buffer): string[] {
  checked(jobId, stepId);
  const head = `# universe-hand put\ncd "$HOME" || exit 1; ${folders(jobId)}; mkdir -p "$d" || exit 1\n${gated(seq)}\n`;
  const part = `"$d/${stepId}.part"`;
  const data = bytes.toString('base64');
  const out = [`${head}: > ${part} && echo hand=done`];
  for (let at = 0; at < data.length; at += PUT_PIECE) out.push(`${head}printf '%s' '${data.slice(at, at + PUT_PIECE)}' >> ${part} && echo hand=done`);
  const to = quote(path);
  out.push(`${head}mkdir -p -- "$(dirname -- ${to})" && base64 -d ${part} > ${to} && rm -f ${part} && echo hand=done && echo "sha=$(sha256sum < ${to} | cut -d' ' -f1)"`);
  return out;
}

/** Reads a piece of a file: `size=`, `sha=` (of the whole file, with the first piece) and `data=` in base64. */
export function getCommand(path: string, offset: number, length: number): string {
  const file = quote(path);
  return `# universe-hand get
cd "$HOME" || exit 1
[ -f ${file} ] && [ -r ${file} ] || { echo hand=gone; exit 0; }
echo hand=done
echo "size=$(stat -c%s -- ${file})"
${whole(offset) === 0 ? `echo "sha=$(sha256sum < ${file} | cut -d' ' -f1)"\n` : ''}echo "data=$(tail -c +${offset + 1} -- ${file} | head -c ${whole(length)} | base64 -w0)"
`;
}

export interface Report {
  hand: 'done' | 'running' | 'lost' | 'gone' | 'cut' | 'failed';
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
  if (hand !== 'done' && hand !== 'running' && hand !== 'lost' && hand !== 'gone' && hand !== 'cut' && hand !== 'failed') return null;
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
 * Arguments: base64 of `{ action, url?, selector?, text?, phone? }`.
 */
export const BROWSER_SCRIPT = `const args = JSON.parse(Buffer.from(process.argv[2], "base64").toString("utf8"));
const PORT = Number(process.env.UNIVERSE_DEVTOOLS_PORT || 9222);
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
const evaluate = async (expression) => {
  const r = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true, userGesture: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
  return r.result.value;
};
const settle = () => new Promise((r) => setTimeout(r, 1200));
const read = () => evaluate('document.title + "\\\\n" + location.href + "\\\\n\\\\n" + (document.body?.innerText ?? "").slice(0, 15000)');
const element = "document.querySelector(" + JSON.stringify(args.selector ?? "") + ")";
try {
  if (args.action === "open") { await send("Page.navigate", { url: args.url }); await settle(); console.log(await read()); }
  else if (args.action === "text") console.log(await read());
  else if (args.action === "click") { await evaluate(element + ".click()"); await settle(); console.log(await read()); }
  else if (args.action === "type") {
    await evaluate("(() => { const el = " + element + "; el.focus(); el.value = " + JSON.stringify(args.text ?? "") + "; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); })()");
    console.log("typed");
  } else if (args.action === "look") {
    if (args.phone) await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await settle();
    const shot = await send("Page.captureScreenshot", { format: "jpeg", quality: 60 });
    if (args.phone) await send("Emulation.clearDeviceMetricsOverride");
    process.stdout.write(shot.data);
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
