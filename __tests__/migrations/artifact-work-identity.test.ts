/** Runs only with ROLES_DB_TEST=yes and a DATABASE_URL to a migrated THROWAWAY database. Every row is rolled back. */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { prisma } from '@/lib/db';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const migration = readFileSync(join(process.cwd(), 'prisma/migrations/20261224160000_artifact_work_identity/migration.sql'), 'utf8');
const backfill = migration.slice(migration.indexOf('WITH RECURSIVE'));

run('the work identity of versions made before it was kept', () => {
  afterAll(() => prisma.$disconnect());

  it('follows restores and copies of one’s own page back to where the work first appeared', async () => {
    const rolledBack = new Error('rolled back');
    await expect(prisma.$transaction(async (tx) => {
      const owner = (await tx.user.create({ data: { uuid: randomUUID(), name: 'Maker' } })).id;
      const other = (await tx.user.create({ data: { uuid: randomUUID(), name: 'Other' } })).id;
      const page = async (ownerId: string, copiedFromId: string | null, summaries: (string | null)[]) => {
        const id = randomUUID();
        await tx.artifact.create({ data: { id, ownerId, makerBotId: 'bot', makerName: 'Scout', title: 'Page', kind: 'page', latestVersion: summaries.length, copiedFromId } });
        const rows = [];
        for (const [index, summary] of summaries.entries()) {
          rows.push(await tx.artifactVersion.create({ data: { artifactId: id, number: index + 1, summary, fileKey: `t/${id}/${index}`, sizeBytes: 1 } }));
        }
        return { id, rows: rows.map((row) => row.id) };
      };
      const original = await page(owner, null, [null, 'Changed', 'Restored version 1', 'Restored version 3', 'Restored version 9']);
      const copy = await page(owner, original.id, ['Copy of version 4', 'Changed', 'Restored version 1']);
      const theirs = await page(other, original.id, ['Copy of version 1']);
      await tx.$executeRawUnsafe(backfill);
      const works = async (ids: string[]) => {
        const rows = await tx.artifactVersion.findMany({ where: { id: { in: ids } }, select: { id: true, workId: true } });
        return ids.map((id) => rows.find((row) => row.id === id)!.workId);
      };
      const first = original.rows[0];
      expect(await works(original.rows)).toEqual([null, null, first, first, null]);
      expect(await works(copy.rows)).toEqual([first, null, first]);
      expect(await works(theirs.rows)).toEqual([null]);
      throw rolledBack;
    })).rejects.toBe(rolledBack);
  });
});
