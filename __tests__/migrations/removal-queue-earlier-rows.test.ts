/**
 * Removals already queued when the queue learns whose copy holds each (20261226140000), run on a throwaway database: the real
 * migrations up to the one before it, rows as an earlier build of the queue wrote them, then the real deploy. Needs
 * ROLES_DB_TEST=yes and a DATABASE_URL.
 *
 * @jest-environment node
 */
import { createThrowaway, deploy, dropThrowaway, manifest, stage, type Throwaway } from '../helpers/migration-upgrade';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const MINE = '20261226140000_bot_file_removal_held_for';

run('removals queued before a hold named its sender', () => {
  let db: Throwaway;

  beforeAll(async () => {
    db = await createThrowaway('queuerows');
    const before = deploy(db, stage(manifest.shipping.migrations.filter((name) => name < MINE)));
    expect(before.status).toBe(0);
    await db.client.query(`
      ALTER TABLE bot_file_removal_queue ADD COLUMN waits_for_lists BOOLEAN NOT NULL DEFAULT false, ADD COLUMN held_until TIMESTAMP(3);
      INSERT INTO bot_file_removal_queue (id, bot_id, bucket, file_id, created_at, waits_for_lists, held_until) VALUES
        ('asked', 'b', 'chat', 'one', '2026-12-01', false, NULL),
        ('listed', 'b', 'chat', 'two', '2026-12-01', true, '2027-02-01'),
        ('first', 'b', 'chat', 'three', '2026-12-01', false, '2027-03-01');
    `);
    const after = deploy(db, stage(manifest.shipping.migrations));
    expect(after.status).toBe(0);
  }, 300_000);

  afterAll(async () => {
    if (db) await dropThrowaway(db);
  });

  it('keeps each while any row opens its upload, and keeps an end date it had', async () => {
    const { rows } = await db.client.query(`SELECT id, held_for, waits_for_lists, to_char(lists_hold_until, 'YYYY-MM-DD') AS until FROM bot_file_removal_queue ORDER BY id`);
    expect(rows).toEqual([
      { id: 'asked', held_for: '', waits_for_lists: true, until: '2026-12-01' },
      { id: 'first', held_for: '', waits_for_lists: true, until: '2027-03-01' },
      { id: 'listed', held_for: '', waits_for_lists: true, until: '2027-02-01' },
    ]);
  });
});
