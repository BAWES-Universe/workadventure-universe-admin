'use strict';

// Opens one page in a throwaway browser and takes pictures of it. Everything about the page is hostile input: it gets no network, only its own
// files, a time limit and a browser of its own that is destroyed afterwards. Nothing about the page is ever written to a log or to disk here.

const crypto = require('node:crypto');
const net = require('node:net');

/**
 * Where the page is served from when Orbit names no address: a name that can never resolve (RFC 2606). Orbit sends the address
 * viewers really get it from, so a page cannot tell the two apart by looking. Either way no request for it leaves the browser.
 */
const DEFAULT_BASE = 'https://page.invalid/v/';

/** The screen sizes pictured: Playwright's default desktop window, and a current phone (390x844 CSS pixels). */
const DESKTOP = { width: 1280, height: 720 };
const PHONE = { width: 390, height: 844 };
/** A contact sheet of the version's own image files: 4 by 4, each drawn into 312 pixels. 1280x1280 is inside what the decision models read. */
const SHEET = { side: 1280, cell: 320, columns: 4 };
const PER_SHEET = SHEET.columns * SHEET.columns;
/** The pictures of the page itself: on load, a moment later, after taps, after keys, on a phone. */
const VIEWS = 5;
/** How much may lie outside the window before it counts as something a viewer scrolls to. */
const SLACK = 16;
/**
 * Scrolled windowfuls share a picture, each at full size: two wide ones above each other, four phone ones side by side. Both stay
 * within the 1568 pixels a side that the decision models read.
 */
const DESKTOP_GRID = { columns: 1, rows: 2 };
const PHONE_GRID = { columns: 4, rows: 1 };
/** How many scrolling boxes of one page are looked into. A page with more is not seen whole. */
const MAX_BOXES = 50;
const JPEG_QUALITY = 70;
/** How long one step (a tap, a picture, reading the words) may take. A page that spins its processor fails here instead of hanging. */
const STEP_MS = 8_000;
/** What comes on top of the two waits for one page: the taps, the pictures and the sheets. */
const REST_MS = 60_000;

/**
 * The box a viewer's browser puts a page in: scripts run, the page has no origin of its own. A drawing (SVG) runs nothing. Network limits are
 * NOT written here on purpose: every request has to reach the interception below, so a page that reaches outside is seen, not silently stopped.
 */
// The script line matches what a viewer is served (no eval, no worker from a blob, no frame, no plugin), with https left open so an outside
// script still reaches the interception below and is counted
const PAGE_BOX = "sandbox allow-scripts allow-popups; script-src 'unsafe-inline' https:; base-uri 'none'; object-src 'none'; worker-src 'none'";
const DRAWING_BOX = 'sandbox';

const LAUNCH_ARGS = [
  '--disable-background-networking',
  '--disable-component-update',
  '--disable-domain-reliability',
  '--disable-sync',
  '--no-first-run',
  '--no-default-browser-check',
  '--dns-prefetch-disable',
  '--disable-breakpad',
  '--mute-audio',
  // No direct UDP (WebRTC): everything has to go through the proxy, which goes nowhere
  '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
  '--webrtc-ip-handling-policy=disable_non_proxied_udp',
  // No 3D: shader code of a page would be compiled in the graphics process, which Chromium's sandbox does not cover here. A page that
  // asks for it is reported as not seen whole
  '--disable-3d-apis',
  '--disable-gpu',
  '--disable-blink-features=AutomationControlled',
];

/**
 * A proxy that answers nothing. Every request the browser makes that was not served from the version's own files ends here, including
 * ones the interception cannot see (a preconnect, a worker's own socket), so each one is counted.
 */
function deadEnd() {
  let hits = 0;
  const server = net.createServer((socket) => {
    hits += 1;
    socket.destroy();
  });
  server.on('error', () => {});
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({ port: server.address().port, hits: () => hits, close: () => server.close() }));
  });
}

function launch(proxyPort) {
  // Loaded when first needed, so the request checks in server.js can be tested without a browser installed
  const { chromium } = require('playwright-core');
  return chromium.launch({
    // The browser's own sandbox stays ON. Where it cannot start, nothing is opened: there is no fallback that switches it off.
    chromiumSandbox: true,
    args: LAUNCH_ARGS,
    proxy: { server: 'http://127.0.0.1:' + proxyPort, bypass: '<-loopback>' },
    env: { HOME: process.env.HOME || '/tmp', PATH: process.env.PATH || '' },
    ...(process.env.PAGE_OPENER_BROWSER ? { executablePath: process.env.PAGE_OPENER_BROWSER } : {}),
  });
}

