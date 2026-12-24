/**
 * The Home page every Brick computer opens on: what the image holds for it, that the browser always starts on it (never a blank tab), and what the page
 * itself does with what Orbit writes for it (run for real in a page of its own, with the status file served the way the machine would).
 * What cannot be run here (the real browser's policy, the window, the screen on a phone) is proved on the first real machine.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JSDOM, ResourceLoader, VirtualConsole } from 'jsdom';

import { DOCKERFILE, IMAGE_SETUP_VERSION, imageFiles } from '@/lib/agent37/image-files';
import { HOME_FALLBACK_URL, HOME_PAGE, HOME_PAGE_PATH, HOME_PAGE_URL, HOME_POLICY, HOME_STATUS_FILE, HOME_STATUS_FOLDER } from '@/lib/agent37/home-page';
import { homeStatusFile } from '@/lib/computer-screen-home';

const file = (name: string) => imageFiles().find((entry) => entry.name === name)!.text;
const up = () => file('universe-up');
const STATUS_URL = `file:///home/node/${HOME_STATUS_FOLDER}/${HOME_STATUS_FILE}`;

describe('what the image holds for the Home page', () => {
  it('copies the page and the policy to where the browser reads them, read-only for the agent', () => {
    expect(DOCKERFILE).toContain(`COPY universe-home.html ${HOME_PAGE_PATH}`);
    expect(DOCKERFILE).toContain('COPY universe-policy.json /etc/chromium/policies/managed/universe.json');
    expect(DOCKERFILE).toMatch(new RegExp(`RUN chmod 0644 ${HOME_PAGE_PATH.replace(/\//g, '\\/')} \\/etc\\/chromium\\/policies\\/managed\\/universe\\.json`));
    expect(imageFiles().find((entry) => entry.name === 'universe-home.html')).toMatchObject({ mode: 0o644, text: HOME_PAGE });
    expect(imageFiles().find((entry) => entry.name === 'universe-policy.json')).toMatchObject({ mode: 0o644, text: HOME_POLICY });
  });

  it('has a font for Arabic, which the page names', () => {
    expect(DOCKERFILE).toMatch(/apt-get install -y --no-install-recommends .*\bfonts-noto-core\b/);
    expect(HOME_PAGE).toContain('"Noto Sans Arabic"');
    // English stays off "Noto Sans", which the font package also installs and which is taller: only the Arabic page names it first
    expect(HOME_PAGE).toContain('font-family: "Inter", "DejaVu Sans", "Liberation Sans", "Noto Sans Arabic", system-ui, sans-serif;');
    expect(HOME_PAGE).toContain('html[lang="ar"] body { font-family: "Inter", "Noto Sans", "Noto Sans Arabic",');
  });

  it('makes the start page, the Home button and new tabs open the Home page', () => {
    const policy = JSON.parse(HOME_POLICY);
    expect(policy.HomepageLocation).toBe(HOME_PAGE_URL);
    expect(policy.NewTabPageLocation).toBe(HOME_PAGE_URL);
    expect(policy.HomepageIsNewTabPage).toBe(false);
    expect(policy.ShowHomeButton).toBe(true);
    expect(HOME_PAGE_URL).toBe(`file://${HOME_PAGE_PATH}`);
  });

  it('starts the browser on Home, and on a page of its own when the Home file is missing, never on a blank tab', () => {
    const script = up();
    expect(script).not.toContain('about:blank');
    expect(script).toContain(`HOME_URL="file://${HOME_PAGE_PATH}"`);
    expect(script).toContain(`[ -f "${HOME_PAGE_PATH}" ] || HOME_URL="data:text/html`);
    expect(script).toContain('"$HOME_URL" >>"$LOGS/chromium.log"');
    // The one start line is used by the supervisor's restart and the clean-up's restart too (both run universe-up)
    expect(file('universe-supervise')).toContain('universe-up --child');
    expect(file('universe-clean')).toContain('universe-up --child');
    // The address is chosen before the browser is started
    expect(script.indexOf('HOME_URL=')).toBeLessThan(script.indexOf('nohup setsid chromium'));
  });

  it('opens the window over the whole screen, and makes the folder the Home page links to', () => {
    const script = up();
    expect(script).toContain('--window-position=0,0 --window-size="$WIDTH,$HEIGHT"');
    expect(script).toContain('--start-maximized');
    expect(script).toContain('mkdir -p "$HOME_DIR/Outputs"');
  });

  it('the fallback address is a complete page with no markup left to be read as a command', () => {
    expect(HOME_FALLBACK_URL.startsWith('data:text/html;charset=utf-8,')).toBe(true);
    expect(decodeURIComponent(HOME_FALLBACK_URL.slice('data:text/html;charset=utf-8,'.length))).toContain('Ready for its next job');
    // It sits in a shell string: nothing in it may be read by the shell
    expect(HOME_FALLBACK_URL).not.toMatch(/[$`"\\\s]/);
    expect(up()).toContain(`HOME_URL="${HOME_FALLBACK_URL}"`);
  });

  it('goes up one in the set-up version, and the script is still well formed', () => {
    expect(Number(IMAGE_SETUP_VERSION)).toBeGreaterThanOrEqual(7);
    const run = spawnSync('sh', ['-n'], { input: up(), encoding: 'utf8' });
    expect(run.status).toBe(0);
  });

  it('the start-up lines choose the right address in a real shell', () => {
    const lines = up().split('\n');
    const from = lines.findIndex((line) => line.startsWith('HOME_URL='));
    const chosen = lines.slice(from, from + 2).join('\n');
    // The Home file is not on this machine: the fallback is chosen (a path that cannot exist stands for it, so the answer never depends on the machine the test runs on)
    const missing = spawnSync('sh', ['-c', `${chosen.split(HOME_PAGE_PATH).join('/nonexistent/universe/home/index.html')}\nprintf %s "$HOME_URL"`], { encoding: 'utf8' });
    expect(missing.stdout).toBe(HOME_FALLBACK_URL);
    // With the file in place the page is chosen: the same two lines with a folder that exists in this machine
    const present = spawnSync('sh', ['-c', `${chosen.split(HOME_PAGE_PATH).join(process.execPath)}\nprintf %s "$HOME_URL"`], { encoding: 'utf8' });
    expect(present.stdout).toBe(`file://${process.execPath}`);
  });
});

describe('the Home page itself', () => {
  it('has a strict content rule, no outside script, and sets every text as text', () => {
    expect(HOME_PAGE).toMatch(/<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src /);
    expect(HOME_PAGE).not.toMatch(/<script[^>]*\ssrc="https?:/i);
    expect(HOME_PAGE).not.toMatch(/https?:\/\/(?!www\.google\.com\/search)/);
    for (const unsafe of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'eval(', 'new Function']) expect(HOME_PAGE).not.toContain(unsafe);
    expect(HOME_PAGE).toContain('.textContent');
  });

  it('names no vendor and no old product: only the words a person reads', () => {
    // The words on the page: its text and its script's words, without the tags and addresses around them (the search goes to a fixed site, and names no one)
    const readable = HOME_PAGE.replace(/<style[\s\S]*?<\/style>/, ' ').replace(/<[^>]*>/g, ' ').replace(/https?:\/\/\S+/g, ' ');
    expect(readable).not.toMatch(/matrix|agent37|hermes|composio|openai|anthropic|claude|google/i);
  });

  it('reads the status file by the full address of the computer’s own home folder', () => {
    expect(HOME_PAGE).toContain(STATUS_URL);
  });

  /** Opens the page the way the machine does, with the status file served for the address the page asks for. */
  async function open(status: string | null, search = '') {
    const loader = new (class extends ResourceLoader {
      fetch(url: string): ReturnType<ResourceLoader['fetch']> {
        if (!url.startsWith(STATUS_URL)) return null;
        // The loader's own kind of promise, which can be abandoned; nothing here ever is
        const answer = (status === null ? Promise.reject(new Error('missing')) : Promise.resolve(Buffer.from(status))) as ReturnType<ResourceLoader['fetch']>;
        return answer;
      }
    })();
    const dom = new JSDOM(HOME_PAGE, { url: `${HOME_PAGE_URL}${search}`, runScripts: 'dangerously', resources: loader, pretendToBeVisual: true, virtualConsole: new VirtualConsole() });
    await new Promise((resolve) => setTimeout(resolve, 150));
    const $ = (id: string) => dom.window.document.getElementById(id)!;
    return { dom, $, text: (id: string) => $(id).textContent, cls: () => dom.window.document.body.className };
  }

  it('shows Ready with no status file, and keeps showing it when the file is broken', async () => {
    for (const status of [null, 'window.UNIVERSE_NOW = {;;; not javascript']) {
      const page = await open(status);
      expect(page.cls()).toBe('ready');
      expect(page.text('state')).toBe('Ready');
      expect(page.text('title')).toBe('Ready for its next job');
      expect(page.text('spec')).toBe('—');
      page.dom.window.close();
    }
  });

  it('shows a job at work: its name, the clock, the step and the machine', async () => {
    const at = Math.floor(Date.now() / 1000);
    const page = await open(homeStatusFile({ state: 'working', name: 'Research Brick', title: 'Blender live view', step: 'Installing Blender 4.5 · step 2 of 6', since: at - 131, spec: { cpu: 2, memoryGb: 4, diskGb: 4 }, at }));
    expect(page.cls()).toBe('working');
    expect(page.text('name')).toBe("Research Brick's computer");
    expect(page.text('state')).toBe('Working');
    expect(page.text('title')).toBe('Blender live view');
    expect(page.text('step')).toBe('Installing Blender 4.5 · step 2 of 6');
    expect(page.text('what')).toBe('Working for');
    expect(page.text('clock')).toMatch(/^2:1\d$/);
    expect(page.text('spec')).toBe('2 CPU · 4 GB memory · 4 GB disk');
    page.dom.window.close();
  });

  it('shows a job that waits for its person in its own state, and a finished one as Done', async () => {
    const at = Math.floor(Date.now() / 1000);
    const waiting = await open(homeStatusFile({ state: 'waiting', name: 'Brick', title: 'Book the dentist', step: 'Waiting for you to sign in', since: null, spec: null, at }));
    expect(waiting.cls()).toBe('waiting');
    expect(waiting.text('state')).toBe('Waiting for you');
    expect(waiting.text('label')).toBe('It needs you');
    expect(waiting.text('step')).toBe('Waiting for you to sign in');
    expect(waiting.text('clock')).toBe('');
    waiting.dom.window.close();
    const done = await open(homeStatusFile({ state: 'done', name: 'Brick', title: 'Blender live view', step: null, since: null, spec: null, at }));
    expect(done.cls()).toBe('done');
    expect(done.text('state')).toBe('Done');
    expect(done.text('label')).toBe('Last job');
    expect(done.text('step')).toBe('');
    done.dom.window.close();
  });

  it('shows a job title as plain text, whatever is in it', async () => {
    const at = Math.floor(Date.now() / 1000);
    const title = '<img src=x onerror="window.__owned=1"></script><b>big</b>';
    const page = await open(homeStatusFile({ state: 'working', name: '<i>Brick</i>', title, step: '<u>step</u>', since: at, spec: null, at }));
    expect(page.text('title')).toBe(title);
    expect(page.text('name')).toBe("<i>Brick</i>'s computer");
    expect(page.dom.window.document.querySelector('#title img, #title b, #name i, #step u')).toBeNull();
    expect((page.dom.window as unknown as { __owned?: number }).__owned).toBeUndefined();
    page.dom.window.close();
  });

  it('cuts a very long title to two lines of text and a state it does not know is Ready', async () => {
    const at = Math.floor(Date.now() / 1000);
    const long = 'x'.repeat(500);
    const page = await open(homeStatusFile({ state: 'working', name: null, title: long, step: null, since: null, spec: null, at }));
    expect(page.text('title').length).toBeLessThanOrEqual(120);
    expect(page.text('name')).toBe("Your Brick's computer");
    page.dom.window.close();
    const odd = await open('window.UNIVERSE_NOW = {"state":"exploding","title":"x"};');
    expect(odd.cls()).toBe('ready');
    odd.dom.window.close();
  });

  it('cuts texts by whole characters: an emoji at the cut is dropped whole, never split in two', async () => {
    const at = Math.floor(Date.now() / 1000);
    // 119 letters then two emoji: the cut falls between the two, and a split pair would leave half an emoji
    const title = `${'x'.repeat(119)}\u{1F600}\u{1F600}`;
    const page = await open(`window.UNIVERSE_NOW = ${JSON.stringify({ state: 'working', name: null, title, step: `${'y'.repeat(139)}\u{1F600}\u{1F600}`, since: null, spec: null, at })};`);
    expect(page.text('title')).toBe(`${'x'.repeat(119)}\u{1F600}`);
    expect(page.text('step')).toBe(`${'y'.repeat(139)}\u{1F600}`);
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(page.text('title') + page.text('step'))).toBe(false);
    page.dom.window.close();
  });

  it('turns right to left and shows Arabic words when asked', async () => {
    const page = await open(null, '?demo=working&lang=ar');
    expect(page.dom.window.document.documentElement.dir).toBe('rtl');
    expect(page.dom.window.document.documentElement.lang).toBe('ar');
    expect(page.text('state')).toBe('يعمل');
    page.dom.window.close();
  });

  it('turns right to left for the status Orbit writes for someone who plays in Arabic', async () => {
    const at = Math.floor(Date.now() / 1000);
    const page = await open(homeStatusFile({ state: 'waiting', name: 'Brick', title: 'حجز موعد', step: 'بانتظار أن تسجّل الدخول', since: null, spec: null, at, lang: 'ar' }));
    expect(page.dom.window.document.documentElement.dir).toBe('rtl');
    expect(page.text('name')).toBe('كمبيوتر Brick');
    expect(page.text('state')).toBe('بانتظارك');
    expect(page.text('step')).toBe('بانتظار أن تسجّل الدخول');
    page.dom.window.close();
  });

  it('says in Arabic how long a job has run, with units, so it cannot be read as a time of day', async () => {
    const at = Math.floor(Date.now() / 1000);
    const job = { state: 'working' as const, name: 'Brick', title: 'حجز موعد', step: null, spec: null, at, lang: 'ar' as const };
    for (const [ago, clock] of [[131, /^2 د 1\d ث$/], [3731, /^1 س 2 د 1\d ث$/], [3600, /^1 س 0 د \d ث$/]] as const) {
      const page = await open(homeStatusFile({ ...job, since: at - ago }));
      expect(page.text('what')).toBe('الوقت المنقضي');
      expect(page.text('clock')).toMatch(clock);
      page.dom.window.close();
    }
    // No start time: no "time passed" with nothing after it
    const page = await open(homeStatusFile({ ...job, since: null }));
    expect(page.text('what')).toBe('يعمل');
    expect(page.text('clock')).toBe('');
    page.dom.window.close();
  });

  it('says in Arabic that only the person can watch, and that the Brick types nothing of theirs', async () => {
    const page = await open(null, '?demo=working&lang=ar');
    expect(page.text('foot')).toBe('أنت وحدك من يمكنه مشاهدة هذه الشاشة. لا يكتب الـBrick أيًّا من بياناتك.');
    page.dom.window.close();
  });

  it('shows a picture of each state with ?demo, with no file read', async () => {
    for (const [demo, state] of [['working', 'Working'], ['waiting', 'Waiting for you'], ['ready', 'Ready'], ['done', 'Done']] as const) {
      const page = await open(null, `?demo=${demo}`);
      expect(page.text('state')).toBe(state);
      page.dom.window.close();
    }
  });
});

