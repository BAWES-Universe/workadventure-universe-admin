/**
 * Run with ROLES_DB_TEST=yes on a throwaway, migrated PostgreSQL database.
 * The copy of maker words into profiles, run while the Orbit being replaced is saving a page: two real connections, both commit orders.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Client } from 'pg';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const copy = readFileSync('prisma/migrations/20261231110000_discover_maker_pages_always_on/migration.sql', 'utf8');

run('the copy of maker words beside a save by the older Orbit', () => {
  let older: Client, migration: Client, watcher: Client;
  const people: string[] = [];

  beforeAll(async () => {
    [older, migration, watcher] = [0, 1, 2].map(() => new Client({ connectionString: process.env.DATABASE_URL }));
    await Promise.all([older.connect(), migration.connect(), watcher.connect()]);
  });
  afterAll(async () => {
    await watcher.query('DELETE FROM discover_makers WHERE user_id = ANY($1)', [people]);
    await watcher.query('DELETE FROM users WHERE id = ANY($1)', [people]);
    await Promise.all([older.end(), migration.end(), watcher.end()]);
  });

  /** A page that is on, with a line, and the profile it has before the copy (null for none). */
  async function page(profile: string | null) {
    const id = randomUUID();
    people.push(id);
    await watcher.query('INSERT INTO users (id, uuid, name, updated_at) VALUES ($1, $1, $2, now())', [id, 'Ali']);
    await watcher.query("INSERT INTO discover_makers (user_id, handle, name, bio, enabled) VALUES ($1, $2, 'Ali', 'remove this', true)", [id, 'a' + id.slice(0, 30)]);
    // The page's row is older than the trigger that carries later saves: what it put in the profile is not there yet
    await watcher.query('DELETE FROM visit_cards WHERE user_id = $1', [id]);
    if (profile !== null) {
      await watcher.query("INSERT INTO visit_cards (id, user_id, bio, links, updated_at) VALUES ($1, $1, $2, '[]', now())", [id, profile]);
    }
    return id;
  }
  const save = (id: string, bio: string) => older.query("UPDATE discover_makers SET name = 'Ali', bio = $2, enabled = true WHERE user_id = $1", [id, bio]);
  const profileOf = async (id: string) => (await watcher.query('SELECT bio FROM visit_cards WHERE user_id = $1', [id])).rows[0]?.bio ?? null;
  const processOf = async (client: Client) => (await client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid as number;
  async function waits(pid: number) {
    for (let attempt = 0; attempt < 200; attempt++) {
      const { rows } = await watcher.query("SELECT 1 FROM pg_stat_activity WHERE pid = $1 AND wait_event_type = 'Lock'", [pid]);
      if (rows.length) return;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error('it did not wait');
  }

  const cases = [
    ['a cleared line', null, '', null],
    ['a replaced line', null, 'new line', 'new line'],
    ['a cleared line beside a profile that says something', 'mine', '', 'mine'],
    ['a replaced line beside a profile that says something', 'mine', 'new line', 'new line'],
  ] as const;

  it.each(cases)('keeps %s when the save commits first', async (_, profile, line, expected) => {
    const id = await page(profile);
    const pid = await processOf(migration);
    await older.query('BEGIN');
    await save(id, line);
    const copying = migration.query(copy);
    await waits(pid);
    await older.query('COMMIT');
    await copying;
    expect(await profileOf(id)).toBe(expected);
  });

  // The copy commits first: a save that waited for it then stands over what was copied
  it.each([
    ['a cleared line', null, '', null],
    ['a replaced line', null, 'new line', 'new line'],
    ['a cleared line beside a profile that says something', 'mine', '', 'mine'],
    // Beside an older line in the profile, the later save on a page that is on is the latest word
    ['a replaced line beside a profile that says something', 'mine', 'new line', 'new line'],
  ] as const)('keeps %s when the copy commits first', async (_, profile, line, expected) => {
    const id = await page(profile);
    const pid = await processOf(older);
    // Everything of the migration but its commit, which is held back until the save is waiting
    await migration.query(copy.replace(/^COMMIT;$/m, '').replace(/^RESET lock_timeout;$/m, ''));
    const saving = save(id, line);
    await waits(pid);
    await migration.query('COMMIT');
    await saving;
    expect(await profileOf(id)).toBe(expected);
  });
});
