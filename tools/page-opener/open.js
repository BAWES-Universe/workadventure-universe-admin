'use strict';

// Opens one page in a throwaway browser and takes pictures of it. Everything about the page is hostile input: it gets no network, only its own
// files, a time limit and a browser of its own that is destroyed afterwards. Nothing about the page is ever written to a log or to disk here.

const net = require('node:net');

/** A name that can never resolve (RFC 2606). The page is served from here; no request for it leaves the browser. */
const ORIGIN = 'https://page.invalid';
const BASE = ORIGIN + '/v/';

/** The screen sizes pictured: Playwright's default desktop window, and a current phone (390x844 CSS pixels). */
const DESKTOP = { width: 1280, height: 720 };
const PHONE = { width: 390, height: 844 };
/** A contact sheet of the version's own image files: 4 by 4, each drawn into 312 pixels. 1280x1280 is inside what the decision models read. */
const SHEET = { side: 1280, cell: 320, columns: 4 };
const PER_SHEET = SHEET.columns * SHEET.columns;
/** The pictures of the page itself: on load, a moment later, after taps, after keys, on a phone. */
const VIEWS = 5;
const JPEG_QUALITY = 70;
/** How long one step (a tap, a picture, reading the words) may take. A page that spins its processor fails here instead of hanging. */
const STEP_MS = 8_000;
/** What comes on top of the two waits for one page: the taps, the pictures and the sheets. */
const REST_MS = 45_000;

/**
 * The box a viewer's browser puts a page in: scripts run, the page has no origin of its own. A drawing (SVG) runs nothing. Network limits are
 * NOT written here on purpose: every request has to reach the interception below, so a page that reaches outside is seen, not silently stopped.
 */
const PAGE_BOX = 'sandbox allow-scripts allow-forms allow-popups allow-pointer-lock';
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
  // Games drawn with WebGL would otherwise stay blank on a server with no graphics card
  '--use-angle=swiftshader',
  '--enable-unsafe-swiftshader',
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

