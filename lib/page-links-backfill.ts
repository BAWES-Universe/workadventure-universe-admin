import { randomUUID } from 'node:crypto';
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import type { PrismaClient } from '@prisma/client';
import { artifactBucket, FILE_CACHE } from '@/lib/artifact-storage';
import { withLinkOpener } from '@/lib/page-links';

/**
 * Pages stored before lib/page-links.ts have no script for their links. Storing one again, with the script, is all it
 * takes: what was written is unchanged.
 *
 * A page's file is removed when its owner unpublishes it, sets it to "Just you" or deletes it, and that can happen while
 * this runs. So a file is only ever written over the exact copy that was read (`IfMatch`): a plain write would put a
 * removed page back at its old public address.
 */
export interface StoredPages {
  /** The file as it is stored, and the mark of that exact copy. Null when there is no file. */
  read(key: string): Promise<{ text: string; mark: string } | null>;
  /** Writes over the copy that was read, and nothing else. False when it has changed or gone since. */
  writeOver(key: string, text: string, mark: string): Promise<boolean>;
  /** Whether the bucket really refuses a write over a changed or removed file: not every S3-compatible store honours the condition. */
  refusesStale(): Promise<boolean>;
}

const statusOf = (error: unknown): number | undefined => (error as { $metadata?: { httpStatusCode?: number } } | null)?.$metadata?.httpStatusCode;

export function bucketPages(): StoredPages {
  const { s3, bucket } = artifactBucket();

  const read: StoredPages['read'] = async (key) => {
    try {
      const found = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
      if (!found.Body || !found.ETag) throw new Error('The bucket gave no file or no mark for it.');
      return { text: await found.Body.transformToString('utf-8'), mark: found.ETag };
    } catch (error) {
      if (statusOf(error) === 404) return null;
      throw error;
    }
  };

  const writeOver: StoredPages['writeOver'] = async (key, text, mark) => {
    try {
      await s3.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: text, IfMatch: mark, ContentType: 'text/html; charset=utf-8', CacheControl: FILE_CACHE }));
      return true;
    } catch (error) {
      // Gone (404), another copy (412), or being written or removed this moment (409)
      if ([404, 409, 412].includes(statusOf(error) ?? 0)) return false;
      throw error;
    }
  };

  return {
    read,
    writeOver,
    async refusesStale() {
      const key = `page-links-check/${randomUUID()}.txt`;
      const put = (text: string) => s3.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: text, ContentType: 'text/plain' }));
      const remove = () => s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
      await put('first');
      const found = await read(key);
      // Changed since it was read, then gone: the old mark must write over neither
      await put('second');
      const overChanged = !found || (await writeOver(key, 'stale', found.mark));
      await remove();
      const overRemoved = !found || (await writeOver(key, 'stale', found.mark));
      if (overRemoved) await remove();
      return !overChanged && !overRemoved;
    },
  };
}

export interface Backfill {
  /** Pages without the script: stored again when writing, only counted when not. */
  lacking: number;
  stored: number;
  already: number;
  /** No file, or changed or removed between the read and the write. */
  gone: number;
  failed: number;
}

/**
 * `write` false only reads and counts. `log` is given version ids, never file keys: a key is the page's public address.
 */
export async function storePagesAgain(
  db: Pick<PrismaClient, 'artifactVersion'>,
  pages: Pick<StoredPages, 'read' | 'writeOver'>,
  write: boolean,
  log: (line: string) => void
): Promise<Backfill> {
  const counts: Backfill = { lacking: 0, stored: 0, already: 0, gone: 0, failed: 0 };
  let after: string | undefined;
  for (;;) {
    const rows = await db.artifactVersion.findMany({
      where: { artifact: { kind: { in: ['app', 'page'] } }, ...(after ? { id: { gt: after } } : {}) },
      select: { id: true, fileKey: true },
      orderBy: { id: 'asc' },
      take: 200,
    });
    if (rows.length === 0) return counts;
    for (const { id, fileKey } of rows) {
      try {
        const found = await pages.read(fileKey);
        if (!found) {
          counts.gone++;
          continue;
        }
        // Only ever adds: every byte the file holds stays, and reading it back takes off just what was added
        const served = withLinkOpener(found.text);
        if (served === found.text) {
          counts.already++;
          continue;
        }
        counts.lacking++;
        if (!write) continue;
        if (await pages.writeOver(fileKey, served, found.mark)) {
          counts.stored++;
          log(`stored ${id}`);
        } else {
          counts.gone++;
          log(`left alone ${id}: it changed or was removed`);
        }
      } catch (error) {
        counts.failed++;
        log(`failed ${id}: ${error instanceof Error ? error.name : 'unknown'}`);
      }
    }
    after = rows[rows.length - 1].id;
  }
}
