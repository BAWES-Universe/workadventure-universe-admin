import fs from 'node:fs';
import path from 'node:path';
import { createThrowaway, deploy, dropThrowaway, manifest, root, stage, type Throwaway } from '../helpers/migration-upgrade';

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
        0, NULL, NULL, NULL, NULL, NULL, NULL, now(), '{"ok":true}', 6, 'asksFirst', now()),
        ('three', 'map', 'Calendar', 'https://cal.example.test', 'oauth', 'ciphertext-three', NULL, true, false,
        0, NULL, NULL, NULL, NULL, NULL, NULL, now(), '{"ok":true}', 1, 'asksFirst', now());
      INSERT INTO bot_mcp_tools (id, server_id, name, fingerprint, heading, confirmed_at, updated_at)
        VALUES ('tool', 'one', 'read', 'demo', 'looksUp', now(), now());
    `);
    before = (await grants()).rows;
    tools = (await toolRows()).rows;
    // Up to this migration only: a later one adds columns of its own to the same rows
    const upgraded = deploy(db, stage(manifest.shipping.migrations.filter((name) => name <= migration)));
    expect({ status: upgraded.status, tail: upgraded.out.slice(-300) }).toMatchObject({ status: 0 });
  });
  afterAll(() => dropThrowaway(db));

  it('round-trips every field including ciphertext and confirmations, leaves Brick and team rows alone', async () => {
    const apps = (await db.client.query("SELECT * FROM app_connections WHERE source = 'map'")).rows;
    expect(apps).toHaveLength(3);
    const after = (await grants()).rows.map((row) => {
      if (!['one', 'two', 'three'].includes(row.id)) return row;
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

  it('opens every moved App to visitors, as it was, and leaves Apps added later closed by default', async () => {
    const moved = (await db.client.query("SELECT id, open_to_visitors FROM app_connections WHERE source = 'map' ORDER BY map_bot_id, id")).rows;
    expect(moved).toHaveLength(3);
    expect(moved.every((app) => app.open_to_visitors === true)).toBe(true);
    // The App signed in by nobody on record is among them: it must still be usable by a visitor
    const unsigned = (await db.client.query("SELECT c.open_to_visitors, c.connected_by_id FROM bot_mcp_servers s JOIN app_connections c ON c.id = s.connection_id WHERE s.id = 'three'")).rows[0];
    expect(unsigned).toEqual({ open_to_visitors: true, connected_by_id: null });
    await db.client.query("INSERT INTO app_connections (id, source, map_bot_id, name, server_url, updated_at) VALUES ('later', 'map', 'map', 'Later', 'https://later.example.test', now())");
    expect((await db.client.query("SELECT open_to_visitors FROM app_connections WHERE id = 'later'")).rows[0].open_to_visitors).toBe(false);
    await db.client.query("DELETE FROM app_connections WHERE id = 'later'");
  });

  it('has a documented way back that restores every grant row as it was, for rolling the code back', async () => {
    // Added since the upgrade, signed in for one person only: the old code would open it to everyone, so it comes back switched off
    await db.client.query(`
      INSERT INTO app_connections (id, source, map_bot_id, name, server_url, auth_type, updated_at) VALUES ('signer', 'map', 'map', 'Mine', 'https://mine.example.test', 'oauth', now());
      INSERT INTO bot_mcp_servers (id, bot_id, connection_id, name, server_url, updated_at) VALUES ('mine', 'map', 'signer', 'Mine', '', now());
    `);
    const down = fs.readFileSync(path.join(root, 'docs/rollbacks', migration + '.down.sql'), 'utf8');
    await db.client.query(down);
    // Out of Prisma's history too, so a later deploy applies it again
    expect((await db.client.query('SELECT count(*)::int AS n FROM _prisma_migrations WHERE migration_name = $1', [migration])).rows[0].n).toBe(0);
    expect((await db.client.query("SELECT enabled FROM bot_mcp_servers WHERE id = 'mine'")).rows[0].enabled).toBe(false);
    await db.client.query("DELETE FROM bot_mcp_servers WHERE id = 'mine'");
    expect((await grants()).rows).toEqual(before);
    expect((await toolRows()).rows).toEqual(tools);
    expect((await db.client.query("SELECT count(*)::int AS n FROM app_connections WHERE source = 'map'")).rows[0].n).toBe(0);
    const columns = (await db.client.query("SELECT column_name FROM information_schema.columns WHERE table_name = 'app_connections' AND column_name IN ('map_bot_id', 'open_to_visitors')")).rows;
    expect(columns).toEqual([]);
    // The old guard is back: a map bot may not hold a connection that belongs to nobody it serves
    await db.client.query("INSERT INTO app_connections (id, universe_id, name, server_url, updated_at) VALUES ('other-team', 'u', 'T', 'https://t.example.test', now())");
    await db.client.query("INSERT INTO bots (id, owner_id, name, updated_at) VALUES ('stray', 'maker', 'Stray', now())");
    await expect(db.client.query("INSERT INTO bot_mcp_servers (id, bot_id, connection_id, name, server_url, updated_at) VALUES ('x', 'stray', 'other-team', 'X', '', now())")).rejects.toThrow();
  });
});
