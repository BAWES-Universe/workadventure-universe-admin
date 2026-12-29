/**
 * @jest-environment node
 */
/**
 * The phone page's two commands (lib/computer-phone-script), run as the computer runs them: a real `sh`, the real program it writes, and a
 * stand-in for the browser's DevTools that records every command it is sent.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { phonePageCommand, phoneSize, readGoAnswer, readPhonePageAnswer, readWhereAnswer, type PhonePagePlaces } from '@/lib/computer-phone-script';

const FAKE_BROWSER = `
import base64, hashlib, json, os, struct, sys, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
folder = sys.argv[1]
state = {"window": "maximized"}
def log(entry):
    with open(os.path.join(folder, "commands"), "a") as handle:
        handle.write(json.dumps(entry) + "\\n")
class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def log_message(self, *_):
        pass
    def answer(self, body):
        data = json.dumps(body).encode()
        self.send_response(200)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(data)
    def do_GET(self):
        base = "ws://127.0.0.1:%d" % self.server.server_address[1]
        if self.headers.get("Upgrade") != "websocket":
            if self.path == "/json/version":
                return self.answer({"webSocketDebuggerUrl": base + "/devtools/browser"})
            pages = [{"type": "page", "id": "T1", "url": "https://bank.example/account?token=private", "webSocketDebuggerUrl": base + "/devtools/page/T1"}]
            if os.path.exists(os.path.join(folder, "popup")):
                pages.append({"type": "page", "id": "T9", "url": "https://bank-sign-in.bad.example/", "webSocketDebuggerUrl": base + "/devtools/page/T9"})
            if os.path.exists(os.path.join(folder, "stuck")):
                pages.insert(0, {"type": "page", "id": "T5", "url": "https://slow.example/", "webSocketDebuggerUrl": base + "/devtools/page/T5"})
            return self.answer(pages)
        accept = base64.b64encode(hashlib.sha1((self.headers["Sec-WebSocket-Key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()).digest()).decode()
        self.send_response(101)
        self.send_header("Upgrade", "websocket")
        self.send_header("Connection", "Upgrade")
        self.send_header("Sec-WebSocket-Accept", accept)
        self.end_headers()
        self.lock = threading.Lock()
        self.open = True
        try:
            while True:
                said = self.read()
                if said is None:
                    break
                self.handle_command(said)
        finally:
            self.open = False
            self.close_connection = True
    def read(self):
        head = self.rfile.read(2)
        if len(head) < 2:
            return None
        size = head[1] & 0x7F
        if size == 126:
            size = struct.unpack(">H", self.rfile.read(2))[0]
        mask = self.rfile.read(4)
        data = bytes(b ^ mask[i % 4] for i, b in enumerate(self.rfile.read(size)))
        return json.loads(data) if head[0] & 0x0F == 1 else None
    def say(self, body):
        data = json.dumps(body).encode()
        size = len(data)
        head = b"\\x81" + (bytes([size]) if size < 126 else bytes([126]) + struct.pack(">H", size))
        with self.lock:
            self.wfile.write(head + data)
            self.wfile.flush()
    def attached(self, session, target, kind):
        self.say({"method": "Target.attachedToTarget", "params": {"sessionId": session, "targetInfo": {"targetId": target, "type": kind}}})
    def later_tab(self):
        while self.open:
            if os.path.exists(os.path.join(folder, "newtab")):
                os.remove(os.path.join(folder, "newtab"))
                self.attached("S3", "T3", "page")
            time.sleep(0.05)
    def handle_command(self, said):
        method, params, result = said["method"], said.get("params") or {}, {}
        log({"method": method, "params": params, "session": said.get("sessionId")})
        if self.path.endswith("T5"):
            return
        if method == "Browser.getVersion":
            result = {"product": "Chrome/141.0.0.0"}
        elif method == "Browser.getWindowForTarget":
            result = {"windowId": 7, "bounds": {"windowState": state["window"]}}
        elif method == "Browser.setWindowBounds":
            if os.path.exists(os.path.join(folder, "keepwindow")):
                return self.say({"id": said["id"], "error": {"code": -32000, "message": "no"}})
            state["window"] = params["bounds"]["windowState"]
        elif method == "Page.navigate" and os.path.exists(os.path.join(folder, "refusenav")):
            return self.say({"id": said["id"], "error": {"code": -32000, "message": "no"}})
        elif method == "Page.getFrameTree":
            result = {"frameTree": {"frame": {"id": "F1"}}}
        elif method == "Page.createIsolatedWorld":
            result = {"executionContextId": 9}
        elif method == "Runtime.evaluate" and "hasFocus" in str(params.get("expression")):
            # The truth from a world of our own: a popup in front has the focus. In its own world it lies, saying it is hidden
            front = self.path.endswith("T9") or not os.path.exists(os.path.join(folder, "popup"))
            if os.path.exists(os.path.join(folder, "nofocus")):
                front = False
            result = {"result": {"value": [True, front] if params.get("contextId") == 9 else [False, False]}}
        elif method == "Runtime.evaluate":
            result = {"result": {"value": [56, 900]}}
        elif method == "Security.enable":
            refused = os.path.exists(os.path.join(folder, "badcert"))
            self.say({"method": "Security.visibleSecurityStateChanged", "params": {"visibleSecurityState": {"securityState": "insecure-broken" if refused else "secure"}}})
        elif method == "Target.attachToTarget":
            result = {"sessionId": "for-" + params["targetId"]}
        elif method == "Target.getTargets":
            result = {"targetInfos": [{"type": "page", "targetId": "T1"}]}
        elif method == "Target.setAutoAttach":
            self.attached("S1", "T1", "page")
            self.attached("S2", "W1", "service_worker")
            threading.Thread(target=self.later_tab, daemon=True).start()
        self.say({"id": said["id"], "result": result})
server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
server.daemon_threads = True
with open(os.path.join(folder, "port"), "w") as handle:
    handle.write(str(server.server_address[1]))
server.serve_forever()
`;

interface Sent {
  method: string;
  params: Record<string, unknown> & { bounds?: { windowState: string } };
  session: string | null;
}

let folder: string;
let browser: ChildProcess;
let places: PhonePagePlaces;

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(what: () => boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!what()) {
    if (Date.now() > end) throw new Error('It did not happen in time');
    await pause(50);
  }
}

const sent = (): Sent[] => (existsSync(join(folder, 'commands')) ? readFileSync(join(folder, 'commands'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as Sent) : []);
const windowStates = () => sent().filter((one) => one.method === 'Browser.setWindowBounds').map((one) => one.params.bounds?.windowState);
const running = () => existsSync(join(places.state, 'phone.running'));
const programAlive = () => spawnSync('pgrep', ['-f', '--', join(places.state, 'phone-layout.py')]).status === 0;

function run(action: 'on' | 'off', size = { width: 390, height: 844 }, ttl?: number) {
  const done = spawnSync('sh', ['-c', phonePageCommand(action, size, places, ttl)], { encoding: 'utf8', timeout: 30_000 });
  return { code: done.status ?? -1, out: done.stdout, answer: readPhonePageAnswer(action, done.status ?? -1, done.stdout) };
}

beforeEach(async () => {
  folder = mkdtempSync(join(tmpdir(), 'phone-page-'));
  writeFileSync(join(folder, 'browser.py'), FAKE_BROWSER);
  browser = spawn('python3', ['-I', join(folder, 'browser.py'), folder], { stdio: 'ignore' });
  await until(() => existsSync(join(folder, 'port')) && readFileSync(join(folder, 'port'), 'utf8') !== '');
  places = { devtools: `127.0.0.1:${readFileSync(join(folder, 'port'), 'utf8')}`, state: join(folder, 'state') };
});

afterEach(async () => {
  spawnSync('pkill', ['-KILL', '-f', '--', join(folder, 'state', 'phone-layout.py')]);
  browser.kill('SIGKILL');
  rmSync(folder, { recursive: true, force: true });
});

test('a phone page is kept inside what a phone is and the screen can hold', () => {
  expect(phoneSize(390.4, 700)).toEqual({ width: 390, height: 700 });
  expect(phoneSize(1200, 2000)).toEqual({ width: 480, height: 900 });
  expect(phoneSize(10, 10)).toEqual({ width: 320, height: 480 });
});

test('the answer is read only when the command did what it was asked', () => {
  expect(readPhonePageAnswer('on', 0, 'phone=1 w=390 h=844 y=56\n')).toEqual({ width: 390, height: 844, top: 56 });
  expect(readPhonePageAnswer('on', 1, 'phone=1 w=390 h=844 y=56\n')).toBeNull();
  expect(readPhonePageAnswer('on', 0, 'phone=0 reason=browser\n')).toBeNull();
  expect(readPhonePageAnswer('off', 0, 'phone=0 off=1\n')).toBe('off');
  expect(readPhonePageAnswer('off', 0, '')).toBeNull();
});

test('on: every page becomes a phone, its window fills the screen, and nothing is left waiting', async () => {
  // 900 asked, but a 56 pixel bar stays above the page: the page is as tall as what is left
  const on = run('on', { width: 390, height: 900 });
  expect(on.answer).toEqual({ width: 390, height: 844, top: 56 });
  const metrics = sent().filter((one) => one.method === 'Emulation.setDeviceMetricsOverride');
  expect(metrics).toEqual([expect.objectContaining({ session: 'S1', params: expect.objectContaining({ width: 390, height: 844, mobile: true }) })]);
  expect(sent().find((one) => one.method === 'Emulation.setTouchEmulationEnabled')?.params).toEqual({ enabled: true, maxTouchPoints: 5 });
  expect(String(sent().find((one) => one.method === 'Emulation.setUserAgentOverride')?.params.userAgent)).toMatch(/Android.*Chrome\/141\.0\.0\.0 Mobile/);
  expect(sent().filter((one) => one.method === 'Runtime.runIfWaitingForDebugger').map((one) => one.session)).toEqual(['S1', 'S2']);
  expect(windowStates()).toEqual(['fullscreen']);
  expect(sent().some((one) => one.method === 'Page.reload' || one.method === 'Page.navigate')).toBe(false);

  // Asked again it is only kept on: the same program, the same answer
  const connections = () => sent().filter((one) => one.method === 'Target.setAutoAttach').length;
  expect(run('on', { width: 390, height: 900 }).answer).toEqual({ width: 390, height: 844, top: 56 });
  expect(connections()).toBe(1);

  // A new tab gets it too
  writeFileSync(join(folder, 'newtab'), '');
  await until(() => sent().some((one) => one.method === 'Emulation.setDeviceMetricsOverride' && one.session === 'S3'));
});

test('off: the program leaves and the window is as it was before', () => {
  expect(run('on').answer).not.toBeNull();
  const off = run('off');
  expect(off.answer).toBe('off');
  expect(programAlive()).toBe(false);
  expect(running()).toBe(false);
  // Filling the screen cannot go straight back to maximised
  expect(windowStates()).toEqual(['fullscreen', 'normal', 'maximized']);
  expect(existsSync(join(places.state, 'phone.windows'))).toBe(false);
  // Off with nothing on says off and touches nothing
  const before = sent().length;
  expect(run('off').answer).toBe('off');
  expect(sent()).toHaveLength(before);
});

test('nobody asks again: it switches itself off and gives the window back', async () => {
  expect(run('on', undefined, 1).answer).not.toBeNull();
  await until(() => !programAlive());
  expect(windowStates()).toEqual(['fullscreen', 'normal', 'maximized']);
  expect(running()).toBe(false);
});

test('a program that was killed: off still gives the window back', () => {
  expect(run('on').answer).not.toBeNull();
  spawnSync('pkill', ['-KILL', '-f', '--', join(places.state, 'phone-layout.py')]);
  expect(windowStates()).toEqual(['fullscreen']);
  expect(run('off').answer).toBe('off');
  expect(windowStates()).toEqual(['fullscreen', 'normal', 'maximized']);
});

test('a window the browser will not give back: off fails and keeps what it needs to try again', () => {
  expect(run('on').answer).not.toBeNull();
  writeFileSync(join(folder, 'keepwindow'), '');
  expect(run('off').answer).toBeNull();
  expect(existsSync(join(places.state, 'phone.windows'))).toBe(true);
  rmSync(join(folder, 'keepwindow'));
  expect(run('off').answer).toBe('off');
  expect(windowStates().at(-1)).toBe('maximized');
  expect(existsSync(join(places.state, 'phone.windows'))).toBe(false);
});

test('no browser: it says so and nothing keeps running', () => {
  places = { ...places, devtools: '127.0.0.1:1' };
  const on = run('on');
  expect(on.answer).toBeNull();
  expect(on.out).toContain('phone=0 reason=browser');
  expect(programAlive()).toBe(false);
});

test('where: only the site, and secure only when the browser vouches for the connection', () => {
  const where = () => {
    const done = spawnSync('sh', ['-c', phonePageCommand('where', undefined, places)], { encoding: 'utf8', timeout: 30_000 });
    expect(done.stdout).not.toContain('private');
    return readWhereAnswer(done.status ?? -1, done.stdout);
  };
  expect(where()).toEqual({ host: 'bank.example', secure: true });
  writeFileSync(join(folder, 'badcert'), '');
  expect(where()).toEqual({ host: 'bank.example', secure: false });
});

test('where: the popup in front is named, whatever it says of itself, never the page behind it', () => {
  writeFileSync(join(folder, 'popup'), '');
  const done = spawnSync('sh', ['-c', phonePageCommand('where', undefined, places)], { encoding: 'utf8', timeout: 30_000 });
  expect(readWhereAnswer(done.status ?? -1, done.stdout)).toEqual({ host: 'bank-sign-in.bad.example', secure: true });
});

test('where: a page that answers nothing does not hold the others up', () => {
  writeFileSync(join(folder, 'stuck'), '');
  const started = Date.now();
  const done = spawnSync('sh', ['-c', phonePageCommand('where', undefined, places)], { encoding: 'utf8', timeout: 30_000 });
  expect(readWhereAnswer(done.status ?? -1, done.stdout)).toEqual({ host: 'bank.example', secure: true });
  expect(Date.now() - started).toBeLessThan(6_000);
});

test('where: with no page focused and several shown, none is named', () => {
  writeFileSync(join(folder, 'popup'), '');
  writeFileSync(join(folder, 'nofocus'), '');
  const done = spawnSync('sh', ['-c', phonePageCommand('where', undefined, places)], { encoding: 'utf8', timeout: 30_000 });
  expect(readWhereAnswer(done.status ?? -1, done.stdout)).toBeNull();
});

test('go: the address opens in the page on screen, whatever it holds, and only while the phone page is on', () => {
  const address = 'https://example.org/a?q="$(touch ' + join(folder, 'planted') + ')"';
  const go = () => {
    const done = spawnSync('sh', ['-c', phonePageCommand('go', undefined, places, undefined, address)], { encoding: 'utf8', timeout: 30_000 });
    return readGoAnswer(done.status ?? -1, done.stdout);
  };
  // Handed back, or never a phone page: nothing is opened
  expect(go()).toBe(false);
  expect(sent().some((one) => one.method === 'Page.navigate')).toBe(false);
  expect(run('on').answer).not.toBeNull();
  expect(go()).toBe(true);
  expect(sent().find((one) => one.method === 'Page.navigate')).toMatchObject({ params: { url: address }, session: 'for-T1' });
  expect(existsSync(join(folder, 'planted'))).toBe(false);
  // A browser that refuses the address is not reported as having opened it
  writeFileSync(join(folder, 'refusenav'), '');
  expect(go()).toBe(false);
});

test('off: a second copy left by two requests at once leaves too', () => {
  expect(run('on').answer).not.toBeNull();
  const program = join(places.state, 'phone-layout.py');
  const other = spawn('python3', ['-I', program, 'run', places.devtools, places.state, '390', '844', '90'], { stdio: 'ignore' });
  try {
    expect(run('off').answer).toBe('off');
    expect(programAlive()).toBe(false);
  } finally {
    other.kill('SIGKILL');
  }
});
