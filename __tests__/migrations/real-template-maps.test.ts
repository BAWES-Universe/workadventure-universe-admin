/**
 * The room templates of a database that already has them, after 20261223120000_real_template_maps: production does not run
 * the seed, so this migration is what puts the real maps in its list. The live list points its placeholders at an outside
 * test map, the seed at the empty island: both leave the list. Rooms are not touched, and a placeholder pointed at any
 * other map stays listed. Runs only with ROLES_DB_TEST=yes and a DATABASE_URL whose user may create
 * databases:
 *
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest __tests__/migrations/real-template-maps.test.ts --runInBand
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createThrowaway, deploy, dropThrowaway, manifest, stage, type Throwaway } from '../helpers/migration-upgrade';

const run = process.env.ROLES_DB_TEST === 'yes' && process.env.DATABASE_URL ? describe : describe.skip;

const MIGRATION = '20261223120000_real_template_maps';
const MAPS = 'https://bawes-universe.github.io/universe-maps/';
const LIVE_PLACEHOLDER = 'https://bozbyte.github.io/boz-test/space.tmj';

jest.setTimeout(600_000);

run('the template maps after the upgrade', () => {
  let db: Throwaway | undefined;
  const rows = async (sql: string) => (await (db as Throwaway).client.query(sql)).rows;
  const map = async (id: string) => (await rows(`SELECT * FROM room_template_maps WHERE id = '${id}'`))[0];
  const listed = async (template: string) =>
    (await rows(`SELECT slug FROM room_template_maps WHERE template_id = '${template}' AND is_active ORDER BY "order", slug`)).map((row) => row.slug);

  beforeAll(async () => {
    db = await createThrowaway('real_template_maps');
    expect(deploy(db, stage(manifest.shipping.migrations.filter((name) => name < MIGRATION))).status).toBe(0);
    const row = (id: string, template: string, slug: string, url = `${MAPS}universe-empty.tmj`, picture = `${MAPS}universe-empty.png`) =>
      `('${id}', '${template}', '${slug}', '${slug}', '${url}', '${picture}', now())`;
    await db.client.query(`
      INSERT INTO room_template_categories (id, slug, name, updated_at) VALUES ('c', 'c', 'C', now());
      INSERT INTO room_templates (id, category_id, slug, name, updated_at) VALUES
        ('empty', 'c', 'empty-room', 'Empty', now()), ('work', 'c', 'work-room', 'Work', now()),
        ('social', 'c', 'social-room', 'Social', now()), ('knowledge', 'c', 'knowledge-room', 'Knowledge', now()),
        ('event', 'c', 'event-room', 'Event', now());
      INSERT INTO room_template_maps (id, template_id, slug, name, map_url, preview_image_url, updated_at) VALUES
        ${row('e', 'empty', 'empty-room-default')},
        ${row('w1', 'work', 'standard', LIVE_PLACEHOLDER, `${MAPS}universe-empty.png`)},
        ${row('w2', 'work', 'support-desk', `${MAPS}my-own.tmj`, `${MAPS}my-own.png`)},
        ${row('s', 'social', 'lounge', LIVE_PLACEHOLDER, `${MAPS}universe-empty.png`)},
        ${row('k', 'knowledge', 'classroom')},
        ${row('a', 'event', 'auditorium', `${MAPS}adventure.tmj`, `${MAPS}adventure.png`)};
    `);
    const all = deploy(db);
    expect({ status: all.status, tail: all.out.slice(-200) }).toEqual({ status: 0, tail: expect.stringContaining('All migrations have been successfully applied') });
  });
  afterAll(() => dropThrowaway(db));

  it('lists the real maps in place of the placeholders', async () => {
    expect(await listed('work')).toEqual(['maker-workshop', 'support-desk', 'mission-control']);
    expect(await listed('social')).toEqual(['lantern-souk', 'tea-garden']);
    expect(await listed('knowledge')).toEqual(['olive-academy', 'quiet-observatory']);
    expect(await listed('empty')).toEqual(['empty-room-default']);
  });

  it('keeps the retired rows with the map they had, and gives the empty island its own picture', async () => {
    expect(await map('w1')).toMatchObject({ is_active: false, map_url: LIVE_PLACEHOLDER });
    expect(await map('s')).toMatchObject({ is_active: false, map_url: LIVE_PLACEHOLDER });
    expect(await map('k')).toMatchObject({ is_active: false, map_url: `${MAPS}universe-empty.tmj`, preview_image_url: `${MAPS}templates/previews/empty-island.jpg` });
  });

  it('leaves a map a super admin changed as it was', async () => {
    expect(await map('w2')).toMatchObject({ is_active: true, map_url: `${MAPS}my-own.tmj`, preview_image_url: `${MAPS}my-own.png` });
  });

  it('leaves a placeholder switched back on when the SQL is run again by hand', async () => {
    await (db as Throwaway).client.query(`UPDATE room_template_maps SET is_active = true WHERE id = 's'`);
    await (db as Throwaway).client.query(readFileSync(join(process.cwd(), 'prisma/migrations', MIGRATION, 'migration.sql'), 'utf8'));
    expect(await map('s')).toMatchObject({ is_active: true });
    expect(await listed('social')).toEqual(['lantern-souk', 'lounge', 'tea-garden']);
  });

  it('leaves a real map in another template as it was', async () => {
    expect(await listed('event')).toEqual(['auditorium']);
    expect(await map('a')).toMatchObject({ is_active: true, map_url: `${MAPS}adventure.tmj`, preview_image_url: `${MAPS}adventure.png` });
  });
});
