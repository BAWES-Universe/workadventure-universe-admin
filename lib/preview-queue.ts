import { randomUUID } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';

// Also used by schedule_version_preview for new saves. Backfill sees a new method as new work.
export const METHOD = 3;
type Kind = 'still' | 'clip' | 'office';
export type PreviewJob = { target: string; kind: string; method: number; owner: string; lease: string; tries: number };

export async function enqueuePreview(
  tx: Prisma.TransactionClient,
  job: {
    target: string;
    kind: Kind;
    owner: string;
    priority?: number;
    notBefore?: Date;
  },
): Promise<void> {
  await tx.previewJob.createMany({ data: [{ ...job, method: METHOD }], skipDuplicates: true });
}

/** Asks for the pictures of a version again, whatever became of the last try. A try still running can no longer land. */
export async function retakePreviews(tx: Prisma.TransactionClient, target: string, kinds: Kind[]): Promise<void> {
  await tx.previewJob.updateMany({
    where: { target, kind: { in: kinds }, method: METHOD },
    data: { state: 'waiting', tries: 0, lease: null, leaseUntil: null, notBefore: new Date() },
  });
}

// Serialize the short capacity decision, never the render. READ COMMITTED sees the prior claimant's
// lease after acquiring the advisory lock. A second process may then take the second still immediately.
export function claimPreview(kind: Kind, target?: string): Promise<PreviewJob | null> {
  return prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('universe-preview-capacity'))`;
      const [job] = await tx.$queryRaw<PreviewJob[]>`
      WITH next AS (
        SELECT target FROM preview_jobs j
        WHERE j.kind=${kind} AND j.method=${METHOD} AND j.tries<2 AND j.not_before<=now()
          AND ((${target ?? null}::text IS NULL AND j.target NOT LIKE 'file-preview:%') OR j.target=${target ?? null})
          AND (j.state='waiting' OR (j.state='running' AND j.lease_until<=now()))
          AND (SELECT count(*) FROM preview_jobs WHERE kind=j.kind AND state='running' AND lease_until>now()) < ${kind === 'still' ? 2 : 1}
          AND NOT EXISTS (SELECT 1 FROM preview_jobs WHERE owner=j.owner AND state='running' AND lease_until>now())
        ORDER BY priority DESC,created_at DESC,target LIMIT 1 FOR UPDATE SKIP LOCKED
      )
      UPDATE preview_jobs j SET lease=${randomUUID()}, lease_until=now()+interval '90 seconds',state='running',tries=tries+1
      FROM next WHERE j.target=next.target AND j.kind=${kind} AND j.method=${METHOD}
      RETURNING j.target,j.kind,j.method,j.owner,j.lease,j.tries`;
      return job ?? null;
    },
    { isolationLevel: 'ReadCommitted' },
  );
}

export async function finishPreview(job: PreviewJob, success: boolean): Promise<void> {
  await prisma.previewJob.updateMany({
    where: { ...job, state: 'running' },
    data: {
      state: success ? 'done' : job.tries >= 2 ? 'rest' : 'waiting',
      lease: null,
      leaseUntil: null,
      notBefore: new Date(Date.now() + (success ? 0 : 1500)),
    },
  });
}

/** Gives a claimed job back with its try unspent: nothing was tried. */
export async function postponePreview(job: PreviewJob): Promise<void> {
  await prisma.previewJob.updateMany({
    where: { ...job, state: 'running' },
    data: { state: 'waiting', tries: job.tries - 1, lease: null, leaseUntil: null, notBefore: new Date(Date.now() + 30_000) },
  });
}

// Newest missing rows first. The unique constraint is the durable cursor, including exhausted attempts.
export async function backfillPreviews(): Promise<void> {
  await prisma.$executeRaw`
    INSERT INTO preview_jobs(target,owner,kind,method,priority,created_at)
    SELECT v.id,v.who,'still',${METHOD},0,v.created_at FROM (
      SELECT v.id,coalesce(a.owner_id,a.id) who,v.created_at FROM artifact_versions v JOIN artifacts a ON v.artifact_id=a.id
      WHERE a.expires_at IS NULL OR a.expires_at>now()
      UNION ALL SELECT l.id,coalesce(l.added_by_id,l.item_id),l.created_at FROM library_item_versions l JOIN library_items i ON i.id=l.item_id
      WHERE i.withdrawn_at IS NULL AND i.platform_removed_at IS NULL
    ) v WHERE NOT EXISTS(SELECT 1 FROM preview_jobs j WHERE j.target=v.id AND j.method=${METHOD} AND j.kind='still')
    ORDER BY v.created_at DESC LIMIT 200 ON CONFLICT DO NOTHING`;
  await prisma.$executeRaw`UPDATE preview_jobs SET state='rest',lease=NULL,lease_until=NULL WHERE state='running' AND tries>=2 AND lease_until<=now()`;
}

// A newer draft delays capture without replacing a pinned release.
export async function scheduleClips() {
  await prisma.$executeRaw`
    INSERT INTO preview_jobs(target,owner,kind,method,created_at)
    SELECT v.id,coalesce(a.owner_id,a.id),'clip',${METHOD},v.created_at
    FROM artifacts a JOIN artifact_versions newest ON newest.artifact_id=a.id AND newest.number=a.latest_version
      JOIN artifact_versions v ON v.artifact_id=a.id AND v.number=CASE WHEN a.open_scope='chat'
        OR (a.open_scope='link' AND a.follows_latest) THEN a.latest_version ELSE a.published_version END
    WHERE a.kind='app' AND (a.open_scope IN ('link','public') OR (a.open_scope='chat' AND a.chat_kind='nearby' AND a.chat_ref IS NOT NULL)) AND newest.created_at<=now()-interval '60 seconds'
      AND (a.expires_at IS NULL OR a.expires_at>now())
      AND NOT EXISTS(SELECT 1 FROM preview_jobs j WHERE j.target=v.id AND j.method=${METHOD} AND j.kind='clip')
    ORDER BY v.created_at DESC LIMIT 100 ON CONFLICT DO NOTHING`;
}
