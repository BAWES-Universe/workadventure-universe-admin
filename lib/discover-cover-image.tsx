import sharp from 'sharp';
import { prisma } from './db';
import { artifactFiles } from './artifact-storage';
import { bytesOf, encoded, escapeHtml, houseFonts, selected, serviceAddress, takePicture, typeset } from './artifact-picture';
import { openByLink, type PublicView } from './artifact-service';
import { discoverDetail } from './discover-browse';
import bricks from './preview-bricks.json';

export const COVER_SIZE = { width: 1200, height: 630 };
export type CoverSubject = { subjectId: string; kind: string; version: number; title: string };
const headers = { 'Cache-Control': 'private, no-store, max-age=0', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' };
export function image(bytes: Uint8Array, card = false) {
  return new Response(new Uint8Array(bytes), { headers: { ...headers, 'Content-Type': card ? 'image/webp' : 'image/jpeg' } });
}
async function fallback(title: string, line?: string | null) {
  // The renderer may itself be unavailable. Local text layout still shapes RTL without any network.
  const label = await sharp({ text: { text: escapeHtml(title), font: 'Sans Bold 60', width: 980, height: 280, rgba: true } })
    .png()
    .toBuffer();
  const text = line
    ? await sharp({ text: { text: escapeHtml(line), font: 'Sans 32', width: 980, height: 145, rgba: true } })
        .png()
        .toBuffer()
    : null;
  return sharp({ create: { ...COVER_SIZE, channels: 3, background: '#f6f5fa' } })
    .composite([{ input: label, top: 120, left: 100 }, ...(text ? [{ input: text, top: 420, left: 100 }] : [])])
    .jpeg({ quality: 85 })
    .toBuffer();
}

export async function publicPicture(id: string, version: number, size: 'card' | 'link', wait = 0) {
  const until = Date.now() + wait;
  do {
    const row = await prisma.artifactVersion.findUnique({ where: { artifactId_number: { artifactId: id, number: version } } });
    if (!row) return null;
    const key = selected(row, size);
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
  const data = await encoded(await takePicture(service, html, [], 'page', size), size);
  await check();
  return data;
}

export async function coverImage(subjects: CoverSubject[], title: string) {
  const service = serviceAddress();
  if (!service) return image(await fallback(title));
  const tiles = await Promise.all(
    subjects.slice(0, 4).map(async (item) => {
      const bytes =
        item.kind === 'brick_template'
          ? await templatePicture(item.subjectId, item.version, true)
          : await publicPicture(item.subjectId, item.version, 'card', 5000);
      return bytes ? `<img src="data:image/webp;base64,${Buffer.from(bytes).toString('base64')}">` : '';
    }),
  );
  const shown = tiles.filter(Boolean);
  const html = shown.length
    ? `<style>body{margin:0;height:100vh;display:grid;gap:4px;background:#eeeaf4;grid-template-columns:repeat(${
        shown.length > 1 ? 2 : 1
      },1fr);grid-template-rows:repeat(${shown.length > 2 ? 2 : 1},1fr)}
    img{width:100%;height:100%;object-fit:cover;min-height:0;min-width:0}</style>${shown.join('')}`
    : typeset(title);
  const bytes = await takePicture(service, html, [], 'page', 'link')
    .then((b) => encoded(b, 'link'))
    .catch(() => fallback(title));
  return image(bytes);
}
