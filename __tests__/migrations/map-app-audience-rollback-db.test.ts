import fs from 'node:fs';
import path from 'node:path';
import { createThrowaway, deploy, dropThrowaway, manifest, root, stage, type Throwaway } from '../helpers/migration-upgrade';

const run = process.env.ROLES_DB_TEST === 'yes' && process.env.DATABASE_URL ? describe : describe.skip;
const connections = '20261218130000_map_app_connections';
const audience = '20261224090000_map_app_audience';

jest.setTimeout(600_000);

const down = (name: string) => fs.readFileSync(path.join(root, 'docs/rollbacks', `${name}.down.sql`), 'utf8');

run('map App audience rollback', () => {
  let db: Throwaway;
  const all = () => stage(manifest.shipping.migrations.filter((name) => name <= audience));
  const share = (id: string) =>
    db.client.query(`INSERT INTO bot_mcp_servers (id, bot_id, connection_id, name, server_url, audience, updated_at) VALUES ('${id}', 'map', 'mine', 'Mine', '', 'everyone', now())`);

  beforeAll(async () => {
    db = await createThrowaway('map_audience');
    expect(deploy(db, all()).status).toBe(0);
    await db.client.query(`
      INSERT INTO users (id, uuid, updated_at) VALUES ('maker', 'fixture', now());
      INSERT INTO universes (id, slug, name, owner_id, updated_at) VALUES ('u', 'u', 'Demo', 'maker', now());
      INSERT INTO worlds (id, universe_id, slug, name, updated_at) VALUES ('w', 'u', 'w', 'Demo', now());
      INSERT INTO rooms (id, world_id, slug, name, updated_at) VALUES ('r', 'w', 'r', 'Demo', now());
      INSERT INTO bots (id, room_id, name, updated_at) VALUES ('map', 'r', 'Demo', now());
      INSERT INTO app_connections (id, owner_id, name, server_url, updated_at) VALUES ('mine', 'maker', 'Mine', 'https://mine.example.test', now());
    `);
    await share('before');
  });
  afterAll(() => dropThrowaway(db));

  it('takes shared Apps off, keeps the connection, and sharing works again after the next upgrade', async () => {
    for (const name of [audience, connections]) await db.client.query(down(name));
    await db.client.query(`DELETE FROM _prisma_migrations WHERE migration_name IN ('${audience}', '${connections}')`);
    expect((await db.client.query('SELECT count(*)::int AS n FROM bot_mcp_servers')).rows[0].n).toBe(0);
    expect((await db.client.query('SELECT count(*)::int AS n FROM app_connections')).rows[0].n).toBe(1);
    const columns = await db.client.query("SELECT column_name FROM information_schema.columns WHERE table_name = 'bot_mcp_servers' AND column_name LIKE 'audience%'");
    expect(columns.rows).toHaveLength(0);
    const again = deploy(db, all());
    expect({ status: again.status, tail: again.out.slice(-300) }).toMatchObject({ status: 0 });
    await share('after');
    expect((await db.client.query('SELECT audience FROM bot_mcp_servers')).rows).toEqual([{ audience: 'everyone' }]);
  });
});