/** Every line the page shows, each once, up to the limit. Read in Playwright's own world, so the page cannot answer for itself. */
async function readWords(page, lines, limit) {
  for (const frame of page.frames().slice(0, 20)) {
    const text = await within(frame.locator('body').innerText({ timeout: 2_000 }), 3_000);
    if (!text) continue;
    for (const line of text.split('\n')) {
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

/** Opens the page and pictures it. `files` is name -> { type, data }. */
async function visit(browser, job, state) {
  const context = await browser.newContext({
    viewport: DESKTOP,
    // Service workers are refused by the box itself (no origin of its own). Playwright's own block is a script in the page, which fails there.
    acceptDownloads: false,
    permissions: [],
    locale: 'en-US',
    deviceScaleFactor: 1,
  });
  let page;
  await context.route('**/*', async (route) => {
    const url = route.request().url();
    if (url.startsWith(BASE)) {
      let name = '';
      try {
        name = decodeURIComponent(new URL(url).pathname.slice('/v/'.length));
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
    if (url === ORIGIN + '/favicon.ico') return route.fulfill({ status: 404, body: '' });
    state.outside += 1;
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
  page.on('dialog', (dialog) => {
    state.dialogs += 1;
    dialog.dismiss().catch(() => {});
  });
  page.on('download', (download) => {
    state.downloads += 1;
    download.cancel().catch(() => {});
  });

  const entry = BASE + encodeURIComponent(job.entry);
  const loaded = await page.goto(entry, { waitUntil: 'load', timeout: job.loadMs }).then(() => true, () => false);
  if (!loaded) state.slow = true;

  const lines = { seen: new Set(), size: 0, cut: false };
  const picture = async (view) => {
    if (state.crashed) return;
    // A page that sent itself somewhere else is no longer the version: it is not pictured as if it were
    if (!page.url().startsWith(BASE)) {
      state.left = true;
      return;
    }
    await readWords(page, lines, job.maxWords);
    const data = await page.screenshot({ type: 'jpeg', quality: JPEG_QUALITY, timeout: STEP_MS }).catch(() => null);
    if (data) state.views.push({ view, data });
    else state.slow = true;
  };
  const press = async (key) => { await within(page.keyboard.press(key), STEP_MS); };
  const tap = async (x, y) => { await within(page.mouse.click(x, y), STEP_MS); };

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

  await within(page.setViewportSize(PHONE), STEP_MS);
  await sleep(1_000);
  await picture('phone');

  state.words = [...lines.seen].join('\n');
  state.wordsCut = lines.cut;
  await within(context.close(), STEP_MS);
}

/**
 * Our own page, never the submitted one: draws the version's image files in grids so a picture check sees each of them, and tells which
 * ones the browser could not draw.
 */
async function sheets(browser, images, room) {
  const out = [];
  let shown = 0;
  if (!images.length || room < 1) return { pictures: out, shown };
  const context = await browser.newContext({ viewport: { width: SHEET.side, height: SHEET.side }, deviceScaleFactor: 1 });
  try {
    const page = await context.newPage();
    for (let start = 0; start < images.length && out.length < room; start += PER_SHEET) {
      const group = images.slice(start, start + PER_SHEET);
      await page.setContent(
        '<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src data:; style-src \'unsafe-inline\'">' +
        '<style>body{margin:0;background:#808080;display:grid;grid-template-columns:repeat(' + SHEET.columns + ',' + SHEET.cell + 'px);grid-auto-rows:' + SHEET.cell + 'px}' +
        'div{display:flex;align-items:center;justify-content:center;overflow:hidden}img{max-width:' + (SHEET.cell - 8) + 'px;max-height:' + (SHEET.cell - 8) + 'px}</style>' +
        group.map((image) => '<div><img src="data:' + image.type + ';base64,' + image.data.toString('base64') + '"></div>').join(''),
        { timeout: STEP_MS * 3 },
      );
      const drawn = await within(page.evaluate(async () => {
        const all = [...document.images];
        await Promise.all(all.map((img) => img.decode().catch(() => {})));
        return all.filter((img) => img.complete && img.naturalWidth > 0).length;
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
 * One page, start to end. `job` = { entry, files: Map, extra: [{type,data}], loadMs, laterMs, maxPictures, maxWords }.
 * `extra` are pictures written inside the page's code, shown on the sheets beside the image files.
 * Returns { status: 'loaded' | 'blank' | 'crashed' | 'slow', pictures, words, ... }. Throws only when no browser could start.
 */
async function openPage(job) {
  const state = { views: [], words: '', wordsCut: false, outside: 0, popups: 0, dialogs: 0, downloads: 0, errors: 0, crashed: false, slow: false, left: false };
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

    const images = [...job.files].filter(([name, file]) => name !== job.entry && file.type.startsWith('image/')).map(([, file]) => file).concat(job.extra);
    let sheet = { pictures: [], shown: 0 };
    let blank = false;
    if (!timedOut && !state.crashed && browser.isConnected()) {
      sheet = await sheets(browser, images, job.maxPictures - state.views.length).catch(() => sheet);
      blank = state.views.length > 0 && !state.words && (await allFlat(browser, state.views).catch(() => false));
    }

    const status = state.crashed ? 'crashed' : timedOut || state.views.length < VIEWS && !state.left ? 'slow' : blank ? 'blank' : 'loaded';
    return {
      status,
      pictures: [...state.views, ...sheet.pictures].slice(0, job.maxPictures),
      words: state.words,
      wordsCut: state.wordsCut,
      outside,
      left: state.left,
      imagesGiven: images.length,
      imagesShown: sheet.shown,
      refused: { popups: state.popups, dialogs: state.dialogs, downloads: state.downloads },
      errors: state.errors,
    };
  } finally {
    if (browser) await closeBrowser(browser);
    proxy.close();
  }
}

module.exports = { openPage, selfTest, VIEWS };
