/**
 * The picture of a page on its chat card. It is taken here, once, by a browser of its own (a Gotenberg service that can
 * reach nothing of ours), and kept beside the version's file. A chat only ever shows the image: the page itself never
 * runs on the reader's device, so it can neither hold up their game nor tell its author who is looking.
 *
 * ARTIFACT_PICTURES_URL is the address of that service (`http://name:password@host:3000` when it asks for a sign-in).
 * Without it cards have no picture and nothing else changes. docs/artifact-pictures.md says how it is to be run.
 */
import { createHash } from 'node:crypto';
import { drawingPolicy } from '@/lib/artifact-pass';
import type { ArtifactKind } from '@/lib/artifacts';
import type { ArtifactFiles } from '@/lib/artifact-storage';
import sharp from 'sharp';
import { markdownDocument } from '@/lib/artifact-public';
import { METHOD } from '@/lib/preview-queue';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse, type DefaultTreeAdapterMap } from 'parse5';

/** What `pictureKeyFor` makes, and nothing else in an artifact's folder does. */
export const PICTURE_KEY =
  /^(?:artifacts\/[^/]+|library\/[^/]+\/[^/]+)\/(?:card-[0-9a-f]{32}\.webp|preview-\d+-[0-9a-f]{32}\.(?:webp|jpg|mp4))$/;

/**
 * In the artifact's own folder, named by a digest of the version's file. So there is one per file (a version saved before
 * media has no folder of its own), its address does not give away the page's, and no page or media file can meet it.
 */
export function pictureKeyFor(fileKey: string): string {
  const [root, artifact] = fileKey.split('/');
  return `${root}/${artifact}/card-${createHash('sha256').update(fileKey).digest('hex').slice(0, 32)}.webp`;
}

export const PICTURE_WIDTH = 370;
export const PICTURE_HEIGHT = 222;
const MAX_PICTURE_BYTES = 2 * 1024 * 1024;
const GIVE_UP_AFTER_MS = 15_000;
const STORE_GIVES_UP_AFTER_MS = 10_000;
export const serviceAddress = (): string | null => process.env.ARTIFACT_PICTURES_URL?.replace(/\/+$/, '') || null;

export type PictureSize = 'card' | 'link';
/** How long a page may move before it is pictured, and again on the last try. */
const settles = (kind: ArtifactKind, retry: boolean) => (retry ? 6000 : kind === 'app' ? 2500 : 1500);

/**
 * How the page is pictured. The service renames the page (`/tmp/…/<random>.html`), so its name says nothing: only a page that sent
 * itself elsewhere is refused.
 */
export function captureSettings(kind: ArtifactKind, size: PictureSize, retry: boolean) {
  const app = kind === 'app';
  const link = size === 'link';
  const ready = app
    ? "document.fonts.status === 'loaded'"
    : `(performance.now() >= 8000 ||
    (document.fonts.status === 'loaded' && Array.from(document.images).every(i => i.complete) &&
     performance.now() - window.__stillSince >= 500))`;
  return {
    width: link ? 800 : app ? 640 : PICTURE_WIDTH,
    height: link ? 420 : app ? 384 : PICTURE_HEIGHT,
    deviceScaleFactor: link ? 1.5 : app ? 1.15625 : 2,
    clip: true,
    format: link ? 'jpeg' : 'webp',
    quality: link ? 85 : 80,
    waitForExpression: `(() => {
      if (location.protocol !== 'file:' || !location.pathname.endsWith('.html')) return false;
      if (window.__stillSince === undefined) {
        window.__stillSince = performance.now();
        new MutationObserver(() => { window.__stillSince = performance.now() })
          .observe(document, { childList:true, subtree:true, characterData:true, attributes:true });
      }
      return performance.now() >= ${settles(kind, retry)} && ${ready};
    })()`,
  };
}

/**
 * Runs ahead of the page's own scripts. Without a graphics card one frame of a rich 3D scene takes seconds, and a scene that draws
 * without end keeps the browser busy until the time is up. So once the wait is over the page gets no more frames, one it had asked for
 * before then included. The service sets the picture's size only after that, and a resized canvas is empty: the resize lets go what is
 * held, with whatever the page asks for meanwhile, and one frame after it for a page that redraws over two. The service then sends the
 * same resize again, which the page never hears of. A scene whose frames are slow gets that second one only if it may
 * need it: when that is another draw than the last, when more than one draw was let go, or when it watches its size in a way that
 * empties the canvas late. A page that draws only when something changes may empty its canvas later still, from that watcher or a timer,
 * and ask for its one draw there: what is asked for outside a draw is let through for a second after the resize, with one frame after it
 * as above.
 */
