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
import type { ArtifactKind, MediaFile } from '@/lib/artifacts';
import type { ArtifactFiles } from '@/lib/artifact-storage';
import { prisma } from '@/lib/db';

/** What `pictureKeyFor` makes, and nothing else in an artifact's folder does. */
export const PICTURE_KEY = /^artifacts\/[^/]+\/card-[0-9a-f]{32}\.webp$/;

/**
 * In the artifact's own folder, named by a digest of the version's file. So there is one per file (a version saved before
 * media has no folder of its own), its address does not give away the page's, and no page or media file can meet it.
 */
export function pictureKeyFor(fileKey: string): string {
  const [root, artifact] = fileKey.split('/');
  return `${root}/${artifact}/card-${createHash('sha256').update(fileKey).digest('hex').slice(0, 32)}.webp`;
}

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
/** Far more than a picture of this size ever is. */
const MAX_PICTURE_BYTES = 2 * 1024 * 1024;
/** No call to the bucket or the database is waited for longer. */
const STORE_GIVES_UP_AFTER_MS = 10_000;
/** How long a picture whose keeping was never settled stays before the pass that removes old files takes it. */
const UNSETTLED_FOR_MS = 60 * 60_000;
/**
 * As many at once as the picture service draws (--chromium-max-concurrency), and one of any one owner's, so a person whose
 * pages never settle holds up only their own. A card that finds the line full asks again another time.
 */
const AT_ONCE = 2;
const WAITING_AT_MOST = 40;
const WAITING_PER_OWNER = 5;
/** A card is answered by now even when its picture is still in line or being made: it is there the next time. */
const ANSWER_WITHIN_MS = 20_000;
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
function soon<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('The bucket or the database took too long')), STORE_GIVES_UP_AFTER_MS);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

class Busy extends Error {}

let drawing = 0;
const drawingFor = new Set<string>();
const line: { owner: string; go: () => void }[] = [];

function moveUp(): void {
  for (let at = 0; drawing < AT_ONCE && at < line.length; ) {
    if (drawingFor.has(line[at].owner)) {
      at++;
      continue;
    }
    const [first] = line.splice(at, 1);
    drawing++;
    drawingFor.add(first.owner);
    first.go();
  }
}

async function inTurn<T>(owner: string, work: () => Promise<T>): Promise<T> {
  if (line.length >= WAITING_AT_MOST || line.filter((waiting) => waiting.owner === owner).length >= WAITING_PER_OWNER) throw new Busy();
  await new Promise<void>((go) => {
    line.push({ owner, go });
    moveUp();
  });
  try {
    return await work();
  } finally {
    drawing--;
    drawingFor.delete(owner);
    moveUp();
  }
}

async function stored(files: ArtifactFiles, key: string): Promise<boolean> {
  try {
    const first = await soon(files.read(key, { start: 0, end: 0 }));
    if (first instanceof ReadableStream) await first.cancel();
    return true;
  } catch {
    return false;
  }
}

async function bytesOf(files: ArtifactFiles, key: string): Promise<Uint8Array> {
  return soon(files.read(key).then(async (body) => (body instanceof Uint8Array ? body : new Uint8Array(await new Response(body).arrayBuffer()))));
}

/** What is being made or has been answered, so that a card seen by many at once is pictured once. */
const known = new Map<string, { at: number; made: Promise<boolean> }>();
const failed = new WeakSet<Promise<boolean>>();

/**
 * Its row goes: it is a version's picture, to be kept. When that cannot be said now, what was answered is forgotten, so
 * the next ask finds the picture and says it.
 */
function settle(key: string, fileKey: string): Promise<void> {
  return soon(prisma.libraryPendingFile.deleteMany({ where: { key } })).then(
    () => undefined,
    () => void known.delete(fileKey),
  );
}

async function take(files: ArtifactFiles, service: string, fileKey: string, kind: ArtifactKind, media: MediaFile[]): Promise<boolean> {
  const key = pictureKeyFor(fileKey);
  const images: { name: string; body: Uint8Array }[] = [];
  let bytes = 0;
  for (const file of media) {
    if (!file.contentType.startsWith('image/') || bytes + file.sizeBytes > MAX_IMAGE_BYTES) continue;
    bytes += file.sizeBytes;
    images.push({ name: file.name, body: await bytesOf(files, file.key) });
  }
  const picture = await takePicture(service, pictureDocument(await soon(files.get(fileKey)), kind), images);
  // Listed before it is stored: if anything below fails, or Orbit stops half way, the pass that removes old files takes it
  await soon(prisma.libraryPendingFile.deleteMany({ where: { key } }));
  await soon(prisma.libraryPendingFile.createMany({ data: [{ key, notBefore: new Date(Date.now() + UNSETTLED_FOR_MS) }], skipDuplicates: true }));
  /** Whether no version of the page is at this address any more: deleted, or moved ("Just you", unpublished). */
  const gone = async () => (await soon(prisma.artifactVersion.count({ where: { fileKey } }))) === 0;
  // Rendering can take seconds. Avoid publishing if the version went away or cannot be verified.
  if (await gone()) return false;
  const written = files.put(key, picture, 'image/webp');
  try {
    await soon(written).catch(async (error) => {
      // All servers picture the same version at the same key. Another writer may already have finished.
      if (!(await stored(files, key))) throw error;
    });
    // Its page went while it was being made: the picture goes too
    if (await gone()) {
      await soon(files.remove([key]));
      return false;
    }
  } catch (error) {
    // A write that was given up on may still land later. A page that is still there keeps it.
    written
      .then(async () => {
        if (await gone()) return files.remove([key]);
        await settle(key, fileKey);
        known.delete(fileKey);
      })
      .catch(() => undefined);
    // Leave the pending row for cleanup if unsure. A failed write never owns the shared key.
    if (await gone().catch(() => false)) await soon(files.remove([key])).catch(() => undefined);
    throw error;
  }
  await settle(key, fileKey);
  return true;
}

async function make(files: ArtifactFiles, service: string, fileKey: string, kind: ArtifactKind, media: MediaFile[], owner: string): Promise<boolean> {
  const key = pictureKeyFor(fileKey);
  if (await stored(files, key)) {
    // It is this version's picture: nothing is to take it away, even if Orbit stopped before saying so
    await settle(key, fileKey);
    return true;
  }
  return inTurn(owner, () => take(files, service, fileKey, kind, media));
}


/** Whether this version has a picture, taking it first if it has none yet. */
export function ensurePicture(files: ArtifactFiles, fileKey: string, kind: ArtifactKind, media: MediaFile[], owner: string): Promise<boolean> {
  const service = serviceAddress();
  if (!service || !PICTURED.includes(kind)) return Promise.resolve(false);
  const before = known.get(fileKey);
  if (before && !(failed.has(before.made) && Date.now() - before.at > TRY_AGAIN_AFTER_MS)) return answered(before.made);
  const made: Promise<boolean> = make(files, service, fileKey, kind, media, owner)
    .catch((error: unknown) => {
      // The line was full: nothing is wrong with the page, so the next ask tries it
      if (error instanceof Busy) {
        known.delete(fileKey);
        return false;
      }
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
  return answered(made);
}

/** What was made, or "no picture" for now when that takes too long. The making goes on. */
function answered(made: Promise<boolean>): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<boolean>((done) => {
    timer = setTimeout(() => done(false), ANSWER_WITHIN_MS);
  });
  return Promise.race([made, late]).finally(() => clearTimeout(timer));
}

/** Only for tests. */
export function forgetPictures(): void {
  known.clear();
}
