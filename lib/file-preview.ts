import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import sharp from 'sharp';
import { prisma } from '@/lib/db';
import { getServerLimits } from '@/lib/bot-limits';
import { claimPreview, enqueuePreview, finishPreview } from '@/lib/preview-queue';
import { previewRequest } from '@/lib/preview-service';
import { pictureDocument, takePicture } from '@/lib/artifact-picture';

const MAX_FILE = 20 * 1024 * 1024;
const MAX_FORM = MAX_FILE + 64 * 1024;
const PREFIX = 'file-preview:';

export function previewFormat(name: string, bytes: Buffer, drive: boolean): string | null {
  if (!bytes.length || bytes.length > MAX_FILE) return null;
  const ext = /\.([a-z0-9]+)$/i.exec(name)?.[1].toLowerCase();
  switch (ext) {
    case 'doc': case 'ppt':
      return bytes.toString('hex', 0, 8) === 'd0cf11e0a1b11ae1' ? ext : null;
    case 'pptx': case 'odp': case 'odt':
      return bytes.toString('hex', 0, 4) === '504b0304' ? ext : null;
    case 'rtf':
      return bytes.toString('ascii', 0, 5) === '{\\rtf' ? ext : null;
    case 'htm': case 'html':
      return drive && !bytes.includes(0) && /<(!doctype\s+html|[a-z][a-z0-9-]*\b)/i.test(bytes.toString('utf8', 0, 4096)) ? 'html' : null;
    default:
      return null;
  }
}

/** Read to a bound even if no length was supplied. Only a signed-in owner reaches this point. */
export async function previewForm(request: Request) {
  const type = request.headers.get('content-type');
  if (!type?.startsWith('multipart/form-data;') || Number(request.headers.get('content-length')) > MAX_FORM || !request.body) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = request.body.getReader();
  for (let part = await reader.read(); !part.done; part = await reader.read()) {
    size += part.value.byteLength;
    if (size > MAX_FORM) {
      await reader.cancel();
      return null;
    }
    chunks.push(part.value);
  }
  const form = await new Response(Buffer.concat(chunks), { headers: { 'Content-Type': type } }).formData();
  if (form.get('encrypted') !== 'false' || form.getAll('encrypted').length !== 1 || form.getAll('file').length !== 1) return null;
  const file = form.get('file');
  if (!file || typeof file === 'string' || !file.size || file.size > MAX_FILE) return null;
  const id = form.get('driveId');
  const sending = form.get('sending') === 'true';
  if (sending ? id !== null : (typeof id !== 'string' || !id || id.length > 128 || form.has('sending'))) return null;
  const data = Buffer.from(await file.arrayBuffer());
  const format = previewFormat(file.name, data, !sending);
  if (!format) return null;
  return { data, format, driveId: typeof id === 'string' ? id : null, digest: createHash('sha256').update(data).digest('hex') };
}

type FileInput = NonNullable<Awaited<ReturnType<typeof previewForm>>>;

/**
 * Could these bytes be a file this person has from an encrypted chat? Yes when the fingerprints match, and also while any such file
 * of theirs has no fingerprint yet: nobody can tell then. Files that wait in Deleted files count too.
 */
async function mayBeFromEncryptedChat(owner: string, digest: string): Promise<boolean> {
  const [{ found }] = await prisma.$queryRaw<{ found: boolean }[]>`
    SELECT EXISTS (
      SELECT 1 FROM "bot_files" WHERE "owner_id" = ${owner} AND "from_encrypted_chat" AND COALESCE("sha256", ${digest}) = ${digest}
    ) OR EXISTS (
      SELECT 1 FROM "drive_trash" WHERE "owner_id" = ${owner} AND "row"->'fromEncryptedChat' = 'true'::jsonb
        AND COALESCE("row"->>'sha256', ${digest}) = ${digest}
    ) AS found`;
  return found;
}

