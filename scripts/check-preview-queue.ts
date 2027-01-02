/** Run with node --import tsx scripts/check-preview-queue.ts. No external database or storage. */
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

async function check() {
  const db = new PGlite();
  await db.exec(`
    CREATE TABLE artifacts(id text PRIMARY KEY,owner_id text,expires_at timestamp);
    CREATE TABLE artifact_versions(id text PRIMARY KEY,artifact_id text,file_key text,created_at timestamp DEFAULT now());
    CREATE TABLE library_item_versions(id text PRIMARY KEY,item_id text,file_key text,added_by_id text,created_at timestamp DEFAULT now());
    CREATE TABLE library_items(id text PRIMARY KEY,withdrawn_at timestamp,platform_removed_at timestamp);
    CREATE TABLE artifact_retired_files(key text PRIMARY KEY);
    INSERT INTO artifacts VALUES ('a','one',null),('b','two',null),('c','three',null);
    INSERT INTO artifact_versions SELECT 'old'||n,'a','file'||n,now()-n*interval '1 hour' FROM generate_series(1,200) n;`);
  for (const name of ['20261230210000_version_previews', '20261231200000_draw_previews_again'])
    await db.exec(readFileSync(`prisma/migrations/${name}/migration.sql`, 'utf8'));
  const port = 20000 + (process.pid % 20000);
  const server = new PGLiteSocketServer({ db, host: '127.0.0.1', port });
  await server.start();
  process.env.DATABASE_URL = `postgresql://postgres@127.0.0.1:${port}/postgres`;
  const { prisma } = await import('../lib/db');
  const { scheduleClips, backfillPreviews, claimPreview, finishPreview, enqueuePreview } = await import('../lib/preview-queue');
  try {
    await backfillPreviews();
    await backfillPreviews();
    assert.equal(await prisma.previewJob.count(), 200);
    await prisma.$executeRaw`INSERT INTO artifact_versions (id,artifact_id,file_key) VALUES ('new','b','today')`;
    const first = await claimPreview('still');
    assert.equal(first?.target, 'new');
    const second = await claimPreview('still');
    assert.equal(second?.target, 'old1');
    assert.equal(await claimPreview('still'), null);
    await enqueuePreview(prisma, { target: 'old1', owner: 'one', kind: 'clip' });
    assert.equal(await claimPreview('clip'), null);
    await enqueuePreview(prisma, { target: 'other', owner: 'three', kind: 'clip' });
    const clip = await claimPreview('clip');
    assert.equal(clip?.target, 'other');
    await finishPreview(second!, true);
    assert.equal(await claimPreview('clip'), null);
    await prisma.$executeRaw`UPDATE preview_jobs SET lease_until=now()-interval '1 minute' WHERE target='new'`;
    const resumed = await claimPreview('still');
    assert.equal(resumed?.target, 'new');
    assert.equal(resumed?.tries, 2);
    assert.notEqual(resumed?.lease, first?.lease);
    await finishPreview(first!, true);
    await finishPreview(resumed!, false);
    assert.equal((await prisma.previewJob.findFirst({ where: { target: 'new' } }))?.state, 'rest');
    await prisma.$executeRaw`UPDATE artifact_versions SET pictures='{"card":"old-card","link":"old-link"}' WHERE id='new'`;
    await prisma.$executeRaw`UPDATE artifact_versions SET file_key='moved',pictures='{"card":"new-card"}' WHERE id='new'`;
    await prisma.$executeRaw`DELETE FROM artifact_versions WHERE id='new'`;
    assert.equal(await prisma.previewJob.count({ where: { target: 'new' } }), 0);
    assert.equal((await prisma.$queryRaw<{ key: string }[]>`SELECT key FROM artifact_retired_files`).length, 3);
    await db.exec(`
      ALTER TABLE artifacts ADD COLUMN chat_kind text, ADD COLUMN chat_ref text, ADD COLUMN open_scope text DEFAULT 'me', ADD COLUMN kind text DEFAULT 'app',
        ADD COLUMN latest_version int DEFAULT 2, ADD COLUMN published_version int DEFAULT 1, ADD COLUMN follows_latest boolean DEFAULT false;
      ALTER TABLE artifact_versions ADD COLUMN number int;
      UPDATE artifact_versions SET number=1 WHERE id='old3';
      UPDATE artifact_versions SET number=2,created_at=now() WHERE id='old4';`);
    await scheduleClips();
    const scheduled = () => prisma.previewJob.count({ where: { target: { in: ['old3', 'old4'] }, kind: 'clip' } });
    assert.equal(await scheduled(), 0);
    await db.exec("UPDATE artifacts SET open_scope='link'");
    await scheduleClips();
    assert.equal(await scheduled(), 0);
    await db.exec("UPDATE artifact_versions SET created_at=now()-interval '2 minutes' WHERE id='old4'");
    await scheduleClips();
    await scheduleClips();
    assert.equal(await scheduled(), 1);
    await db.exec("UPDATE artifacts SET open_scope='chat',chat_kind='dm',chat_ref='room'");
    await scheduleClips();
    assert.equal(await scheduled(), 1);
    await db.exec("UPDATE artifacts SET chat_kind='nearby'");
    await scheduleClips();
    assert.equal(await scheduled(), 2);
    assert.equal(await prisma.previewJob.count({ where: { target: 'old3', kind: 'clip' } }), 1);
    console.log('PASS pinned clip, private and fresh versions skipped');
    console.log(
      'PASS 200 old versions, new save, two stills, one clip, owner exclusion, lease takeover, obsolete finish, two attempts, move and delete',
    );
  } finally {
    await prisma.$disconnect(); // The external pg pool closes idle connections after 10 s.
    await new Promise((resolve) => setTimeout(resolve, 10500));
    await server.stop();
    await db.close();
  }
}
check().catch((error) => {
  console.error(error);
  process.exit(1);
});
