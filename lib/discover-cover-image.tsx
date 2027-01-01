import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { prisma } from './db';
import { artifactFiles } from './artifact-storage';
import { bytesOf, encoded, escapeHtml, houseFonts, selected, serviceAddress, shelfPicture, takePicture } from './artifact-picture';
import { openByLink, type PublicView } from './artifact-service';
import { discoverDetail } from './discover-browse';
import bricks from './preview-bricks.json';

export const COVER_SIZE = { width: 1200, height: 630 };
export type CoverSubject = { subjectId: string; kind: string; version: number; title: string };
const headers = { 'Cache-Control': 'private, no-store, max-age=0', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' };
export function image(bytes: Uint8Array, card = false) {
  return new Response(new Uint8Array(bytes), { headers: { ...headers, 'Content-Type': card ? 'image/webp' : 'image/jpeg' } });
}
/**
 * The covers made of our own words and tiles, by everything that is on them, so a page full of templates doesn't ask the picture
 * service again for each visitor. Who may see one is asked by the caller on every request: nothing here decides that. A cover is
 * tens to a few hundred kilobytes. A failed drawing is not kept, and visitors who arrive together wait for the same one.
 */
const KEPT_COVERS = 200;
const covers = new Map<string, Promise<Uint8Array>>();
function drawn(service: string, html: string, size: 'card' | 'link'): Promise<Uint8Array> {
  const key = size + createHash('sha256').update(html).digest('hex');
  const kept = covers.get(key);
  const cover = kept ?? takePicture(service, html, [], 'page', size).then((bytes) => encoded(bytes, size));
  // Last used goes last, so the first is the one to drop
  covers.delete(key);
  covers.set(key, cover);
  if (!kept) {
    cover.catch(() => {
      if (covers.get(key) === cover) covers.delete(key);
    });
    if (covers.size > KEPT_COVERS) covers.delete(covers.keys().next().value!);
  }
  return cover;
}

/** What lib/fonts has letters for. Anything else, an emoji too, would be written as an empty box. */
export const UNWRITTEN = /[^\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}\p{Script=Arabic}\p{M}\p{P}\p{Sc}\p{Zs}0-9٠-٩+=<>|~^°×÷±©®™¹²³¼½¾№←-↓\u2212√∞≈≠≤≥★✓\u0640\u200C]|[\uFE00-\uFE0F\u20E3]/gu;
async function written(text: string, font: string, most: number) {
  const words = text.replace(UNWRITTEN, ' ').replace(/\s+/g, ' ').trim();
  if (!words) return null;
  const pango = { text: `<span foreground="#17141f">${escapeHtml(words)}</span>`, font, width: 980, rgba: true, wrap: 'word-char' as const };
  // At its own size, or as large as fits when that is too tall: a height alone would blow a short title up to fill it
  let drawn = await sharp({ text: { ...pango, dpi: 72 } }).png().toBuffer({ resolveWithObject: true });
  if (drawn.info.height > most) drawn = await sharp({ text: { ...pango, height: most } }).png().toBuffer({ resolveWithObject: true });
  const rtl = /^[^\p{L}]*\p{Script=Arabic}/u.test(words);
  return { input: drawn.data, height: drawn.info.height, left: rtl ? COVER_SIZE.width - 100 - drawn.info.width : 100 };
}

export async function fallback(title: string, line?: string | null) {
  // The renderer may itself be unavailable. Local text layout still shapes RTL without any network.
  const label = await written(title, 'Inter, Noto Sans Arabic, Sans Bold 76', 290);
  const text = line ? await written(line, 'Inter, Noto Sans Arabic, Sans 36', 150) : null;
  const tall = (label?.height ?? 0) + (text ? text.height + 36 : 0);
  const top = Math.round((COVER_SIZE.height - tall) / 2);
  return sharp({ create: { ...COVER_SIZE, channels: 3, background: '#f6f5fa' } })
    .composite([...(label ? [{ ...label, top }] : []), ...(text ? [{ ...text, top: top + tall - text.height }] : [])])
    .jpeg({ quality: 85 })
    .toBuffer();
}

