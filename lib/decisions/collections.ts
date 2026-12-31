import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { recheckDelayMs } from '@/lib/discover';

type Tx = Prisma.TransactionClient;
type CollectionState = 'public' | 'needs_changes' | 'cant_verify';
type Selection = {
  id: string;
  revision: number;
  title: string;
  intro: string;
  entries: Array<{ kind: string; subjectId: string; title: string; version: number }>;
};
type Gallery = {
  collectionCheckSubject(tx: Tx, id: string, revision: number): Promise<Selection | null>;
  acceptCollectionCheck(tx: Tx, id: string, revision: number, state: CollectionState): Promise<boolean>;
};

// O2 and this consumer target develop independently. Resolve O2 from the local Discover modules
// only when both its schema and its Prisma client are present. No second implementation of its
// eligibility check, and no version gets a verdict if the module is absent during a rolling deploy.
async function available(tx: Tx) {
  if (!('discoverCollection' in tx)) return false;
  const [row] = await tx.$queryRaw<{ present: boolean }[]>`SELECT to_regclass('discover_collections') IS NOT NULL
    AND to_regclass('discover_collection_entries') IS NOT NULL AS present`;
  return row.present;
}
function gallery(name: 'collections'): Promise<Gallery> {
  return import(`../discover-${name}`);
}

export async function collectionSubject(tx: Tx, id: string) {
  if (!(await available(tx))) return null;
  const [row] = await tx.$queryRaw<{ state: string; revision: number }[]>`
    SELECT state, revision FROM discover_collections WHERE id = ${id} AND state IN ('checking', 'public', 'needs_changes')`;
  if (!row) return null;
  const { collectionCheckSubject } = await gallery('collections');
  const data = await collectionCheckSubject(tx, id, row.revision);
  return data && { ...data, state: row.state };
}

// Lock before the final eligibility read, in the same transaction as the job and slot fence.
// A different revision (including an edit followed by an undo) can never reuse this verdict.
export async function acceptCollection(tx: Tx, id: string, revision: number, state: CollectionState, replace: boolean) {
  if (!(await available(tx))) return false;
  const current = await tx.$queryRaw<{ state: string }[]>`
    SELECT state FROM discover_collections WHERE id = ${id} AND revision = ${revision} FOR UPDATE`;
  if (!current.length || !(replace ? ['public', 'needs_changes'] : ['checking']).includes(current[0].state)) return false;
  const { acceptCollectionCheck } = await gallery('collections');
  return acceptCollectionCheck(tx, id, revision, state);
}

export async function pendingCollections(limit: number, after?: string, state: 'checking' | 'public' = 'checking') {
  if (!(await available(prisma))) return [];
  const rows = await prisma.$queryRaw<{ id: string }[]>(Prisma.sql`
    SELECT id FROM discover_collections WHERE state = ${state}
      ${after ? Prisma.sql`AND id > ${after}` : Prisma.empty}
    ORDER BY id ASC LIMIT ${limit}`);
  return rows.map(row => row.id);
}

/** Where the last page of rechecks ended: the time as the database wrote it, so that no part of it is lost on the way back. */
export type RecheckCursor = { at: string; id: string };

/**
 * One page of the collections that could not be verified, oldest first, after `after`. Rows that are not due yet (or may not be asked
 * again) stay where they are, so the next call goes on past them; nothing is returned after the last page, and the next call starts over.
 */
export async function recheckCollections(limit: number, allowed?: (id: string) => Promise<boolean>, after?: RecheckCursor): Promise<RecheckCursor | undefined> {
  if (!(await available(prisma))) return undefined;
  const rows = await prisma.$queryRaw<{ id: string; revision: number; updatedAt: Date; at: string }[]>(Prisma.sql`
    SELECT id, revision, updated_at AS "updatedAt", updated_at::text AS at FROM discover_collections
    WHERE state = 'cant_verify' ${after ? Prisma.sql`AND (updated_at, id) > (${after.at}::timestamp, ${after.id})` : Prisma.empty}
    ORDER BY updated_at, id LIMIT ${limit}`);
  for (const row of rows) {
    if (row.updatedAt.getTime() + recheckDelayMs(row.revision + 1) > Date.now()) continue;
    if (allowed && !(await allowed(row.id))) continue;
    await prisma.$executeRaw`
      UPDATE discover_collections SET state = 'checking', revision = revision + 1, updated_at = timezone('UTC', CURRENT_TIMESTAMP)
      WHERE id = ${row.id} AND revision = ${row.revision} AND state = 'cant_verify'`;
  }
  const last = rows.length === limit ? rows[rows.length - 1] : undefined;
  return last && { at: last.at, id: last.id };
}
