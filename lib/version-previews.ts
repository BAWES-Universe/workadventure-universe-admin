import { randomUUID } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { type ArtifactKind, mediaOf } from '@/lib/artifacts';
import { artifactFiles, type ArtifactFiles } from '@/lib/artifact-storage';
import {
  analyse,
  bytesOf,
  encoded,
  fallbackFor,
  firstWords,
  keys,
  pictureDocument,
  previewKey,
  selected,
  serviceAddress,
  serviceTrouble,
  soon,
  takePicture,
  typeset,
  type Keys,
} from './artifact-picture';
import { takeClip } from './artifact-clip';
import { METHOD, scheduleClips, backfillPreviews, claimPreview, enqueuePreview, finishPreview, postponePreview, type PreviewJob } from './preview-queue';

type Version = { id: string; fileKey: string; pictures: unknown; choice?: string; blank?: boolean; line?: string | null };
export type Renditions = Record<string, Uint8Array>;

// Never hand a bucket address to the viewer of a private version. The authenticated endpoint
// returns the bytes itself, inside its private no-store response. No second bearer link exists.
export async function pictureFields(row: Version, files: ArtifactFiles, restricted: boolean, owner = false) {
  const map = keys(row.pictures);
  const url = async (key?: string) => {
    if (!key) return null;
    try {
      if (!restricted) return files.urlFor(key);
      const mime = key.endsWith('.jpg') ? 'image/jpeg' : key.endsWith('.mp4') ? 'video/mp4' : 'image/webp';
      return `data:${mime};base64,${Buffer.from(await bytesOf(files, key)).toString('base64')}`;
    } catch {
      return null;
    }
  };
  const [card, link, clip] = await Promise.all([
    url(selected(row, 'card')),
    owner ? url(selected(row, 'link')) : null,
    restricted ? null : url(map.clip),
  ]);
  const moments = owner ? await Promise.all([1, 2, 3].map((i) => url(map['moment' + i + 'card']))) : [];
  return {
    line: row.line ?? null,
    pictures: {
      card,
      clip,
      ...(owner
        ? { link, choice: row.choice ?? 'auto', automatic: await url(map.card), moments: moments.every(Boolean) ? moments : [] }
        : {}),
    },
  };
}

export async function requestStill(row: Version, owner: string) {
  if (selected(row, 'card') || !serviceAddress()) return;
  try {
    await enqueuePreview(prisma, { target: row.id, owner, kind: 'still' });
    nudgePreviews();
  } catch {
    /* opening a page must never depend on a picture */
  }
}

export async function stagePictures(files: ArtifactFiles, row: Version, made: Renditions) {
  const revision = randomUUID();
  const added: Keys = {};
  for (const slot of Object.keys(made)) added[slot] = previewKey(row.fileKey, slot, revision);
  const notBefore = new Date(Date.now() + 3600_000);
  await prisma.libraryPendingFile.createMany({ data: Object.values(added).map((key) => ({ key, notBefore })) });
  // Each attempt writes fresh names. A late PUT can never replace or remove another worker's result.
  await Promise.all(
    Object.entries(added).map(async ([slot, key]) => {
      const type = key.endsWith('.jpg') ? 'image/jpeg' : key.endsWith('.mp4') ? 'video/mp4' : 'image/webp';
      await soon(files.put(key, made[slot], type)).catch(async (error) => {
        if (!(await soon(files.etag(key)).catch(() => null))) throw error;
      });
    }),
  );
  return added;
}
export async function settlePictures(tx: Prisma.TransactionClient, added: Keys) {
  await tx.libraryPendingFile.deleteMany({ where: { key: { in: Object.values(added) } } });
}

async function load(target: string) {
  const v = await prisma.artifactVersion.findUnique({ where: { id: target }, include: { artifact: true } });
  if (v) {
    const a = v.artifact;
    if (a.expiresAt && a.expiresAt <= new Date()) return null;
    return { row: v, title: v.title ?? a.title, kind: a.kind as ArtifactKind, artifact: a };
  }
  const team = await prisma.libraryItemVersion.findUnique({ where: { id: target }, include: { item: true } });
  if (!team || team.item.withdrawnAt || team.item.platformRemovedAt) return null;
  return { row: team, title: team.title, kind: team.item.kind as ArtifactKind, artifact: null };
}
type Subject = NonNullable<Awaited<ReturnType<typeof load>>>;