const have = (command: string) => spawnSync('sh', ['-c', `command -v ${command}`]).status === 0;
const python = have('python3') ? it : it.skip;

describe('the browser window covers the whole screen of the computer', () => {
  /** The lines of universe-up that read the real screen size, run in a real shell with a screen of the given size (or none). */
  const sizeFor = (screen: string | null) => {
    const lines = up().split('\n');
    const from = lines.findIndex((line) => line.startsWith('SCREEN="$('));
    const to = lines.findIndex((line, i) => i > from && line === 'esac');
    const chosen = lines.slice(from, to + 1).join('\n');
    const dir = mkdtempSync(join(tmpdir(), 'universe-screen-'));
    try {
      const fake = screen === null ? '#!/bin/sh\nexit 1\n' : `#!/bin/sh\necho "  dimensions:    ${screen} pixels (488x305 millimeters)"\n`;
      writeFileSync(join(dir, 'xdpyinfo'), fake, { mode: 0o755 });
      const run = spawnSync('sh', ['-c', `WIDTH=1440\nHEIGHT=900\n${chosen}\nprintf '%sx%s' "$WIDTH" "$HEIGHT"`], { encoding: 'utf8', env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });
      return run.stdout;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it('sizes the window from the screen that is there, before the browser starts, and does not trust the told size alone', () => {
    const script = up();
    expect(script).toContain("xdpyinfo 2>/dev/null | awk '/dimensions:/");
    expect(script.indexOf('SCREEN="$(')).toBeGreaterThan(script.indexOf('run x11vnc'));
    expect(script.indexOf('SCREEN="$(')).toBeLessThan(script.indexOf('nohup setsid chromium'));
    expect(DOCKERFILE).toContain('x11-utils');
  });

  it('a bigger screen than the told one gives the window the bigger size (a 1440x900 window on a 1920x1200 screen was the black box)', () => {
    expect(sizeFor('1920x1200')).toBe('1920x1200');
    expect(sizeFor('1440x900')).toBe('1440x900');
  });

  it('a screen whose size cannot be read keeps the told size', () => {
    expect(sizeFor(null)).toBe('1440x900');
    expect(sizeFor('garbage')).toBe('1440x900');
    expect(sizeFor('0x0')).toBe('1440x900');
  });

  it('brings every window over the screen when the browser starts or a person or Orbit brings the computer up, and never from the supervisor', () => {
    const script = up();
    expect(script).toContain('FIT=0\n[ "$CHILD" = "1" ] || FIT=1');
    expect(script.indexOf('FIT=1\n  nohup setsid chromium')).toBeGreaterThan(-1);
    expect(script).toContain('if [ "$FIT" = "1" ]; then');
    expect(script).toContain("python3 - \"$WIDTH\" \"$HEIGHT\" >>\"$LOGS/fit.log\" 2>&1 <<'FITEND' || true");
    // After the browser answers, and before the computer says ready
    expect(script.indexOf('if [ "$FIT" = "1" ]')).toBeGreaterThan(script.indexOf('if ! answers 9222; then echo "ready=0 reason=browser"'));
    expect(script.indexOf('if [ "$FIT" = "1" ]')).toBeLessThan(script.indexOf('echo "ready=1'));
    // Only the browser's own window state is touched: no input, no page, no script run in a page
    const fit = fitScript();
    expect(fit).not.toMatch(/Input\.|Runtime\.|Page\.|Target\.attach|Emulation\./);
    expect(fit).toContain('Browser.setWindowBounds');
  });

  const fitScript = () => {
    const match = up().match(/<<'FITEND' \|\| true\n([\s\S]*?)\nFITEND\n/);
    expect(match).not.toBeNull();
    return match![1];
  };

  /** A browser's DevTools that keeps its window where the test says, and records every call it is asked for. */
  const devtools = async (window: { windowState: string; width: number; height: number }, mode: 'answer' | 'close' | 'silent' = 'answer') => {
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const server = createServer((req, res) => {
      if (req.url === '/json/version') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${(server.address() as AddressInfo).port}/devtools/browser/test` }));
      } else {
        res.statusCode = 404;
        res.end();
      }
    });
    server.on('upgrade', (req, socket) => {
      // A browser that closes during the upgrade, and one that takes the upgrade and then never answers
      if (mode === 'close') return void socket.destroy();
      if (mode === 'silent') {
        socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')}\r\n\r\n`);
        return;
      }
      const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      let buffer = Buffer.alloc(0);
      const reply = (message: unknown) => {
        const data = Buffer.from(JSON.stringify(message));
        const head = data.length < 126 ? Buffer.from([0x81, data.length]) : Buffer.from([0x81, 126, data.length >> 8, data.length & 255]);
        socket.write(Buffer.concat([head, data]));
      };
      socket.on('data', (chunk) => {
        buffer = Buffer.concat([buffer, chunk]);
        for (;;) {
          if (buffer.length < 2) return;
          let length = buffer[1] & 0x7f;
          let offset = 2;
          if (length === 126) {
            length = buffer.readUInt16BE(2);
            offset = 4;
          }
          if (buffer.length < offset + 4 + length) return;
          const mask = buffer.subarray(offset, offset + 4);
          const body = Buffer.from(buffer.subarray(offset + 4, offset + 4 + length).map((byte, i) => byte ^ mask[i % 4]));
          buffer = buffer.subarray(offset + 4 + length);
          const { id, method, params } = JSON.parse(body.toString());
          calls.push({ method, params });
          if (method === 'Target.getTargets') {
            reply({ id, result: { targetInfos: [{ targetId: 'a', type: 'page' }, { targetId: 'b', type: 'page' }, { targetId: 'w', type: 'service_worker' }] } });
          } else if (method === 'Browser.getWindowForTarget') {
            reply({ id, result: { windowId: 7, bounds: { left: 0, top: 0, ...window } } });
          } else reply({ id, result: {} });
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return { calls, port: (server.address() as AddressInfo).port, close: () => server.close() };
  };

  const runFit = async (window: { windowState: string; width: number; height: number }, screen: [number, number], mode: 'answer' | 'close' | 'silent' = 'answer', seconds = 15) => {
    const dir = mkdtempSync(join(tmpdir(), 'universe-fit-'));
    const fake = await devtools(window, mode);
    try {
      // The script talks to port 9222 in the image; here it is pointed at the test's own browser
      writeFileSync(join(dir, 'fit.py'), fitScript().split('9222').join(String(fake.port)).replace('FIT_SECONDS = 15', `FIT_SECONDS = ${seconds}`));
      const child = spawn('python3', ['-I', join(dir, 'fit.py'), String(screen[0]), String(screen[1])], { stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      let err = '';
      child.stdout.on('data', (data) => (out += data));
      child.stderr.on('data', (data) => (err += data));
      const code = await new Promise<number | null>((resolve) => child.on('close', resolve));
      return { code, out, err, calls: fake.calls.map((call) => call.method + ' ' + JSON.stringify(call.params.bounds ?? {})) };
    } finally {
      fake.close();
      rmSync(dir, { recursive: true, force: true });
    }
  };

  python('a window smaller than the screen is made normal and then maximized, once for each window', async () => {
    const result = await runFit({ windowState: 'normal', width: 1440, height: 900 }, [1920, 1200]);
    expect(result.code).toBe(0);
    expect(result.calls.filter((call) => call.startsWith('Browser.setWindowBounds'))).toEqual([
      'Browser.setWindowBounds {"windowState":"normal"}',
      'Browser.setWindowBounds {"windowState":"maximized"}',
    ]);
    expect(result.out).toContain('fitted window 7');
  });

  python('a window that already covers the screen is left alone', async () => {
    const full = await runFit({ windowState: 'maximized', width: 1920, height: 1200 }, [1920, 1200]);
    expect(full.code).toBe(0);
    expect(full.calls.some((call) => call.startsWith('Browser.setWindowBounds'))).toBe(false);
    const fullScreen = await runFit({ windowState: 'fullscreen', width: 1920, height: 1200 }, [1920, 1200]);
    expect(fullScreen.calls.some((call) => call.startsWith('Browser.setWindowBounds'))).toBe(false);
    // Maximized but not over the screen (the screen is bigger than when it was maximized): fitted again
    const stale = await runFit({ windowState: 'maximized', width: 1440, height: 900 }, [1920, 1200]);
    expect(stale.calls.filter((call) => call.startsWith('Browser.setWindowBounds'))).toHaveLength(2);
  });

  python('a browser that closes during the upgrade ends the fit at once instead of waiting for ever', async () => {
    const started = Date.now();
    const result = await runFit({ windowState: 'normal', width: 1440, height: 900 }, [1920, 1200], 'close');
    expect(result.code).not.toBe(0);
    expect(result.err).toContain('devtools closed during the upgrade');
    expect(Date.now() - started).toBeLessThan(5000);
  });

  python('a browser that stops answering half way ends the fit at the deadline for the whole fit', async () => {
    const started = Date.now();
    const result = await runFit({ windowState: 'normal', width: 1440, height: 900 }, [1920, 1200], 'silent', 1);
    expect(result.code).not.toBe(0);
    expect(result.err).toContain('fit took longer than 1 seconds');
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('the deadline is shorter than the wait the start-up allows for the computer to come up, and a failed fit never stops it being ready', () => {
    expect(fitScript()).toMatch(/FIT_SECONDS = 15\b/);
    expect(up()).toContain("<<'FITEND' || true");
  });

  it('the combined image has a set-up version of its own, apart from the one the Home page change shipped with (6)', () => {
    expect(Number(IMAGE_SETUP_VERSION)).not.toBe(6);
    expect(Number(IMAGE_SETUP_VERSION)).toBeGreaterThan(6);
  });
});