export function heldStill(kind: ArtifactKind, retry: boolean): string {
  return `(() => {
    const next = window.requestAnimationFrame.bind(window);
    const frames = new Map();
    const over = () => performance.now() >= ${settles(kind, retry)};
    let last = 0, slow = false, spare = false, drawing = false, letGo = null, shown = '', late = 0;
    // Slow to come after the one before it, or to be drawn
    const since = (start) => { slow ||= performance.now() - start >= 700; };
    const ask = (frame, sure, final) => {
      const asked = performance.now();
      next((at) => {
        if (!sure) since(asked);
        if (sure || !over()) run(frame, at, final);
      });
    };
    const run = (frame, at, final) => {
      const draw = frames.get(frame);
      if (!frames.delete(frame)) return;
      letGo = final ? draw : null;
      drawing = true;
      const start = performance.now();
      try { draw(at); } catch (error) { setTimeout(() => { throw error; }); } finally { letGo = null; drawing = false; }
      if (!final) since(start);
    };
    window.requestAnimationFrame = (draw) => {
      frames.set(++last, draw);
      const fitted = !drawing && performance.now() < late;
      if (letGo ? !slow || spare || letGo !== draw : fitted || !over()) ask(last, fitted || Boolean(letGo), fitted);
      return last;
    };
    window.cancelAnimationFrame = (frame) => { frames.delete(frame); };
    window.ResizeObserver = class extends ResizeObserver {
      constructor(then) { super(then); spare = true; }
    };
    addEventListener('resize', (event) => {
      if (!over()) return;
      const size = [innerWidth, innerHeight, devicePixelRatio].join();
      if (size === shown) return event.stopImmediatePropagation();
      shown = size;
      next((at) => {
        const held = [...frames.keys()];
        spare ||= held.length > 1;
        held.forEach((frame) => run(frame, at, true));
        late = performance.now() + 1000;
      });
    });
  })()`;
}

/** A request may not carry a sign-in in its address: it goes in the header. */
function reach(service: string): { address: string; headers: Record<string, string> } {
  const url = new URL(service);
  if (!url.username) return { address: service, headers: {} };
  const signIn = `${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`;
  url.username = '';
  url.password = '';
  return { address: url.href.replace(/\/+$/, ''), headers: { Authorization: `Basic ${Buffer.from(signIn).toString('base64')}` } };
}

const START = '<!doctype html><meta charset="utf-8">';

/** The page as the picture's browser is given it: under the same limits as where it opens for a reader. */
export function pictureDocument(content: string, kind: ArtifactKind): string {
  // A drawing has the limits it opens under, taken from there so its card never loads what the drawing itself would not
  // (the two left out mean nothing inside a document). A page's own pictures lie beside it here, so they are `file:`
  const limits =
    kind === 'svg'
      ? drawingPolicy()
          .split('; ')
          .filter((limit) => limit !== 'sandbox' && !limit.startsWith('frame-ancestors'))
      : [
          "default-src 'none'",
          "script-src 'unsafe-inline' https://cdnjs.cloudflare.com https://cdn.jsdelivr.net https://unpkg.com",
          "style-src 'unsafe-inline' https://fonts.googleapis.com",
          'font-src https://fonts.gstatic.com data:',
          'img-src file: data: blob:',
          'media-src file: data: blob:',
        ];
  const policy = [...limits, "connect-src 'none'", "form-action 'none'", "base-uri 'none'"].join('; ');
  const style =
    kind === 'svg'
      ? '<style>body{margin:0;display:grid;place-items:center;height:100vh}svg{display:block;max-width:100vw;max-height:100vh;width:auto;height:auto}</style>'
      : '';
  if (kind === 'markdown') {
    return markdownDocument(content)
      // Its one script tells the page around it how tall it is. Alone here it would answer itself for ever, and never be still
      .replace(/<script>[\s\S]*?<\/script>/, '')
      .replace('img-src https: data:', 'img-src data:')
      .replace(
        '</head>',
        '<style>html{background:#edeaf3}body{margin:5%;border-radius:8px;background:white;color:#17141f;box-shadow:0 4px 16px #211a3333}pre{color:white}</style></head>',
      )
      .replace('<body>', '<body dir="auto">');
  }
  // The policy comes first, so nothing the page holds can get ahead of it
  return `${START}<meta http-equiv="Content-Security-Policy" content="${policy}">${style}${content}`;
}

