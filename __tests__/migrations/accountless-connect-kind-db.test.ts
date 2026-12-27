/**
 * A ready-made connection with no account (an App that needs no sign-in) is 'none' after the upgrade, on a database upgraded with the real
 * `prisma migrate deploy`: 20261202120000_provider_apps gave such a connection 'setup' while a (stale) setup was saved for its App, or 'signIn',
 * either of which priced it wrongly. A connection with an account keeps what it was given. Runs only with ROLES_DB_TEST=yes and a
 * DATABASE_URL whose user may create databases:
 *
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest __tests__/migrations/accountless-connect-kind-db.test.ts --runInBand
 */
import { createThrowaway, deploy, dropThrowaway, manifest, stage, type Throwaway } from '../helpers/migration-upgrade';

const run = process.env.ROLES_DB_TEST === 'yes' && process.env.DATABASE_URL ? describe : describe.skip;

// The migration that gave connections their kind: the state a database was in when these rows were written
const BEFORE = '20261202120000_provider_apps';

jest.setTimeout(600_000);

run('connect_kind of a connection with no account after the upgrade', () => {
  let db: Throwaway | undefined;
  const kindOf = async (id: string) => (await (db as Throwaway).client.query(`SELECT connect_kind FROM app_connections WHERE id = $1`, [id])).rows[0]?.connect_kind;

  beforeAll(async () => {
    db = await createThrowaway('accountless_kind');
    expect(deploy(db, stage(manifest.shipping.migrations.filter((name) => name <= BEFORE))).status).toBe(0);
    await db.client.query(`
      INSERT INTO users (id, uuid, updated_at) VALUES ('u-1', 'uuid-1', now());
      INSERT INTO app_connections (id, owner_id, name, server_url, source, provider_toolkit, provider_account_id, connect_kind, updated_at) VALUES
        ('none-setup', 'u-1', 'Hacker News', '', 'ready_made', 'hackernews', NULL, 'setup', now()),
        ('none-signin', 'u-1', 'Wikipedia', '', 'ready_made', 'wikipedia', NULL, 'signIn', now()),
        ('none-none', 'u-1', 'Weather', '', 'ready_made', 'weathermap', NULL, 'none', now()),
        ('none-null', 'u-1', 'Arxiv', '', 'ready_made', 'arxiv', NULL, NULL, now()),
        ('acct-setup', 'u-1', 'Slack', '', 'ready_made', 'slack', 'ca_1', 'setup', now()),
        ('acct-signin', 'u-1', 'Gmail', '', 'ready_made', 'gmail', 'ca_2', 'signIn', now()),
        ('acct-key', 'u-1', 'SerpApi', '', 'ready_made', 'serpapi', 'ca_3', 'key', now()),
        ('own-link', 'u-1', 'Mine', 'https://mine.example.test/mcp', 'link', NULL, NULL, NULL, now());
    `);
    const all = deploy(db);
    expect({ status: all.status, tail: all.out.slice(-200) }).toEqual({ status: 0, tail: expect.stringContaining('All migrations have been successfully applied') });
  });
  afterAll(() => dropThrowaway(db));

  it('makes a ready-made connection with no account that was given setup or signIn a none one', async () => {
    expect(await kindOf('none-setup')).toBe('none');
    expect(await kindOf('none-signin')).toBe('none');
    expect(await kindOf('none-none')).toBe('none');
  });

  it('leaves a connection with an account, one with no kind yet, and a person’s own link as they were', async () => {
    expect(await kindOf('acct-setup')).toBe('setup');
    expect(await kindOf('acct-signin')).toBe('signIn');
    expect(await kindOf('acct-key')).toBe('key');
    expect(await kindOf('none-null')).toBeNull();
    expect(await kindOf('own-link')).toBeNull();
  });
});
