/** Runs only with ROLES_DB_TEST=yes and a DATABASE_URL to a migrated THROWAWAY database. Every row is rolled back. */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { prisma } from '@/lib/db';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const migration = readFileSync(join(process.cwd(), 'prisma/migrations/20261224160000_artifact_work_identity/migration.sql'), 'utf8');
// The statements that fill the new columns, one at a time
const backfill = [
  migration.slice(migration.indexOf('WITH RECURSIVE'), migration.indexOf('-- What people could already see')),
  migration.slice(migration.indexOf('UPDATE "artifact_versions" v SET "shown_before"')),
];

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
      // A team copy of the restored version 3: its revision takes the same identity
      const universe = await tx.universe.create({ data: { slug: `work-${randomUUID().slice(0, 8)}`, name: 'Team', ownerId: owner } });
      const item = await tx.libraryItem.create({ data: { universeId: universe.id, title: 'Page', kind: 'page', makerBotId: 'bot', makerName: 'Scout', addedById: owner, addedByName: 'Maker', sourceArtifactId: original.id } });
      const revision = await tx.libraryItemVersion.create({ data: { itemId: item.id, number: 1, title: 'Page', sourceVersion: 3, addedById: owner, addedByName: 'Maker', fileKey: `l/${item.id}`, sizeBytes: 1 } });
      for (const statement of backfill) await tx.$executeRawUnsafe(statement);
      expect((await tx.libraryItemVersion.findUniqueOrThrow({ where: { id: revision.id } })).workId).toBe(original.rows[0]);
      const works = async (ids: string[]) => {
        const rows = await tx.artifactVersion.findMany({ where: { id: { in: ids } }, select: { id: true, workId: true } });
        return ids.map((id) => rows.find((row) => row.id === id)!.workId);
      };
      const first = original.rows[0];
      expect(await works(original.rows)).toEqual([null, null, first, first, null]);
      expect(await works(copy.rows)).toEqual([first, null, first]);
      expect(await works(theirs.rows)).toEqual([null]);

      const shown = async (ids: string[]) => {
        const rows = await tx.artifactVersion.findMany({ where: { id: { in: ids } }, select: { id: true, shownBefore: true } });
        return ids.map((id) => rows.find((row) => row.id === id)!.shownBefore);
      };
      // In a team Library is public to that team: the work of version 3 is marked wherever it is held
      expect(await shown(original.rows)).toEqual([true, false, true, true, false]);
      await tx.libraryItem.delete({ where: { id: item.id } });
      await tx.artifactVersion.updateMany({ where: { id: { in: [...original.rows, ...copy.rows] } }, data: { shownBefore: false } });
      for (const statement of backfill) await tx.$executeRawUnsafe(statement);
      // Nothing is public, so nothing is marked
      expect(await shown([...original.rows, ...copy.rows])).toEqual(Array(8).fill(false));

      // Published once: every row holding that work is marked, in the copy too. A link that shows every change marks all of
      // its page and the copies of it
      await tx.artifactVersion.update({ where: { id: first }, data: { publishedAt: new Date() } });
      const live = await page(owner, null, [null, 'Changed']);
      await tx.artifact.update({ where: { id: live.id }, data: { openScope: 'link', followsLatest: true } });
      const ofLive = await page(owner, live.id, ['Copy of version 2']);
      for (const statement of backfill) await tx.$executeRawUnsafe(statement);
      expect(await shown(original.rows)).toEqual([true, false, true, true, false]);
      expect(await shown(copy.rows)).toEqual([true, false, true]);
      expect(await shown([...live.rows, ...ofLive.rows, ...theirs.rows])).toEqual([true, true, true, false]);
      throw rolledBack;
    })).rejects.toBe(rolledBack);
  });
});
