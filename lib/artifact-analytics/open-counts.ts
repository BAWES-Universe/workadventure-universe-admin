import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { ArtifactError } from '@/lib/artifacts';
import { isBotIdentifier } from '@/lib/bot-visitor';
import { findUserByIdentifier } from '@/lib/user-identifier';
import { visibleToMaker } from './open-sweep';
import type { OpenReport } from './open-report';

const missing = () => new ArtifactError('not_found', 404, 'No such artifact.');

/** Game supplies the authenticated person. A guest, a Brick and any other account get the same 404 as a missing id. */
export async function makerOpens(id: string, person: { signedIn: boolean; identifier?: string | null }): Promise<OpenReport> {
  if (!person.signedIn || !person.identifier || isBotIdentifier(person.identifier)) throw missing();
  const account = await findUserByIdentifier(person.identifier);
  if (!account || account.isGuest || isBotIdentifier(account.uuid)) throw missing();
  const [row] = await prisma.$queryRaw<{ report: OpenReport | null }[]>`
    SELECT r.report FROM artifacts a LEFT JOIN artifact_open_reports r ON r.artifact_id = a.id
    WHERE a.id = ${id} AND ${visibleToMaker(account.id)}`;
  if (!row) throw missing();
  if (!row.report) throw new ArtifactError('counts_pending', 503, 'The opening counts are being updated. Try again later.');
  return row.report;
}

/** A single optional projection for /owned only. Never attach counts to the shared artifact view. */
export async function withOpeningCounts<T extends { artifacts: { id: string }[] }>(page: T, owner: string): Promise<T> {
  if (!page.artifacts.length) return page;
  const rows = await prisma.$queryRaw<{ id: string; opened: number; capped: boolean }[]>`
    SELECT a.id, (r.report #>> '{ranges,7,opened}')::float8 AS opened,
      (r.report #>> '{ranges,7,capped}')::boolean AS capped
    FROM artifacts a JOIN artifact_open_reports r ON a.id = r.artifact_id
    WHERE r.report <> 'null'::jsonb AND a.id IN (${Prisma.join(page.artifacts.map((a) => a.id))}) AND ${visibleToMaker(owner)}`;
  const counts = new Map(rows.map(({ id, opened, capped }) => [id, { opened, capped }]));
  return { ...page, artifacts: page.artifacts.map((a) => counts.has(a.id) ? { ...a, opens7d: counts.get(a.id) } : a) };
}