/** Whether a browser with its sandbox on can start here at all. */
async function selfTest() {
  let browser;
  try {
    browser = await launch(9);
    return true;
  } catch {
    return false;
  } finally {
    await browser?.close().catch(() => {});
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The result of one step, or undefined when it failed or took too long. */
function within(promise, ms) {
  let timer;
  return Promise.race([
    promise.catch(() => undefined),
    new Promise((resolve) => { timer = setTimeout(() => resolve(undefined), ms); }),
  ]).finally(() => clearTimeout(timer));
}

async function closeBrowser(browser) {
  let closed = false;
  await within(browser.close().then(() => { closed = true; }), STEP_MS);
  // A browser that will not close would keep a hostile page running: the whole box ends and is started again
  if (!closed && browser.isConnected()) process.exit(70);
}

/** Where the browser says things are, from its own layout tree: nothing the page runs can answer for it, closed shadow roots included. */
async function layout(cdp) {
  return within(cdp.send('DOMSnapshot.captureSnapshot', { computedStyles: ['overflow-x', 'overflow-y'], includeDOMRects: true }), STEP_MS);
}

/** Every line the page shows, each once, up to the limit. */
async function readWords(cdp, lines, limit) {
  const snapshot = await layout(cdp);
  if (!snapshot) {
    lines.cut = true;
    return;
  }
  const { strings, documents } = snapshot;
  for (const document of documents) {
    const found = [...document.layout.text, ...(document.nodes.inputValue?.value ?? []), ...(document.nodes.textValue?.value ?? [])];
    for (const index of found) {
      if (index < 0) continue;
      for (const line of strings[index].split('\n')) {
        const clean = line.trim();
        if (!clean || lines.seen.has(clean)) continue;
        if (lines.size + clean.length + 1 > limit) {
          lines.cut = true;
          return;
        }
        lines.seen.add(clean);
        lines.size += clean.length + 1;
      }
    }
  }
}

/**
 * Which ways the window scrolls for a viewer, and which boxes scroll inside it: { across, down, boxes }, or null when it cannot be
 * told. What is hidden with `overflow: hidden` is not something a viewer can scroll to, so it does not count.
 */
async function scrollers(cdp) {
  const snapshot = await layout(cdp);
  if (!snapshot) return null;
  const { strings, documents } = snapshot;
  const [document] = documents;
  const { nodeIndex, styles, clientRects, scrollRects } = document.layout;
  const page = { across: true, down: true };
  const boxes = [];
  // As a browser does it: the window takes its overflow from <html>, or from <body> when <html> says nothing
  let rootSpeaks = false;
  const scrolls = (value) => value === 'auto' || value === 'scroll';
  nodeIndex.forEach((node, at) => {
    const name = strings[document.nodes.nodeName[node]];
    const [x = 'visible', y = 'visible'] = (styles[at] ?? []).map((index) => strings[index]);
    const root = name === 'HTML';
    if (root) rootSpeaks = x !== 'visible' || y !== 'visible';
    if ((root && rootSpeaks) || (name === 'BODY' && !rootSpeaks)) {
      page.across = x !== 'hidden' && x !== 'clip';
      page.down = y !== 'hidden' && y !== 'clip';
      return;
    }
    const client = clientRects[at];
    const scroll = scrollRects[at];
    // What is typed into a field is read as words
    if (root || name === 'TEXTAREA' || name === 'SELECT' || !client?.length || !scroll?.length || client[2] <= 0 || client[3] <= 0) return;
    const across = scrolls(x) && scroll[2] > client[2] + SLACK;
    const down = scrolls(y) && scroll[3] > client[3] + SLACK;
    if (across || down) boxes.push({ id: document.nodes.backendNodeId[node], across, down });
  });
  return { ...page, boxes };
}

// The two functions below run in a world of our own, whose built-ins the page's scripts cannot reach. `this` is a box, or the window.

/** How far this can be scrolled, whichever way it runs (right to left and bottom-up lists count downwards from nought). */
const RANGE = `function (isWindow, slack) {
  const box = isWindow ? null : this;
  let seenFirst = true;
  if (box) {
    if (!box.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return null;
    const first = box.getBoundingClientRect();
    seenFirst = first.top >= -slack && first.left >= -slack && first.bottom <= innerHeight + slack && first.right <= innerWidth + slack;
    box.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
    const now = box.getBoundingClientRect();
    if (Math.min(now.right, innerWidth) - Math.max(now.left, 0) <= slack || Math.min(now.bottom, innerHeight) - Math.max(now.top, 0) <= slack) return null;
  }
  (box || document.documentElement).style?.setProperty('scroll-snap-type', 'none', 'important');
  const target = box || window;
  const get = () => (box ? [box.scrollLeft, box.scrollTop] : [scrollX, scrollY]);
  const at = get();
  target.scrollTo({ left: 1e7, top: 1e7, behavior: 'instant' });
  const max = get();
  target.scrollTo({ left: -1e7, top: -1e7, behavior: 'instant' });
  const min = get();
  target.scrollTo({ left: at[0], top: at[1], behavior: 'instant' });
  const step = box ? [Math.min(box.clientWidth, innerWidth), Math.min(box.clientHeight, innerHeight)] : [innerWidth, innerHeight];
  return { at, min, max, step, seenFirst };
}`;

/** Scrolls to one place, bringing a box into the window first, and says where it got to. */
const GO = `function (isWindow, x, y) {
  const box = isWindow ? null : this;
  if (box) box.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
  (box || window).scrollTo({ left: x, top: y, behavior: 'instant' });
  return box ? [box.scrollLeft, box.scrollTop] : [scrollX, scrollY];
}`;

/** Where to stop along one way, so that nothing between the two ends is missed. */
function stops(min, max, step) {
  const out = [min];
  while (out[out.length - 1] < max - SLACK && out.length < 1_000) out.push(Math.min(out[out.length - 1] + Math.max(40, step), max));
  return out;
}

/**
 * Takes one picture of each further windowful: the window's first, then each box's own, one at a time. False when some of it cannot
 * be pictured: more than `most` windowfuls, content that grows as it is scrolled, or a page that will not be scrolled.
 */
async function walk(cdp, most, shoot) {
  const found = await scrollers(cdp);
  if (!found || found.boxes.length > MAX_BOXES) return false;
  const { frameTree } = await cdp.send('Page.getFrameTree');
  const { executionContextId } = await cdp.send('Page.createIsolatedWorld', { frameId: frameTree.frame.id });
  const call = async (objectId, functionDeclaration, args) => {
    const reply = await cdp.send('Runtime.callFunctionOn', { objectId, functionDeclaration, arguments: args.map((value) => ({ value })), returnByValue: true });
    if (reply.exceptionDetails) throw new Error('scroll_failed');
    return reply.result.value;
  };
  const { result: self } = await cdp.send('Runtime.evaluate', { contextId: executionContextId, expression: 'window' });
  const targets = [{ objectId: self.objectId, isWindow: true, across: found.across, down: found.down }];
  for (const box of found.boxes) {
    const { object } = await cdp.send('DOM.resolveNode', { backendNodeId: box.id, executionContextId });
    targets.push({ objectId: object.objectId, isWindow: false, across: box.across, down: box.down });
  }
  const home = await call(self.objectId, 'function () { return [scrollX, scrollY]; }', []);
  const back = () => call(self.objectId, GO, [true, home[0], home[1]]);

  // Everything is measured before anything is pictured, so a page with too much of it is told at once
  let total = 0;
  for (const target of targets) {
    const range = await call(target.objectId, RANGE, [target.isWindow, SLACK]);
    await back();
    if (!range) continue;
    const { at, min, max, step, seenFirst } = range;
    const xs = target.across ? stops(min[0], max[0], step[0]) : [at[0]];
    const ys = target.down ? stops(min[1], max[1], step[1]) : [at[1]];
    const shots = [];
    for (const y of ys) {
      for (const x of xs) {
        // Where it already stands was pictured with the page, when it stood in the first window
        if (seenFirst && Math.abs(x - at[0]) <= SLACK && Math.abs(y - at[1]) <= SLACK) continue;
        shots.push([x, y]);
      }
    }
    Object.assign(target, { range, shots });
    total += shots.length;
    if (total > most) return false;
  }

  let whole = true;
  for (const target of targets) {
    if (!target.shots?.length) continue;
    const reached = [];
    for (const [x, y] of target.shots) {
      reached.push(await call(target.objectId, GO, [target.isWindow, x, y]));
      await sleep(300);
      await shoot();
    }
    const after = await call(target.objectId, RANGE, [target.isWindow, SLACK]);
    if (after) {
      const { min, max, step } = target.range;
      for (const axis of [0, 1]) {
        if (!(axis ? target.down : target.across)) continue;
        // More than a windowful of new content turned up: scrolling it has no end to picture
        if (after.max[axis] - after.min[axis] - (max[axis] - min[axis]) > step[axis]) whole = false;
        for (let i = 0; i < reached.length; i += 1) {
          const asked = Math.min(Math.max(target.shots[i][axis], after.min[axis]), after.max[axis]);
          if (Math.abs(reached[i][axis] - asked) > SLACK) whole = false;
        }
      }
      await call(target.objectId, GO, [target.isWindow, target.range.at[0], target.range.at[1]]);
    }
    await back();
  }
  return whole;
}

/** Several windowfuls on one picture, drawn in a page of our own. Null when one could not be drawn. */
async function together(browser, parts, size, grid) {
  const out = [];
  const per = grid.columns * grid.rows;
  for (let start = 0; start < parts.length; start += per) {
    const group = parts.slice(start, start + per);
    const columns = Math.min(grid.columns, group.length);
    const rows = Math.ceil(group.length / columns);
    const viewport = { width: columns * (size.width + 2) - 2, height: rows * (size.height + 2) - 2 };
    const context = await browser.newContext({ viewport, deviceScaleFactor: 1 });
    try {
      const page = await context.newPage();
      await page.setContent(
        '<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src data:; style-src \'unsafe-inline\'">' +
        '<style>body{margin:0;background:#f0f;display:grid;gap:2px;grid-template-columns:repeat(' + columns + ',' + size.width + 'px);grid-auto-rows:' +
        size.height + 'px}img{display:block;width:' + size.width + 'px;height:' + size.height + 'px}</style>' +
        group.map((part) => '<img src="data:image/jpeg;base64,' + part.toString('base64') + '">').join(''),
        { timeout: STEP_MS * 3 },
      );
      const data = await page.screenshot({ type: 'jpeg', quality: JPEG_QUALITY, timeout: STEP_MS }).catch(() => null);
      if (!data) return null;
      out.push({ view: 'scrolled', data });
    } finally {
      await within(context.close(), STEP_MS);
    }
  }
  return out;
}

/**
 * Runs in the page before its own scripts. Using 3D or a peer connection is reported (once each), since neither is shown here and
 * both work for a viewer. The mark is new for every page, so the page cannot report for us or know what to silence. Everything it
 * relies on is taken before the page can change it.
 */
function watchScript(mark) {
  const say = console.debug.bind(console);
  const apply = Reflect.apply;
  let told3d = false;
  let toldPeer = false;
  const saw3d = () => {
    if (told3d) return;
    told3d = true;
    say(mark + '3d');
  };
  const sawPeer = () => {
    if (toldPeer) return;
    toldPeer = true;
    say(mark + 'webrtc');
  };
  for (const kind of [window.HTMLCanvasElement, window.OffscreenCanvas]) {
    if (!kind) continue;
    const get = kind.prototype.getContext;
    kind.prototype.getContext = function getContext(type) {
      if (arguments.length) {
        // Read once, and the very same text handed on: something that answers differently the second time gains nothing
        const name = `${type}`;
        if (name === 'webgl' || name === 'webgl2' || name === 'experimental-webgl' || name === 'webgpu') saw3d();
        arguments[0] = name;
      }
      return apply(get, this, arguments);
    };
  }
  Object.defineProperty(Navigator.prototype, 'gpu', { configurable: false, get: () => { saw3d(); return undefined; } });
  for (const name of ['RTCPeerConnection', 'webkitRTCPeerConnection', 'RTCDataChannel']) {
    Object.defineProperty(window, name, { configurable: false, get: () => { sawPeer(); return undefined; } });
  }
}

/** Opens the page and pictures it. `files` is name -> { type, data }. */
async function visit(browser, job, state) {
  const base = job.base || DEFAULT_BASE;
  const version = browser.version().split('.')[0];
  const context = await browser.newContext({
    viewport: DESKTOP,
    // Service workers are refused by the box itself (no origin of its own). Playwright's own block is a script in the page, which fails there.
    acceptDownloads: false,
    permissions: [],
    locale: 'en-US',
    deviceScaleFactor: 1,
    userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/' + version + '.0.0.0 Safari/537.36',
  });
  const mark = crypto.randomBytes(16).toString('hex') + ':';
  await context.addInitScript(watchScript, mark);
  let page;
  const fromPopup = (request) => {
    try {
      return request.frame().page() !== page;
    } catch {
      // A new window's first request comes before it has a frame
      return request.isNavigationRequest();
    }
  };
  await context.route('**/*', async (route) => {
    const url = route.request().url();
    if (url.startsWith(base)) {
      let name = '';
      try {
        name = decodeURIComponent(new URL(url).pathname.slice(new URL(base).pathname.length));
      } catch {
        name = '';
      }
      const file = job.files.get(name);
      if (file) {
        const isEntry = name === job.entry;
        return route.fulfill({
          status: 200,
          body: file.data,
          headers: {
            'Content-Type': file.type,
            'X-Content-Type-Options': 'nosniff',
            'Cache-Control': 'no-store',
            // The page is in a box with no origin, so it reads the files beside it as a stranger would: they allow that, as the real ones do
            ...(isEntry
              ? { 'Content-Security-Policy': file.type.startsWith('image/svg') ? DRAWING_BOX : PAGE_BOX }
              : { 'Access-Control-Allow-Origin': '*', 'Cross-Origin-Resource-Policy': 'cross-origin' }),
          },
        });
      }
      // A file the version does not have is missing for a viewer too
      return route.fulfill({ status: 404, body: '' });
    }
    if (url === new URL(base).origin + '/favicon.ico') return route.fulfill({ status: 404, body: '' });
    // A window the page opens (a "Share" button) is not the page: a viewer may open one, and here it is closed
    if (!fromPopup(route.request())) state.outside += 1;
    return route.abort('blockedbyclient');
  });
  await context.routeWebSocket(/.*/, (socket) => {
    state.outside += 1;
    socket.close();
  });
  context.on('page', (other) => {
    if (!page || other === page) return;
    state.popups += 1;
    other.close().catch(() => {});
  });

  page = await context.newPage();
  page.on('crash', () => { state.crashed = true; });
  page.on('pageerror', () => { state.errors += 1; });
  // A frame inside the page is not looked into here, so a page with one is not seen whole
  page.on('frameattached', () => { state.gaps.add('frames'); });
  page.on('console', (message) => {
    const text = message.text();
    if (text === mark + '3d') state.gaps.add('3d');
    if (text === mark + 'webrtc') state.gaps.add('webrtc');
  });
  page.on('dialog', (dialog) => {
    state.dialogs += 1;
    dialog.dismiss().catch(() => {});
  });
  page.on('download', (download) => {
    state.downloads += 1;
    download.cancel().catch(() => {});
  });
  const cdp = await context.newCDPSession(page);

  const entry = base + encodeURIComponent(job.entry);
  const loaded = await page.goto(entry, { waitUntil: 'load', timeout: job.loadMs }).then(() => true, () => false);
  if (!loaded) state.slow = true;

  const lines = { seen: new Set(), size: 0, cut: false };
  const picture = async (view, keep) => {
    if (state.crashed) return;
    // A page that sent itself somewhere else is no longer the version: it is not pictured as if it were
    if (!page.url().startsWith(base)) {
      state.left = true;
      return;
    }
    await readWords(cdp, lines, job.maxWords);
    const data = await page.screenshot({ type: 'jpeg', quality: keep ? 90 : JPEG_QUALITY, timeout: STEP_MS }).catch(() => null);
    if (!data) state.slow = true;
    else if (keep) keep.push(data);
    else state.views.push({ view, data });
  };
  const press = async (key) => { await within(page.keyboard.press(key), STEP_MS); };
  const tap = async (x, y) => { await within(page.mouse.click(x, y), STEP_MS); };

  // Pictures left for scrolling: what the five views and the sheets of the version's own pictures do not need
  let room = job.maxPictures - VIEWS - Math.ceil(imagesOf(job).length / PER_SHEET);
  /** Pictures every further windowful, or says the page holds more than can be pictured. */
  const scrolled = async (parts, grid) => {
    if (state.crashed || state.left) return;
    const per = grid.columns * grid.rows;
    const whole = await walk(cdp, Math.max(0, room) * per, () => picture('scrolled', parts.shots)).catch(() => false);
    if (!whole) state.gaps.add('scroll');
    room -= Math.ceil(parts.shots.length / per);
  };

  await sleep(1_000);
  await picture('load');
  await sleep(job.laterMs);
  await picture('later');

  // A small fixed set of taps and keys, the same for every page: enough to start most games, never a claim to have played one
  await tap(DESKTOP.width / 2, DESKTOP.height / 2);
  await within(page.locator('button:visible, [role="button"]:visible, input[type="button"]:visible, input[type="submit"]:visible').first().click({ timeout: 2_000 }), 3_000);
  await press('Enter');
  await press('Space');
  await sleep(1_500);
  await picture('after-tap');

  for (const key of ['ArrowUp', 'ArrowRight', 'ArrowDown', 'ArrowLeft', 'KeyW', 'KeyD', 'Space']) await press(key);
  await tap(DESKTOP.width / 2, DESKTOP.height * 0.75);
  await sleep(1_500);
  await picture('after-keys');
  await scrolled(state.wide, DESKTOP_GRID);

  await within(page.setViewportSize(PHONE), STEP_MS);
  await sleep(1_000);
  await picture('phone');
  await scrolled(state.narrow, PHONE_GRID);

  state.words = [...lines.seen].join('\n');
  state.wordsCut = lines.cut;
  await within(context.close(), STEP_MS);
}

/** The pictures the version carries or writes into its code, which the sheets show. */
const imagesOf = (job) => [...job.files].filter(([name, file]) => name !== job.entry && file.type.startsWith('image/')).map(([, file]) => file).concat(job.extra);

/**
 * Our own page, never the submitted one: draws the version's image files so a picture check sees each of them (one to a picture when
 * there is room, a grid of them when there is not), and tells which ones could not be shown legibly.
 */
async function sheets(browser, images, room) {
  const out = [];
  let shown = 0;
  if (!images.length || room < 1) return { pictures: out, shown };
  const alone = images.length <= room;
  const columns = alone ? 1 : SHEET.columns;
  const cell = SHEET.side / columns;
  const perSheet = columns * columns;
  const context = await browser.newContext({ viewport: { width: SHEET.side, height: SHEET.side }, deviceScaleFactor: 1 });
  try {
    const page = await context.newPage();
    for (let start = 0; start < images.length && out.length < room; start += perSheet) {
      const group = images.slice(start, start + perSheet);
      await page.setContent(
        '<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src data:; style-src \'unsafe-inline\'">' +
        '<style>body{margin:0;background:#808080;display:grid;grid-template-columns:repeat(' + columns + ',' + cell + 'px);grid-auto-rows:' + cell + 'px}' +
        // Checks of two greys behind every picture: no single colour can hide in it
        'div{display:flex;align-items:center;justify-content:center;overflow:hidden;background:repeating-conic-gradient(#333 0 25%,#ccc 0 50%) 0 0/32px 32px}' +
        'img{max-width:' + (cell - 8) + 'px;max-height:' + (cell - 8) + 'px}' +
        // A drawing often states no size of its own: it is given the cell
        'img.d{width:' + (cell - 8) + 'px;height:' + (cell - 8) + 'px}</style>' +
        group.map((image) => '<div><img' + (image.type === 'image/svg+xml' ? ' class="d"' : '') +
          ' src="data:' + image.type + ';base64,' + image.data.toString('base64') + '"></div>').join(''),
        { timeout: STEP_MS * 3 },
      );
      const drawn = await within(page.evaluate(async () => {
        const all = [...document.images];
        const read = await Promise.all(all.map((img) => img.decode().then(() => true, () => false)));
        // A long thin strip shrunk to a hair cannot be read, so it does not count as shown
        return all.filter((img, at) => read[at] && (img.classList.contains('d') || img.naturalWidth > 0) &&
          !(img.width < img.naturalWidth / 4 && Math.min(img.width, img.height) < 32)).length;
      }), STEP_MS * 3);
      const data = await page.screenshot({ type: 'jpeg', quality: JPEG_QUALITY, timeout: STEP_MS }).catch(() => null);
      if (drawn === undefined || !data) break;
      shown += drawn;
      out.push({ view: 'files', data });
    }
  } finally {
    await within(context.close(), STEP_MS);
  }
  return { pictures: out, shown };
}

/** True when every picture is one flat colour. Looked at in our own page. */
async function allFlat(browser, views) {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    for (const view of views) {
      const spread = await within(page.evaluate(async (source) => {
        const img = new Image();
        img.src = source;
        await img.decode();
        const canvas = document.createElement('canvas');
        canvas.width = 160;
        canvas.height = 90;
        const paint = canvas.getContext('2d');
        paint.drawImage(img, 0, 0, canvas.width, canvas.height);
        const pixels = paint.getImageData(0, 0, canvas.width, canvas.height).data;
        const low = [255, 255, 255];
        const high = [0, 0, 0];
        for (let i = 0; i < pixels.length; i += 4) {
          for (let c = 0; c < 3; c += 1) {
            low[c] = Math.min(low[c], pixels[i + c]);
            high[c] = Math.max(high[c], pixels[i + c]);
          }
        }
        return Math.max(high[0] - low[0], high[1] - low[1], high[2] - low[2]);
      }, 'data:image/jpeg;base64,' + view.data.toString('base64')), STEP_MS);
      if (spread === undefined || spread > 8) return false;
    }
    return true;
  } finally {
    await within(context.close(), STEP_MS);
  }
}

/**
 * One page, start to end. `job` = { entry, base?, files: Map, extra: [{type,data}], loadMs, laterMs, maxPictures, maxWords }.
 * `extra` are pictures written inside the page's code, shown on the sheets beside the image files.
 * Returns { status: 'loaded' | 'blank' | 'crashed' | 'slow', pictures, words, ... }. Throws only when no browser could start.
 */
async function openPage(job) {
  const state = { views: [], wide: { shots: [], size: DESKTOP, grid: DESKTOP_GRID }, narrow: { shots: [], size: PHONE, grid: PHONE_GRID }, words: '', wordsCut: false, outside: 0, popups: 0, dialogs: 0, downloads: 0, errors: 0, crashed: false, slow: false, left: false, gaps: new Set() };
  const proxy = await deadEnd();
  let browser;
  let timedOut = false;
  try {
    browser = await launch(proxy.port);
    const deadline = setTimeout(() => {
      timedOut = true;
      void closeBrowser(browser);
    }, job.loadMs + job.laterMs + REST_MS);
    try {
      await visit(browser, job, state);
    } catch {
      if (!timedOut) state.crashed = true;
    } finally {
      clearTimeout(deadline);
    }
    const outside = state.outside + proxy.hits();

    const images = imagesOf(job);
    let sheet = { pictures: [], shown: 0 };
    let blank = false;
    const scrolled = [];
    if (!timedOut && !state.crashed && browser.isConnected()) {
      for (const { shots, size, grid } of [state.wide, state.narrow]) {
        const drawn = await together(browser, shots, size, grid).catch(() => null);
        if (drawn) scrolled.push(...drawn);
        else state.gaps.add('scroll');
      }
      sheet = await sheets(browser, images, job.maxPictures - state.views.length - scrolled.length).catch(() => sheet);
      blank = state.views.length > 0 && !state.words && (await allFlat(browser, state.views).catch(() => false));
    }

    // A page that never finished loading did not load, whatever could be pictured of it
    const status = state.crashed ? 'crashed' : timedOut || state.slow || (state.views.length < VIEWS && !state.left) ? 'slow' : blank ? 'blank' : 'loaded';
    return {
      status,
      pictures: [...state.views, ...scrolled, ...sheet.pictures].slice(0, job.maxPictures),
      words: state.words,
      wordsCut: state.wordsCut,
      outside,
      left: state.left,
      imagesGiven: images.length,
      imagesShown: sheet.shown,
      refused: { popups: state.popups, dialogs: state.dialogs, downloads: state.downloads },
      errors: state.errors,
      // What could not be looked at
      gaps: [...state.gaps],
    };
  } finally {
    if (browser) await closeBrowser(browser);
    proxy.close();
  }
}

module.exports = { openPage, selfTest, VIEWS };
