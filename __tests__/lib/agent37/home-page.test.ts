/**
 * The Home page every Brick computer opens on: what the image holds for it, that the browser always starts on it (never a blank tab), and what the page
 * itself does with what Orbit writes for it (run for real in a page of its own, with the status file served the way the machine would).
 * What cannot be run here (the real browser's policy, the window, the screen on a phone) is proved on the first real machine.
 */
import { spawnSync } from 'node:child_process';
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
    expect(script).toContain('--force-dark-mode');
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
    expect(Number(IMAGE_SETUP_VERSION)).toBeGreaterThanOrEqual(5);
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
