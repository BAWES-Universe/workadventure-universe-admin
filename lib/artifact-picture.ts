/**
 * The picture of a page on its chat card. It is taken here, once, by a browser of its own (a Gotenberg service that can
 * reach nothing of ours), and kept beside the version's file. A chat only ever shows the image: the page itself never
 * runs on the reader's device, so it can neither hold up their game nor tell its author who is looking.
 *
 * ARTIFACT_PICTURES_URL is the address of that service (`http://name:password@host:3000` when it asks for a sign-in).
 * Without it cards have no picture and nothing else changes. docs/artifact-pictures.md says how it is to be run.
 */
import { mediaKeyFor, type ArtifactKind, type MediaFile } from '@/lib/artifacts';
import type { ArtifactFiles } from '@/lib/artifact-storage';
import { prisma } from '@/lib/db';

/** A media name cannot begin with a dot, so no page's own file is ever written over. */
export const pictureKeyFor = (fileKey: string): string => mediaKeyFor(fileKey, '.card.webp');

/** A document has no picture: its card is its title. */
const PICTURED: readonly ArtifactKind[] = ['app', 'page', 'svg'];

/** The top of the page as a narrow phone shows it, in the shape of the card's picture, at twice the dots. */
export const PICTURE_WIDTH = 370;
export const PICTURE_HEIGHT = 221;

/**
 * The page is given a moment to draw itself, then pictured if it is still the page: one that sent itself somewhere else is
 * not, since what would be taken is not the page. The service evaluates this until it is true.
 */
const SETTLED = "performance.now() > 1500 && location.protocol === 'file:' && location.pathname.endsWith('.html')";
/** No longer than a reader would wait. */
const GIVE_UP_AFTER_MS = 15_000;
/** The pictures beside the page that are sent along; what is over this is left out of the picture. */
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
/** A page that could not be pictured is not tried again for a while. */
const TRY_AGAIN_AFTER_MS = 10 * 60_000;
const REMEMBERED = 5000;

const serviceAddress = (): string | null => process.env.ARTIFACT_PICTURES_URL?.replace(/\/+$/, '') || null;

/** A request may not carry a sign-in in its address: it goes in the header. */
function reach(service: string): { address: string; headers: Record<string, string> } {
  const url = new URL(service);
  if (!url.username) return { address: service, headers: {} };
  const signIn = `${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`;
  url.username = '';
  url.password = '';
  return { address: url.href.replace(/\/+$/, ''), headers: { Authorization: `Basic ${Buffer.from(signIn).toString('base64')}` } };
}

/** The page as the picture's browser is given it: under the same limits as where it opens for a reader. */
export function pictureDocument(content: string, kind: ArtifactKind): string {
  const policy = [
    "default-src 'none'",
    ...(kind === 'svg' ? [] : ["script-src 'unsafe-inline' https://cdnjs.cloudflare.com https://cdn.jsdelivr.net https://unpkg.com"]),
    "style-src 'unsafe-inline' https://fonts.googleapis.com",
    'font-src https://fonts.gstatic.com data:',
    'img-src file: data: blob:',
    'media-src file: data: blob:',
    "connect-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
  ].join('; ');
  const style = kind === 'svg' ? '<style>body{margin:0}svg{max-width:100%;height:auto}</style>' : '';
  // The policy comes first, so nothing the page holds can get ahead of it
  return `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy}">${style}${content}`;
}

export async function takePicture(service: string, document: string, images: { name: string; body: Uint8Array }[]): Promise<Uint8Array> {
  const form = new FormData();
  form.append('files', new Blob([document], { type: 'text/html' }), 'index.html');
  for (const image of images) form.append('files', new Blob([image.body as BlobPart]), image.name);
  const fields = {
    width: PICTURE_WIDTH,
    height: PICTURE_HEIGHT,
    deviceScaleFactor: 2,
    clip: true,
    format: 'webp',
    quality: 80,
    waitForExpression: SETTLED,
  };
  for (const [name, value] of Object.entries(fields)) form.append(name, String(value));
  const { address, headers } = reach(service);
  const response = await fetch(`${address}/forms/chromium/screenshot/html`, { method: 'POST', headers, body: form, signal: AbortSignal.timeout(GIVE_UP_AFTER_MS) });
  if (!response.ok) throw new Error(`The picture service answered ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
}

async function stored(files: ArtifactFiles, key: string): Promise<boolean> {
  try {
    const first = await files.read(key, { start: 0, end: 0 });
    if (first instanceof ReadableStream) await first.cancel();
    return true;
  } catch {
    return false;
  }
}

async function bytesOf(files: ArtifactFiles, key: string): Promise<Uint8Array> {
  const body = await files.read(key);
  return body instanceof Uint8Array ? body : new Uint8Array(await new Response(body).arrayBuffer());
}

async function make(files: ArtifactFiles, service: string, fileKey: string, kind: ArtifactKind, media: MediaFile[]): Promise<boolean> {
  const key = pictureKeyFor(fileKey);
  if (await stored(files, key)) return true;
  const images: { name: string; body: Uint8Array }[] = [];
  let bytes = 0;
  for (const file of media) {
    if (!file.contentType.startsWith('image/') || bytes + file.sizeBytes > MAX_IMAGE_BYTES) continue;
    bytes += file.sizeBytes;
    images.push({ name: file.name, body: await bytesOf(files, file.key) });
  }
  const picture = await takePicture(service, pictureDocument(await files.get(fileKey), kind), images);
  await files.put(key, picture, 'image/webp');
  // Deleted, or moved to a new address ("Just you", unpublished), while it was being made: the picture goes too
  if ((await prisma.artifactVersion.count({ where: { fileKey } })) === 0) {
    await files.remove([key]);
    return false;
  }
  return true;
}

/** What is being made or has been answered, so that a card seen by many at once is pictured once. */
const known = new Map<string, { at: number; made: Promise<boolean> }>();
const failed = new WeakSet<Promise<boolean>>();

/** Whether this version has a picture, taking it first if it has none yet. */
export function ensurePicture(files: ArtifactFiles, fileKey: string, kind: ArtifactKind, media: MediaFile[]): Promise<boolean> {
  const service = serviceAddress();
  if (!service || !PICTURED.includes(kind)) return Promise.resolve(false);
  const before = known.get(fileKey);
  if (before && !(failed.has(before.made) && Date.now() - before.at > TRY_AGAIN_AFTER_MS)) return before.made;
  const made: Promise<boolean> = make(files, service, fileKey, kind, media)
    .catch((error: unknown) => {
      // Never the file's key: it is the address the page is served from
      console.error('Could not picture a page for its card:', error instanceof Error ? error.message : 'unknown');
      return false;
    })
    .then((has) => {
      if (!has) failed.add(made);
      return has;
    });
  if (known.size >= REMEMBERED) known.delete(known.keys().next().value as string);
  known.set(fileKey, { at: Date.now(), made });
  return made;
}

/** Only for tests. */
export function forgetPictures(): void {
  known.clear();
}