export async function publicPicture(id: string, version: number, size: 'card' | 'link', wait = 0, pick = selected) {
  const until = Date.now() + wait;
  do {
    const row = await prisma.artifactVersion.findUnique({ where: { artifactId_number: { artifactId: id, number: version } } });
    if (!row) return null;
    const key = pick(row, size);
    if (key) {
      const data = await bytesOf(artifactFiles, key).catch(() => null);
      if (data) {
        await openByLink(id, undefined, version);
        return data;
      }
    }
    if (!serviceAddress() || Date.now() >= until) return null;
    await new Promise((resolve) => setTimeout(resolve, Math.min(300, until - Date.now())));
  } while (Date.now() < until);
  return null;
}

export async function artifactCover(id: string, view: PublicView) {
  const data = await publicPicture(id, view.version, 'link', 8000);
  if (data) return image(data);
  const current = await openByLink(id, undefined, view.version);
  return image(await fallback(current.title, current.line));
}

export async function templatePicture(id: string, version: number, card: boolean) {
  const check = async () => {
    const { item } = await discoverDetail({ kind: 'brick_template', subjectId: id }, null);
    if (item.version !== version) throw new Error('Unavailable');
  };
  await check();
  const shared = await prisma.brickTemplateVersion.findUniqueOrThrow({ where: { templateId_number: { templateId: id, number: version } } });
  const sprite = bricks[shared.characterTextureId as keyof typeof bricks] ?? bricks['brick-amber'];
  const words = shared.firstThing || shared.description || shared.name;
  const service = serviceAddress();
  if (!service) return null;
  const html = `<!doctype html><meta charset="utf-8"><style>${houseFonts()}
  body{margin:0;display:grid;justify-items:center;align-content:center;gap:6vh;background:linear-gradient(#443579,#211643);height:100vh}
  p{border-radius:20px;background:white;margin:0;padding:2vh 5vw;max-width:80vw;font:700 7vh/1.4 Inter,"Noto Sans Arabic",sans-serif;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
  img{width:40vh;image-rendering:pixelated}</style><p dir="auto">${escapeHtml(words)}</p><img src="data:image/png;base64,${sprite}">`;
  const size = card ? 'card' : 'link';
  const data = await drawn(service, html, size);
  await check();
  return data;
}

export async function coverImage(subjects: CoverSubject[], title: string) {
  const tiles = await Promise.all(
    subjects
      .slice(0, 4)
      .map((item) =>
        (item.kind === 'brick_template'
          ? templatePicture(item.subjectId, item.version, true)
          : publicPicture(item.subjectId, item.version, 'card', 5000, shelfPicture)
        ).catch(() => null),
      ),
  );
  // Use the remaining authorized tiles when a member is unavailable. No browser needed to arrange them.
  const shown = tiles.flatMap((bytes) => (bytes ? [bytes] : []));
  if (!shown.length) return image(await fallback(title));
  const service = serviceAddress();
  if (service) {
    const tilesHtml = shown.map((bytes) => '<img src="data:image/webp;base64,' + Buffer.from(bytes).toString('base64') + '">').join('');
    const html = `<!doctype html><meta charset="utf-8"><style>${houseFonts()}
      body{margin:0;height:100vh;display:grid;gap:3px;background:#eeeaf4;grid-template-columns:repeat(${
        shown.length > 1 ? 2 : 1
      },1fr);grid-template-rows:repeat(${shown.length > 2 ? 2 : 1},1fr)}
      img{width:100%;height:100%;object-fit:cover;min-height:0;min-width:0}img:nth-child(3):last-child{grid-column:1/-1}
      </style>${tilesHtml}`;
    try {
      return image(await drawn(service, html, 'link'));
    } catch {
      /* compose the authorized tiles locally if the renderer is unavailable */
    }
  }
  const overlays = await Promise.all(
    shown.map(async (bytes, i) => {
      const wide = shown.length === 1 || (shown.length === 3 && i === 2);
      const input = await sharp(bytes)
        .resize(wide ? 1200 : 598, shown.length > 2 ? 313 : 630)
        .png()
        .toBuffer();
      return { input, left: i % 2 === 1 ? 602 : 0, top: i >= 2 ? 317 : 0 };
    }),
  );
  const output = await sharp({ create: { ...COVER_SIZE, channels: 3, background: '#eeeaf4' } })
    .composite(overlays)
    .png()
    .toBuffer();
  return image(await encoded(output, 'link'));
}