// Recheck after waiting in line and before returning the picture. Never use a URL supplied by a client.
async function allowed(owner: string, input: FileInput): Promise<boolean> {
  const { driveId, digest, format, data } = input;
  if (await mayBeFromEncryptedChat(owner, digest)) return false;
  if (!driveId) return format !== 'html';
  const { files } = await getServerLimits();
  const now = new Date();
  const row = await prisma.botFile.findFirst({
    where: {
      id: driveId, ownerId: owner, fromEncryptedChat: false, source: { in: ['person', 'bot'] },
      bot: { ownerId: owner, roomId: null, deletedAt: null },
      OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
      ...(files.findable > 0 ? { createdAt: { gte: new Date(now.getTime() - files.findable * 86400000) } } : {}),
    },
    select: { name: true, sizeBytes: true, sha256: true, fromEncryptedChat: true },
  });
  return !!row && row.fromEncryptedChat === false && (!row.sha256 || row.sha256 === digest)
    && (row.sizeBytes === null || row.sizeBytes === data.length) && previewFormat(row.name, data, true) === format;
}

async function render(service: string, { format, data }: FileInput) {
  const raw = format === 'html'
    ? await takePicture(service, pictureDocument(data.toString('utf8'), 'page'), [])
    : await previewRequest(service, '/first/' + format, 'application/octet-stream', new Uint8Array(data), 40_000, 5 * 1024 * 1024);
  const picture = sharp(raw, { limitInputPixels: 1080 * 1080 });
  const metadata = await picture.metadata();
  if (metadata.format !== (format === 'html' ? 'webp' : 'png')) return null;
  for (const quality of [80, 65, 48, 32]) {
    const thumb = await picture.clone().resize(740, 444, { fit: 'contain', background: '#eeedf2' }).webp({ quality }).toBuffer();
    if (thumb.length <= 100000) return thumb;
  }
  return null;
}

/**
 * The queue owns the reservation across Orbit processes. File bytes never enter it. Only the waiting
 * request has them, so a disconnected request leaves no file or preview to store or charge for.
 */
export async function previewFile(owner: string, input: FileInput, signal: AbortSignal): Promise<Buffer | null> {
  const kind = input.format === 'html' ? 'still' : 'office';
  const service = kind === 'still' ? process.env.ARTIFACT_PICTURES_URL : process.env.FILE_CONVERTER_URL;
  if (!service || signal.aborted || !(await allowed(owner, input))) return null;
  const target = PREFIX + randomUUID();
  await enqueuePreview(prisma, { target, owner, kind, priority: input.driveId ? 1 : 2 });
  try {
    const deadline = Date.now() + (input.driveId ? 10000 : 1200);
    while (!signal.aborted && Date.now() < deadline) {
      const job = await claimPreview(kind, target);
      if (!job) {
        await wait(200, undefined, { signal });
        continue;
      }
      if (signal.aborted || !(await allowed(owner, input))) return null;
      try {
        const thumb = await render(service, input);
        await finishPreview(job, true);
        return thumb && !signal.aborted && await allowed(owner, input) ? thumb : null;
      } catch {
        await finishPreview(job, false);
        if (!input.driveId || job.tries >= 2) return null;
      }
    }
    return null;
  } finally {
    await prisma.previewJob.deleteMany({ where: { target, owner, kind } });
  }
}

const SLOT = Symbol.for('universe.file-preview.sweep');
const timers = globalThis as unknown as Record<symbol, ReturnType<typeof setInterval> | undefined>;

export function startFilePreviewSweep(): void {
  if (timers[SLOT]) return;
  const timer = setInterval(() => {
    void prisma.previewJob.deleteMany({
      where: { target: { startsWith: PREFIX }, createdAt: { lt: new Date(Date.now() - 180000) } },
    }).catch(() => console.warn('[Drive] Preview cleanup deferred'));
  }, 60000);
  timer.unref?.();
  timers[SLOT] = timer;
}