function guard({ row, artifact }: Subject, clip = false) {
  return {
    id: row.id,
    fileKey: row.fileKey,
    ...(artifact
      ? {
          artifact: {
            openScope: artifact.openScope,
            ...(clip
              ? {
                  latestVersion: artifact.latestVersion,
                  followsLatest: artifact.followsLatest,
                  chatKind: artifact.chatKind,
                  chatRef: artifact.chatRef,
                }
              : {}),
            ownerId: artifact.ownerId,
            publishedVersion: artifact.publishedVersion,
            OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
          },
        }
      : { item: { withdrawnAt: null, platformRemovedAt: null } }),
  };
}
async function stillCurrent(subject: Subject) {
  const where = guard(subject);
  return (subject.artifact ? await prisma.artifactVersion.count({ where }) : await prisma.libraryItemVersion.count({ where })) === 1;
}

async function persist(job: PreviewJob, subject: Subject, files: ArtifactFiles, made: Renditions, blank?: boolean) {
  if (!(await stillCurrent(subject))) throw new Error('Version moved');
  const added = await stagePictures(files, subject.row, made);
  await prisma.$transaction(async (tx) => {
    const live = await tx.previewJob.count({ where: { ...job, state: 'running', leaseUntil: { gt: new Date() } } });
    if (!live) throw new Error('Expired lease');
    const where = { ...guard(subject, job.kind === 'clip'), pictures: { equals: subject.row.pictures as Prisma.InputJsonValue } };
    const pictures = { ...keys(subject.row.pictures), ...added };
    const result = subject.artifact
      ? await tx.artifactVersion.updateMany({ where, data: { pictures, blank } })
      : await tx.libraryItemVersion.updateMany({ where, data: { pictures } });
    if (result.count !== 1) throw new Error('Version changed');
    await settlePictures(tx, added);
  });
}

async function source(files: ArtifactFiles, subject: Subject) {
  const { row, kind } = subject;
  const content = await soon(files.get(row.fileKey));
  const images = [];
  let bytes = 0;
  for (const file of mediaOf(row)) {
    if (!file.contentType.startsWith('image/') || bytes + file.sizeBytes > 10 * 1024 * 1024) continue;
    bytes += file.sizeBytes;
    images.push({ name: file.name, body: await bytesOf(files, file.key) });
  }
  return { content, document: pictureDocument(content, kind), images };
}

export async function renderStill(service: string, subject: Subject, retry: boolean, files: ArtifactFiles) {
  const { content, document, images } = await source(files, subject);
  const { kind, title, row } = subject;
  // The last try does not end with nothing: a page too heavy to picture gets its title, and one pictured only once is used twice
  const orOnRetry = <T>(instead: T) => (error: unknown) => {
    if (!retry) throw error;
    return instead;
  };
  const card = await takePicture(service, document, images, kind, 'card', retry).catch(orOnRetry(null));
  const stats = card && (await analyse(card));
  const action = stats ? fallbackFor(kind, stats, retry) : 'typeset';
  if (action === 'retry') return null;
  const blank = !card || action === 'typeset';
  const paper = blank ? typeset(title, row.line || firstWords(content), stats?.paper) : document;
  const face = blank ? await takePicture(service, paper, []) : card;
  const link = await takePicture(service, paper, blank ? [] : images, blank ? 'page' : kind, 'link', retry && !blank).catch(orOnRetry(face));
  return { made: { card: await encoded(face, 'card'), link: await encoded(link, 'link') }, blank };
}