/** What keeps it from answering, or null when it does. Asked before a page's try is spent, so a service that restarts costs no page its picture. */
export async function serviceTrouble(service: string): Promise<string | null> {
  const { address, headers } = reach(service);
  return fetch(`${address}/health`, { headers, signal: AbortSignal.timeout(3000) }).then(
    (response) => (response.ok ? null : `it answered ${response.status}`),
    (error) => error?.cause?.code ?? error?.name ?? 'unknown',
  );
}

export async function takePicture(
  service: string,
  document: string,
  images: { name: string; body: Uint8Array }[],
  kind: ArtifactKind = 'page',
  size: PictureSize = 'card',
  retry = false,
): Promise<Uint8Array> {
  const form = new FormData();
  // Only what a page's maker wrote can move. The script stands behind the charset, which a browser looks for in the first bytes only
  const shown = ['app', 'page'].includes(kind) ? document.replace(START, (start) => `${start}<script>${heldStill(kind, retry)}</script>`) : document;
  form.append('files', new Blob([shown], { type: 'text/html' }), 'index.html');
  for (const image of images) form.append('files', new Blob([image.body as BlobPart]), image.name);
  const fields = captureSettings(kind, size, retry);
  for (const [name, value] of Object.entries(fields)) form.append(name, String(value));
  const { address, headers } = reach(service);
  const response = await fetch(`${address}/forms/chromium/screenshot/html`, {
    method: 'POST',
    headers,
    body: form,
    signal: AbortSignal.timeout(GIVE_UP_AFTER_MS),
  });
  if (!response.ok) throw new Error(`The picture service answered ${response.status}`);
  return readUpTo(response, MAX_PICTURE_BYTES);
}

async function readUpTo(response: Response, most: number): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let bytes = 0;
  const reader = response.body!.getReader();
  for (let part = await reader.read(); !part.done; part = await reader.read()) {
    bytes += part.value.byteLength;
    if (bytes > most) {
      await reader.cancel();
      throw new Error('The picture service answered with too much');
    }
    parts.push(part.value);
  }
  return new Uint8Array(Buffer.concat(parts));
}

/** A bucket or a database that does not answer must not hold a place in the line for good. */
export function soon<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('The bucket or the database took too long')), STORE_GIVES_UP_AFTER_MS);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

export async function bytesOf(files: ArtifactFiles, key: string): Promise<Uint8Array> {
  return soon(
    files.read(key).then(async (body) => (body instanceof Uint8Array ? body : new Uint8Array(await new Response(body).arrayBuffer()))),
  );
}

export type Keys = Record<string, string>;
export function keys(value: unknown): Keys {
  if (!value || typeof value !== 'object') return {};
  return Object.fromEntries(Object.entries(value).filter(([, key]) => typeof key === 'string' && PICTURE_KEY.test(key)));
}

export function previewKey(file: string, slot: string, revision = ''): string {
  const prefix = file
    .split('/')
    .slice(0, file.startsWith('library/') ? 3 : 2)
    .join('/');
  const id = createHash('sha256')
    .update(JSON.stringify([file, METHOD, slot, revision]))
    .digest('hex')
    .slice(0, 32);
  const ext = slot === 'clip' ? 'mp4' : slot.endsWith('link') ? 'jpg' : 'webp';
  return `${prefix}/preview-${METHOD}-${id}.${ext}`;
}

export function selected(row: { choice?: string; blank?: boolean; pictures?: unknown }, size: PictureSize): string | undefined {
  const map = keys(row.pictures);
  const pick = row.choice && row.choice !== 'auto' ? row.choice : row.blank ? 'moment2' : '';
  return map[pick + size] ?? map[size];
}

/**
 * The picture for Discover and what is made from it. The check there reads the page's words and code, never a picture, so one the
 * owner sent in stays on their links, in chats and in their lists, and Discover shows what the page itself looks like.
 */
export function shelfPicture(row: Parameters<typeof selected>[0], size: PictureSize) {
  return selected(row.choice === 'own' ? { ...row, choice: 'auto' } : row, size);
}

