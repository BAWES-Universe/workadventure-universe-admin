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
      INSERT INTO room_template_categories (id, slug, name, "order", updated_at) VALUES ('c', 'c', 'C', 0, now()),
        ('learn', 'knowledge', 'Knowledge Rooms', 4, now()), ('jobs', 'work', 'Our own name', 2, now()),
        ('meet', 'social', 'Social Rooms', 9, now());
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
        ${row('a', 'event', 'auditorium', `${MAPS}adventure.tmj`, `${MAPS}adventure.png`)},
        ${row('d', 'empty', 'default')}, ${row('wide', 'empty', 'wide', `${MAPS}universe-empty-wide.tmj`, `${MAPS}universe-empty-wide.png`)};
      UPDATE room_template_maps SET name = 'Empty Room — Default' WHERE id = 'd';
      UPDATE room_template_maps SET name = 'Empty Room — Wide' WHERE id = 'wide';
      UPDATE room_template_maps SET name = 'Event Room — Auditorium' WHERE id = 'a';
      UPDATE room_template_maps SET name = 'Work Room — Standard', description = 'Balanced layout with desk clusters and ops wall.' WHERE id = 'w1';
      UPDATE room_template_maps SET name = 'Our lounge', description = 'Words an admin wrote.', preview_image_url = '${MAPS}ours.png' WHERE id = 's';
    `);
    const all = deploy(db);
    expect({ status: all.status, tail: all.out.slice(-200) }).toEqual({ status: 0, tail: expect.stringContaining('All migrations have been successfully applied') });
  });
  afterAll(() => dropThrowaway(db));

  it('lists the real maps in place of the placeholders', async () => {
    expect(await listed('work')).toEqual(['maker-workshop', 'support-desk', 'mission-control']);
    expect(await listed('social')).toEqual(['lantern-souk', 'tea-garden']);
    expect(await listed('knowledge')).toEqual(['olive-academy', 'quiet-observatory']);
    expect(await listed('empty')).toEqual(['default', 'empty-room-default', 'wide']);
  });

  it('gives each listed map the name, short line and picture "Pick a map" shows', async () => {
    expect(await map('d')).toMatchObject({ name: 'Empty Room', tagline: 'Build it yourself' });
    expect(await map('wide')).toMatchObject({
      name: 'Empty Room, wide',
      tagline: 'More space to build',
      preview_image_url: `${MAPS}templates/previews/empty-island-wide.jpg`,
    });
    expect(await map('a')).toMatchObject({
      name: 'Auditorium',
      tagline: 'Rows of seats and a stage',
      preview_image_url: `${MAPS}templates/previews/auditorium.jpg`,
    });
    expect((await rows(`SELECT tagline FROM room_template_maps WHERE slug = 'tea-garden'`))[0].tagline).toBe('Tables by the water');
    // The four old entries on the outside map are one map under one name; a map an admin pointed elsewhere keeps its own.
    expect(await map('w1')).toMatchObject({
      name: 'Green ring in space',
      description: 'Was listed as Standard, Support Desk, Lounge and Classroom.',
      preview_image_url: `${MAPS}templates/previews/green-ring.jpg`,
    });
    // What an admin changed on one of them stays.
    expect(await map('s')).toMatchObject({ is_active: false, name: 'Our lounge', description: 'Words an admin wrote.', preview_image_url: `${MAPS}ours.png` });
    expect((await map('w2')).name).toBe('support-desk');
  });

  it('names the filters, leaving a category an admin renamed or moved', async () => {
    const categories = await rows(`SELECT id, name, "order" FROM room_template_categories WHERE id <> 'c' ORDER BY id`);
    expect(categories).toEqual([
      { id: 'jobs', name: 'Our own name', order: 2 },
      { id: 'learn', name: 'Learn', order: 1 },
      { id: 'meet', name: 'Meet', order: 9 },
    ]);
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
    expect(await map('a')).toMatchObject({ is_active: true, map_url: `${MAPS}adventure.tmj`, preview_image_url: `${MAPS}templates/previews/auditorium.jpg` });
  });
});

// The live list may not use the seed's template names: the placeholders say which template is which.
run('a list whose templates are named otherwise', () => {
  let db: Throwaway | undefined;

  beforeAll(async () => {
    db = await createThrowaway('real_template_maps_named');
    expect(deploy(db, stage(manifest.shipping.migrations.filter((name) => name < MIGRATION))).status).toBe(0);
    const row = (id: string, template: string, slug: string) =>
      `('${id}', '${template}', '${slug}', '${slug}', '${LIVE_PLACEHOLDER}', now())`;
    await db.client.query(`
      INSERT INTO room_template_categories (id, slug, name, updated_at) VALUES ('c', 'c', 'C', now());
      INSERT INTO room_templates (id, category_id, slug, name, updated_at) VALUES
        ('work', 'c', 'our-work', 'Work', now()), ('social', 'c', 'our-social', 'Social', now()),
        ('knowledge', 'c', 'our-knowledge', 'Knowledge', now());
      INSERT INTO room_template_maps (id, template_id, slug, name, map_url, updated_at) VALUES
        ${row('w1', 'work', 'standard')}, ${row('w2', 'work', 'support-desk')}, ${row('s', 'social', 'lounge')},
        ${row('k', 'knowledge', 'classroom')};
    `);
    expect(deploy(db).status).toBe(0);
  });
  afterAll(() => dropThrowaway(db));

  it('puts the real maps in them and takes the four old entries off', async () => {
    const { rows } = await (db as Throwaway).client.query(
      'SELECT template_id, slug FROM room_template_maps WHERE is_active ORDER BY template_id, "order"',
    );
    expect(rows.map((row) => `${row.template_id}:${row.slug}`)).toEqual([
      'knowledge:olive-academy', 'knowledge:quiet-observatory', 'social:lantern-souk', 'social:tea-garden',
      'work:maker-workshop', 'work:mission-control',
    ]);
  });
});
