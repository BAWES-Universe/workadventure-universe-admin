import { createThrowaway, deploy, dropThrowaway, manifest, stage, type Throwaway } from '../helpers/migration-upgrade';

const run = process.env.ROLES_DB_TEST === 'yes' && process.env.DATABASE_URL ? describe : describe.skip;
const migration = '20261218130000_map_app_connections';

jest.setTimeout(600_000);

run('map App upgrade', () => {
  let db: Throwaway;
  let before: Record<string, unknown>[];
  let tools: Record<string, unknown>[];
  const grants = () => db.client.query('SELECT * FROM bot_mcp_servers ORDER BY id');
  const toolRows = () => db.client.query('SELECT * FROM bot_mcp_tools ORDER BY id');

  beforeAll(async () => {
    db = await createThrowaway('map_apps');
    expect(deploy(db, stage(manifest.shipping.migrations.filter((name) => name < migration))).status).toBe(0);
    await db.client.query(`
      INSERT INTO users (id, uuid, updated_at) VALUES ('maker', 'fixture', now());
      INSERT INTO universes (id, slug, name, owner_id, updated_at) VALUES ('u', 'u', 'Demo', 'maker', now());
      INSERT INTO worlds (id, universe_id, slug, name, updated_at) VALUES ('w', 'u', 'w', 'Demo', now());
      INSERT INTO rooms (id, world_id, slug, name, updated_at) VALUES ('r', 'w', 'r', 'Demo', now());
      INSERT INTO bots (id, room_id, name, updated_at) VALUES ('map', 'r', 'Demo', now());
      INSERT INTO bots (id, owner_id, name, updated_at) VALUES ('brick', 'maker', 'Demo', now());
      INSERT INTO app_connections (id, universe_id, name, server_url, updated_at) VALUES ('team', 'u', 'Team', 'https://team.example.test', now());
      INSERT INTO bot_mcp_servers (id, bot_id, connection_id, name, server_url, updated_at) VALUES
        ('team-grant', 'map', 'team', 'Shared', '', now()), ('brick-link', 'brick', NULL, 'Private', 'https://brick.example.test', now());
      INSERT INTO bot_mcp_servers (id, bot_id, name, server_url, auth_type, auth_config, headers, enabled, legacy_text,
        sign_in_generation, sign_in_lost_at, sign_in_lost_status, no_answer_at, reconnected_at, notices_pending_at, connected_by_id,
        last_tested_at, last_test_result, policy_revision, make_setting, updated_at)
      VALUES ('one', 'map', 'Inbox', 'https://app.example.test', 'oauth', 'ciphertext-one', '{"X-Custom":"one"}', false, true,
        7, now(), 401, now(), now(), now(), 'maker', now(), '{"ok":false}', 5, 'off', now()),
        ('two', 'map', 'Inbox', 'https://app.example.test', 'api-key', 'ciphertext-two', NULL, true, false,
        0, NULL, NULL, NULL, NULL, NULL, NULL, now(), '{"ok":true}', 6, 'asksFirst', now());
      INSERT INTO bot_mcp_tools (id, server_id, name, fingerprint, heading, confirmed_at, updated_at)
        VALUES ('tool', 'one', 'read', 'demo', 'looksUp', now(), now());
    `);
    before = (await grants()).rows;
    tools = (await toolRows()).rows;
    const upgraded = deploy(db);
    expect({ status: upgraded.status, tail: upgraded.out.slice(-300) }).toMatchObject({ status: 0 });
  });
  afterAll(() => dropThrowaway(db));

  it('round-trips every field including ciphertext and confirmations, leaves Brick and team rows alone', async () => {
    const apps = (await db.client.query("SELECT * FROM app_connections WHERE source = 'map'")).rows;
    expect(apps).toHaveLength(2);
    const after = (await grants()).rows.map((row) => {
      if (!['one', 'two'].includes(row.id)) return row;
      const app = apps.find((entry) => entry.id === row.connection_id);
      expect(app).toMatchObject({ owner_id: null, universe_id: null, map_bot_id: row.bot_id });
      expect(row).toMatchObject({ server_url: '', auth_config: null, headers: null });
      const restored = { ...row, connection_id: null };
      for (const key of ['name', 'server_url', 'auth_type', 'auth_config', 'headers', 'sign_in_generation', 'sign_in_lost_at',
        'sign_in_lost_status', 'no_answer_at', 'reconnected_at', 'notices_pending_at', 'connected_by_id', 'created_at', 'updated_at']) {
        restored[key] = app[key];
      }
      return restored;
    });
    expect(after).toEqual(before);
    expect((await toolRows()).rows).toEqual(tools);
  });
});