async function work(job: PreviewJob, files: ArtifactFiles): Promise<boolean | 'down'> {
  const subject = await load(job.target);
  if (!subject) {
    // Taken down or run out, maybe only for now: no job is left behind, so one that comes back is found by the next scan
    await prisma.previewJob.deleteMany({ where: { ...job, state: 'running' } });
    return true;
  }
  if (job.kind === 'clip') {
    const { artifact: app, row, kind } = subject;
    if (!app || kind !== 'app' || !('play' in row)) return true;
    const visible =
      (app.openScope === 'chat' && app.chatKind === 'nearby' && app.chatRef !== null) || (app.openScope === 'link' && app.followsLatest)
        ? app.latestVersion
        : ['link', 'public'].includes(app.openScope)
        ? app.publishedVersion
        : null;
    const settled =
      visible === row.number &&
      (await prisma.artifactVersion.count({
        where: { artifactId: app.id, number: app.latestVersion, createdAt: { lte: new Date(Date.now() - 60_000) } },
      }));
    if (!settled) {
      // A later scan can reconsider the version when shared and settled again.
      await prisma.previewJob.deleteMany({ where: { ...job, state: 'running' } });
      return true;
    }
    const { document, images } = await source(files, subject);
    const recorded = await takeClip(document, images, row.play);
    if (!recorded) return true;
    const made: Renditions = { clip: recorded.clip };
    recorded.moments.forEach((moment, index) => {
      made['moment' + (index + 1) + 'card'] = moment.card;
      made['moment' + (index + 1) + 'link'] = moment.link;
    });
    await persist(job, subject, files, made);
    return true;
  }
  const service = serviceAddress();
  if (!service) return false;
  const trouble = await serviceTrouble(service);
  // Asked every few seconds while it lasts, and said once
  if (trouble && !timers.picturesDown) console.warn(`[Previews] the picture service is down (${trouble}), pages wait for it`);
  if (!trouble && timers.picturesDown) console.warn('[Previews] the picture service answers again');
  timers.picturesDown = Boolean(trouble);
  if (trouble) return 'down';
  const result = await renderStill(service, subject, job.tries > 1, files);
  if (!result) return false;
  // Pictured again and not in time: the picture it has stays, for its link too if that one is missing. Only a title is changed for a
  // title, whose words may be new
  const { row } = subject;
  const { card, link } = keys(row.pictures);
  const ours = (key?: string) => key?.includes(`/preview-${METHOD}-`);
  if (result.blank && card && ours(card) && !('blank' in row && row.blank)) {
    if (!ours(link)) await persist(job, subject, files, { link: await encoded(await bytesOf(files, card), 'link') });
    return true;
  }
  await persist(job, subject, files, result.made, result.blank);
  return true;
}

async function drain(kind: 'still' | 'clip') {
  for (let i = 0; i < 10; i++) {
    const job = await claimPreview(kind);
    if (!job) break;
    let success: boolean | 'down' = false;
    try {
      success = await work(job, artifactFiles);
    } catch (error) {
      // Which page it was stays out of the log
      console.warn(`[Previews] ${job.kind} failed, try ${job.tries}:`, error instanceof Error ? error.message : 'unknown');
    }
    if (success === 'down') {
      await postponePreview(job);
      break;
    }
    await finishPreview(job, success);
  }
}

const timers = globalThis as typeof globalThis & {
  universePreviews?: ReturnType<typeof setInterval>;
  previewWorkers?: number;
  clipWorker?: boolean;
  picturesDown?: boolean;
};
export function nudgePreviews() {
  if (!serviceAddress() || !timers.universePreviews) return;
  timers.previewWorkers ??= 0;
  while (timers.previewWorkers < 2) {
    timers.previewWorkers++;
    void drain('still')
      .catch(() => console.warn('[Previews] waiting for database'))
      .finally(() => {
        timers.previewWorkers!--;
      });
  }
}
export function startPreviews() {
  if (timers.universePreviews || (!serviceAddress() && !process.env.ARTIFACT_CLIPS_URL)) return;
  let backfillAt = 0;
  let scanAt = 0;
  function tick() {
    if (process.env.ARTIFACT_CLIPS_URL && !timers.clipWorker) {
      timers.clipWorker = true;
      const scan = Date.now() >= scanAt;
      if (scan) scanAt = Date.now() + 15_000;
      void (scan ? scheduleClips() : Promise.resolve())
        .then(() => drain('clip'))
        .catch(() => console.warn('[Previews] clip work deferred'))
        .finally(() => {
          timers.clipWorker = false;
        });
    }
    if (Date.now() >= backfillAt) {
      backfillAt = Date.now() + 60_000;
      void backfillPreviews()
        .then(nudgePreviews)
        .catch(() => console.warn('[Previews] catch-up deferred'));
    }
    nudgePreviews();
  }
  timers.universePreviews = setInterval(tick, 2000);
  timers.universePreviews.unref?.();
  tick();
}