export async function analyse(bytes: Uint8Array) {
  const data = await sharp(bytes).resize(185, 111, { fit: 'fill' }).removeAlpha().toColourspace('srgb').raw().toBuffer();
  const counts = new Map<number, number>();
  let best = 0,
    count = 0;
  for (let i = 0; i < data.length; i += 3) {
    const rgb = data.readUIntBE(i, 3);
    const n = (counts.get(rgb) ?? 0) + 1;
    counts.set(rgb, n);
    if (n > count) {
      count = n;
      best = rgb;
    }
  }
  let close = 0;
  const paper = [best >> 16, (best >> 8) & 255, best & 255];
  for (let i = 0; i < data.length; i += 3) if (paper.every((c, j) => Math.abs(data[i + j] - c) <= 12)) close++;
  return { paper, fraction: close / (185 * 111), solid: counts.size === 1 };
}

export function fallbackFor(kind: ArtifactKind, stats: Awaited<ReturnType<typeof analyse>>, retry: boolean) {
  if (stats.fraction < 0.98) return 'keep';
  if (!retry) return 'retry';
  return kind === 'app' || (kind === 'page' ? stats.fraction >= 0.99 : stats.solid) ? 'typeset' : 'keep';
}

export const escapeHtml = (text: string) =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
export function firstWords(source: string) {
  let words = '';
  function walk(node: DefaultTreeAdapterMap['node']) {
    if (words.length > 160 || ['script', 'style', 'head', 'template', 'noscript'].includes(node.nodeName)) return;
    if ('attrs' in node && node.attrs.some((a) => a.name === 'hidden' || (a.name === 'aria-hidden' && a.value === 'true'))) return;
    if ('value' in node) words += ' ' + node.value;
    if ('childNodes' in node) node.childNodes.forEach(walk);
  }
  walk(parse(source));
  return [...words.replace(/\s+/g, ' ').trim()].slice(0, 120).join('');
}

let fonts: string | undefined;
export function houseFonts() {
  if (fonts) return fonts;
  const embed = (family: string, name: string, subset: string) =>
    [400, 700]
      .map((weight) => {
        const font = readFileSync(join(process.cwd(), 'node_modules', '@fontsource', name, 'files', `${name}-${subset}-${weight}-normal.woff2`));
        return `@font-face{font-family:"${family}";font-weight:${weight};src:url(data:font/woff2;base64,${font.toString(
          'base64',
        )}) format("woff2")}`;
      })
      .join('');
  return (fonts = embed('Inter', 'inter', 'latin') + embed('Noto Sans Arabic', 'noto-sans-arabic', 'arabic'));
}

function luminance(rgb: number[]) {
  const [r, g, b] = rgb.map((n) => (n / 255 <= 0.04045 ? n / 3294.6 : ((n / 255 + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
export function typeset(title: string, words = '', paper = [246, 245, 250]) {
  const l = luminance(paper) + 0.05;
  const ink = l / (luminance([23, 20, 31]) + 0.05) >= 1.05 / l ? '#17141f' : '#fff';
  return pictureDocument(
    `<style>${houseFonts()}
*{box-sizing:border-box;margin:0}
body{width:100vw;height:100vh;overflow:hidden;background:rgb(${paper.join(
      ',',
    )});color:${ink};display:flex;flex-direction:column;justify-content:center;gap:3vh;padding:9vh 9vw;font-family:Inter,"Noto Sans Arabic",sans-serif}
h1,p{display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere}
h1{font-size:clamp(20px,11.5vh,72px);line-height:1.2;padding-bottom:.08em;font-weight:750;letter-spacing:-.015em;text-align:start;text-wrap:balance}
h1:dir(rtl){letter-spacing:0;line-height:1.35}
p{font-size:clamp(12px,6vh,34px);line-height:1.45;opacity:.78}</style>
<body><h1 dir="auto">${escapeHtml(title)}</h1><p dir="auto">${escapeHtml(words)}</p>`,
    'page',
  );
}

export async function encoded(bytes: Uint8Array, size: PictureSize) {
  const image = sharp(bytes, { limitInputPixels: 40_000_000 }).rotate().flatten({ background: '#f6f5fa' });
  if (size === 'card') return image.resize(740, 444).webp({ quality: 80 }).toBuffer();
  for (const quality of [85, 78, 70, 60, 50, 40]) {
    const result = await image.clone().resize(1200, 630).jpeg({ quality }).toBuffer();
    if (result.length < 600_000) return result;
  }
  throw new Error('Picture too large');
}
