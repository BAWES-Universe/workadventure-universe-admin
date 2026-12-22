/**
 * The two scripts that go with `20261219110000_app_address_approvals`: the list of connected Apps the address checks will hold, run before
 * the release, and the marker for Apps connected on an old container during the rollout, run once after it has stopped. Runs only with
 * ROLES_DB_TEST=yes and a DATABASE_URL whose user may create databases.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { createThrowaway, deploy, dropThrowaway, manifest, stage, type Throwaway } from '../helpers/migration-upgrade';

const run = process.env.ROLES_DB_TEST === 'yes' && process.env.DATABASE_URL ? describe : describe.skip;
const APPROVALS = '20261219110000_app_address_approvals';
const script = (name: string) => readFileSync(join(process.cwd(), 'scripts/release', name), 'utf8');

jest.setTimeout(600_000);

run('the release scripts of the address checks', () => {
  let db: Throwaway | undefined;
  const query = async (sql: string) => (await (db as Throwaway).client.query(sql)) as unknown as { rows: Record<string, unknown>[] };

  beforeAll(async () => {
    db = await createThrowaway('address_scripts');
    expect(deploy(db, stage(manifest.shipping.migrations.filter((name) => name < APPROVALS))).status).toBe(0);
    await query(`
      INSERT INTO users (id, uuid, updated_at) VALUES ('u-1', 'uuid-1', now());
      INSERT INTO bots (id, name, owner_id, updated_at) VALUES ('bot-1', 'Sara', 'u-1', now());
      INSERT INTO app_connections (id, owner_id, name, server_url, source, kind, updated_at) VALUES
        ('plain', 'u-1', 'Plain', 'https://plain.example.test/mcp', 'link', 'mcp', now()),
        ('keyed', 'u-1', 'Keyed', 'https://keyed.example.test/mcp?api_key=secret', 'link', 'mcp', now()),
        ('http', 'u-1', 'Http', 'http://http.example.test/mcp', 'link', 'mcp', now())`);
    expect(deploy(db, stage(manifest.shipping.migrations.filter((name) => name <= APPROVALS))).status).toBe(0);
  });

  afterAll(async () => {
    if (db) await dropThrowaway(db);
  });

  it('lists the connected Apps whose address will be refused, by name and owner only', async () => {
    const listed = await query(script('apps-held-by-address-checks.sql'));
    expect(listed.rows.map((row) => row.id)).toEqual(['http', 'keyed']);
    expect(JSON.stringify(listed.rows)).not.toContain('secret');
  });

  it('marks only what an old container connected during the rollout, once', async () => {
    await query(`
      INSERT INTO app_connections (id, owner_id, name, server_url, source, kind, created_at, updated_at) VALUES
        ('during', 'u-1', 'During', 'https://during.example.test/mcp', 'link', 'mcp', now() AT TIME ZONE 'UTC', now()),
        ('later', 'u-1', 'Later', 'https://later.example.test/mcp', 'link', 'mcp', (now() AT TIME ZONE 'UTC') + interval '2 hours', now());
      INSERT INTO bot_mcp_servers (id, bot_id, name, server_url, connection_id, created_at, updated_at) VALUES
        ('loose', 'bot-1', 'Loose', 'https://loose.example.test/mcp', NULL, now() AT TIME ZONE 'UTC', now())`);
    const marked = () => query(`SELECT coalesce(connection_id, server_id) AS id, approval->>'lookOnly' AS look_only FROM app_address_approvals ORDER BY 1`);
    await query(script('apps-mark-connected-during-rollout.sql'));
    await query(script('apps-mark-connected-during-rollout.sql'));
    expect((await marked()).rows).toEqual(['during', 'http', 'keyed', 'loose', 'plain'].map((id) => ({ id, look_only: 'false' })));
  });
});
