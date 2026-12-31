import { chromium } from 'playwright-core';
import { writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';

const FPS = 15, KEEP = 4 * FPS;
const HOSTS = /^https:\/\/(cdnjs\.cloudflare\.com|cdn\.jsdelivr\.net|unpkg\.com|fonts\.googleapis\.com|fonts\.gstatic\.com)(:443)?(\/|$)/;
const steps = [
  { t: 300, key: 'ArrowRight', hold: 900 }, { t: 1500, key: 'Space' }, { t: 2200, key: 'ArrowLeft', hold: 1300 },
  { t: 3900, key: 'ArrowUp', hold: 600 }, { t: 4900, key: 'Space' }, { t: 5500, key: 'ArrowRight', hold: 1200 },
  { t: 7200, tap: [384, 192] }, { t: 8000, key: 'ArrowLeft', hold: 900 },
];

async function record(directory, plan) {
  const browser = await chromium.launch({
    executablePath: '/usr/bin/chromium',
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--use-angle=swiftshader-webgl', '--mute-audio',
      '--force-webrtc-ip-handling-policy=disable_non_proxied_udp'],
  });
  try {
    const context = await browser.newContext({
      viewport: { width: 640, height: 384 }, deviceScaleFactor: 0.75, serviceWorkers: 'block', acceptDownloads: false,
    });
    const page = await context.newPage();
    const own = pathToFileURL(directory + '/').href;
    const src = own + 'index.html';
    await context.route('**/*', async route => {
      const request = route.request();
      const url = request.url();
      if (request.isNavigationRequest()) return url === src ? route.continue() : route.abort();
      if (url.startsWith(own) || /^(data|blob):/.test(url)) return route.continue();
      if (!HOSTS.test(url) || request.method() !== 'GET') return route.abort();
      try {
        const response = await route.fetch({ maxRedirects: 0, timeout: 8000 });
        if (response.ok()) return route.fulfill({ response });
      } catch { /* A missing code or font file leaves the still in place. */ }
      return route.abort();
    });
    context.on('page', extra => { if (extra !== page) void extra.close().catch(() => {}); });
    page.on('dialog', dialog => void dialog.dismiss().catch(() => {}));
    await page.goto(src, { waitUntil: 'load', timeout: 12000 });
    await wait(1500);
    if (!plan.length) {
      const started = await page.evaluate(() => {
        const word = /\b(start|play|begin|go|continue)\b|ابدأ|العب|ابدا/i;
        const button = [...document.querySelectorAll('button,[role=button],a,input[type=button]')].find(el => {
          const box = el.getBoundingClientRect();
          return box.width && box.height && word.test(el.textContent || el.value || '');
        });
        button?.click();
        return Boolean(button);
      });
      if (!started) {
        await page.mouse.click(320, 192);
        await page.keyboard.press('Enter');
        await page.keyboard.press('Space');
      }
      await wait(400);
    }
    const cdp = await context.newCDPSession(page);
    const frames = [];
    let bytes = 0;
    cdp.on('Page.screencastFrame', ({ data, metadata, sessionId }) => {
      bytes += data.length;
      if (bytes <= 96 * 1024 * 1024 && frames.length < 1200) {
        writeFileSync(frames.length + '.jpg', Buffer.from(data, 'base64'));
        frames.push(metadata.timestamp);
      }
      void cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {});
    });
    await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 88 });
    const start = Date.now();
    // Start each step on its own clock so that holds and taps may overlap.
    const later = ms => wait(Math.max(0, Math.min(ms, 10000) + start - Date.now()));
    await Promise.all([later(10000), ...(plan.length ? plan : steps).map(async step => {
      await later(step.t);
      if (step.tap) return page.mouse.click(...step.tap);
      await page.keyboard.down(step.key);
      await later(step.t + (step.hold ?? 80));
      await page.keyboard.up(step.key);
    })]);
    await cdp.send('Page.stopScreencast');
    if (page.url().split('#')[0] !== src || bytes > 96 * 1024 * 1024) return [];
    return frames;
  } finally {
    await browser.close();
  }
}

// Highest four-second sum of luma differences. Cap each difference to favour sustained motion.
export function selection(move, light) {
  let best = 0, top = -1;
  for (let i = 0; i + KEEP <= move.length; i++) {
    const sum = move.slice(i, i + KEEP).reduce((a, v) => a + Math.min(v, 12), 0);
    if (sum > top) { top = sum; best = i; }
  }
  if (top / KEEP < 0.15 || light.length !== move.length) return { clip: false, why: 'nothing moved' };
  const swings = [];
  let direction = 0, ref = light[best];
  for (let i = best; i < best + KEEP; i++) {
    const delta = light[i] - ref;
    if (Math.abs(delta) >= 25) {
      if (Math.sign(delta) !== direction) { swings.push(i); direction = Math.sign(delta); }
      ref = light[i];
    } else if (Math.sign(delta) === direction) ref = light[i];
  }
  if (swings.some((at, i) => i + 6 < swings.length && swings[i + 6] - at <= FPS)) {
    return { clip: false, why: 'flashes' };
  }
  return { clip: true, start: best / FPS };
}

function encode(frames) {
  if (frames.length < 20) return { clip: false, why: 'nothing moved' };
  const list = frames.map((time, i) => {
    const duration = Math.max(0.001, (frames[i + 1] ?? time + 1 / FPS) - time);
    return "file '" + i + ".jpg'\nduration " + duration.toFixed(4);
  });
  writeFileSync('list.txt', list.join('\n'));
  const ff = (...args) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostdin', '-threads', '2',
    '-filter_threads', '1', ...args], { maxBuffer: 8 * 1024 * 1024 }).toString();
  ff('-f', 'concat', '-i', 'list.txt', '-vf', 'fps=15,scale=480:288', '-an', '-c:v', 'libx264', '-threads', '2',
    '-qp', '10', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', 'all.mp4');
  const stats = ff('-i', 'all.mp4', '-vf', 'signalstats,metadata=print:file=-', '-f', 'null', '-');
  const move = [...stats.matchAll(/YDIF=([\d.]+)/g)].map(m => +m[1]);
  const light = [...stats.matchAll(/YAVG=([\d.]+)/g)].map(m => +m[1]);
  const chosen = selection(move, light);
  if (chosen.clip) {
    ff('-ss', String(chosen.start), '-i', 'all.mp4', '-frames:v', String(KEEP), '-an', '-c:v', 'libx264', '-threads', '2',
      '-pix_fmt', 'yuv420p', '-crf', '27', '-movflags', '+faststart', 'clip.mp4');
    for (const [n, offset] of [[1, 0.4], [2, 2], [3, 3.6]]) {
      ff('-ss', String(chosen.start + offset), '-i', 'all.mp4', '-frames:v', '1', '-threads', '1', n + '.png');
    }
  }
  return chosen;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const frames = await record(process.argv[2], JSON.parse(process.argv[3]));
    process.stdout.write(JSON.stringify(encode(frames)));
  } catch {
    process.exitCode = 1;
  }
}
