/**
 * A page switched off one by one on 0.5.11 must not start naming its owner under the one setting that replaced the switch,
 * on a database upgraded with the real `prisma migrate deploy`. Runs only with ROLES_DB_TEST=yes and a DATABASE_URL whose
 * user may create databases:
 *
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest __tests__/migrations/artifact-name-off-carried-over-db.test.ts --runInBand
 */
import { createThrowaway, deploy, dropThrowaway, manifest, stage, type Throwaway } from '../helpers/migration-upgrade';

const run = process.env.ROLES_DB_TEST === 'yes' && process.env.DATABASE_URL ? describe : describe.skip;

const CARRIED = '20261230190000_artifact_name_off_carried_over';

jest.setTimeout(600_000);

run('the per-page name choice after the upgrade', () => {
  let db: Throwaway | undefined;

  beforeAll(async () => {
    db = await createThrowaway('name_off');
    expect(deploy(db, stage(manifest.shipping.migrations.filter((name) => name < CARRIED))).status).toBe(0);
    await db.client.query(`
      INSERT INTO users (id, uuid, updated_at) VALUES
        ('off', 'uuid-off', now()), ('on', 'uuid-on', now()), ('unset', 'uuid-unset', now()), ('chose', 'uuid-chose', now());
      INSERT INTO artifacts (id, owner_id, maker_bot_id, maker_name, title, kind, name_on_link, updated_at) VALUES
        ('a1', 'off', 'b', 'Brick', 'One', 'page', false, now()),
        ('a2', 'off', 'b', 'Brick', 'Two', 'page', false, now()),
        ('a3', 'off', 'b', 'Brick', 'Three', 'page', true, now()),
        ('a4', 'on', 'b', 'Brick', 'Four', 'page', true, now()),
        ('a5', 'unset', 'b', 'Brick', 'Five', 'page', NULL, now()),
        ('a6', 'chose', 'b', 'Brick', 'Six', 'page', false, now()),
        ('a7', NULL, 'b', 'Brick', 'Seven', 'page', false, now());
      INSERT INTO user_preferences (id, user_id, key, value, updated_at) VALUES ('p', 'chose', 'sharing.nameOnPages', 'true', now());
    `);
    expect(deploy(db).status).toBe(0);
  });

  afterAll(async () => {
    if (db) await dropThrowaway(db);
  });

  const settings = async () =>
    (await (db as Throwaway).client.query(`SELECT user_id, value FROM user_preferences WHERE key = 'sharing.nameOnPages' ORDER BY user_id`)).rows;

  it('turns the setting off for whoever switched a page off, and leaves everyone else alone', async () => {
    expect(await settings()).toEqual([{ user_id: 'chose', value: true }, { user_id: 'off', value: false }]);
  });

  it('does the same for a page an older server switches off after the upgrade', async () => {
    const { client } = db as Throwaway;
    // Not a switch off: turned on, a page with no owner, and one that was off already
    await client.query(`UPDATE artifacts SET name_on_link = true WHERE id IN ('a5', 'a7')`);
    await client.query(`UPDATE artifacts SET name_on_link = false WHERE id IN ('a6', 'a7')`);
    expect(await settings()).toEqual([{ user_id: 'chose', value: true }, { user_id: 'off', value: false }]);
    // Switched off with nothing stored yet, and by someone who had chosen on
    await client.query(`UPDATE artifacts SET name_on_link = true WHERE id = 'a6'`);
    await client.query(`UPDATE artifacts SET name_on_link = false WHERE id IN ('a4', 'a6')`);
    expect(await settings()).toEqual([{ user_id: 'chose', value: false }, { user_id: 'off', value: false }, { user_id: 'on', value: false }]);
  });
});
