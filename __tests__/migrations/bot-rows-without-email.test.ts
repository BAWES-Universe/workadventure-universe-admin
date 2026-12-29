/**
 * The move of Brick chats, memory and files off email ids (#505), run on a throwaway database: the real migrations up to the one
 * before it, rows written the way they were, then the real deploy. Needs ROLES_DB_TEST=yes and a DATABASE_URL.
 *
 * @jest-environment node
 */
import { createHash } from 'node:crypto';
import { createThrowaway, deploy, dropThrowaway, manifest, stage, type Throwaway } from '../helpers/migration-upgrade';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const MINE = '20261222120000_bot_rows_without_email';
const hex = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 32);
const ANA = `unverified-${hex('ana@example.com')}`;
const DEE = `unverified-${hex('dee@example.com')}`;

run('bot rows without email ids', () => {
  let db: Throwaway;
  const rows = async (sql: string) => (await db.client.query(sql)).rows as Array<Record<string, unknown>>;

  beforeAll(async () => {
    db = await createThrowaway('noemail');
    const before = deploy(db, stage(manifest.shipping.migrations.filter((name) => name < MINE)));
    expect(before.status).toBe(0);
    await db.client.query(`
      INSERT INTO users (id, uuid, email, updated_at) VALUES
        ('u-ana', 'sub-ana', 'ana@example.com', now()),
        ('u-bo', 'bo@example.com', 'bo@example.com', now()),
        ('u-cy', 'cy@old.example.com', 'cy@new.example.com', now());
      INSERT INTO bots_memory (bot_id, user_uuid, user_id, memories, updated_at) VALUES
        ('b1', 'ana@example.com', 'u-ana', '{"n":1}', '2026-10-01'),
        ('b2', 'ana@example.com', NULL, '{"n":"older"}', '2026-10-01'),
        ('b2', 'sub-ana', 'u-ana', '{"n":"current"}', '2026-12-01'),
        ('b5', '${ANA}', 'u-ana', '{"n":"older"}', '2026-09-01'),
        ('b5', 'ana@example.com', NULL, '{"n":"newer"}', '2026-10-01'),
        ('b6', '${ANA}', 'u-ana', '{"n":"newer"}', '2026-11-01'),
        ('b6', 'ana@example.com', NULL, '{"n":"older"}', '2026-10-01'),
        ('b1', 'bo@example.com', 'u-bo', '{}', now()),
        ('b3', 'cy@old.example.com', NULL, '{}', now()),
        ('b1', 'nobody@example.com', NULL, '{}', now()),
        ('b1', 'guest-1', NULL, '{}', now());
      INSERT INTO bots_conversations_recent (bot_id, user_uuid, messages, started_at, ended_at, message_count) VALUES
        ('b1', 'ana@example.com', '[]', '2026-10-01 10:00', '2026-10-01 10:00', 0),
        ('b1', 'sub-ana', '[]', '2026-12-01 10:00', '2026-12-01 10:00', 0),
        ('b1', NULL, '[]', now(), now(), 0),
        ('b1', '@ana:matrix.example.com', '[]', '2026-10-02', '2026-10-03', 0),
        ('b4', 'ana@example.com', '[]', '2026-10-05 10:00', '2026-10-05 10:00', 0);
      INSERT INTO bot_memory_item_forgets (id, bot_id, user_uuid, item_key, kind, created_at) VALUES
        ('f1', 'b1', 'ana@example.com', 'k1', 'fact', '2026-11-02'),
        ('f2', 'b1', '${ANA}', 'k1', 'fact', '2026-11-01'),
        ('f3', 'b1', 'ana@example.com', 'k2', 'name', '2026-11-03'),
        ('f4', 'b15', '${ANA}', 'k3', 'fact', '2026-08-01'),
        ('f5', 'b15', 'ana@example.com', 'k4', 'fact', '2026-08-02'),
        ('f6', 'b14', 'ana@example.com', 'k9', 'fact', '2026-08-02'),
        ('f7', 'b16', 'ana@example.com', 'k5', 'fact', '2026-08-02'),
        ('f8', 'b16', '${ANA}', 'k6', 'fact', '2026-08-02');
      INSERT INTO bot_memory_forgets (id, bot_id, user_uuid) VALUES ('w1', 'b9', 'ana@example.com'), ('w2', 'b9', NULL), ('w3', 'b10', 'ana@example.com'), ('w4', 'b11', NULL), ('w5', 'b13', 'ana@example.com'), ('w6', 'b14', 'ana@example.com');
      -- One person under each id where only one row holds memories: the newer is a mood alone (b7 by email, b8 by id)
      INSERT INTO bots_memory (bot_id, user_uuid, user_id, user_name, memories, emotions, updated_at) VALUES
        ('b7', '${ANA}', 'u-ana', 'Ana', '{"n":"kept"}', '{"mood":1}', '2026-09-01'),
        ('b7', 'ana@example.com', NULL, NULL, NULL, '{"mood":2}', '2026-10-01'),
        ('b8', '${ANA}', 'u-ana', NULL, NULL, '{"mood":3}', '2026-11-01'),
        ('b8', 'ana@example.com', NULL, 'Ana', '{"n":"kept"}', '{"mood":4}', '2026-10-01'),
        ('b10', 'ana@example.com', NULL, NULL, '{"n":"forgotten"}', NULL, '2026-10-01'),
        ('b11', 'ana@example.com', NULL, NULL, '{"n":"forgotten"}', NULL, '2026-10-01'),
        -- Each row names its own account (b12), and a row under each id with a Forget still waiting (b13)
        ('b12', '${ANA}', 'u-bo', NULL, '{"n":"theirs"}', NULL, '2026-09-01'),
        ('b12', 'ana@example.com', 'u-ana', NULL, NULL, '{"mood":5}', '2026-10-01'),
        ('b13', '${ANA}', 'u-ana', NULL, '{"n":"forgotten"}', NULL, '2026-09-01'),
        ('b13', 'ana@example.com', NULL, NULL, '{"n":"forgotten"}', NULL, '2026-10-01'),
        -- Two accounts and one person's Forget still waiting (b14); two accounts that each forgot something (b15)
        ('b14', '${ANA}', 'u-bo', NULL, '{"n":"theirs"}', NULL, '2026-09-01'),
        ('b14', 'ana@example.com', 'u-ana', NULL, '{"n":"forgotten"}', NULL, '2026-10-01'),
        ('b15', '${ANA}', 'u-bo', NULL, '{"n":"theirs"}', NULL, '2026-09-01'),
        ('b15', 'ana@example.com', 'u-ana', NULL, '{"n":"mine"}', NULL, '2026-10-01'),
        -- Two accounts again, the row under the email the older one
        ('b16', '${ANA}', 'u-bo', NULL, '{"n":"theirs"}', NULL, '2026-10-01'),
        ('b16', 'ana@example.com', 'u-ana', NULL, '{"n":"mine"}', NULL, '2026-09-01'),
        -- Forgotten under the saved id alone, by the account that has the address; the row under the email is another's (b19, b20)
        ('b19', 'ana@example.com', 'u-bo', NULL, '{"n":"theirs"}', NULL, '2026-10-01'),
        ('b20', '${ANA}', 'u-ana', NULL, '{"n":"forgotten"}', NULL, '2026-09-01'),
        ('b20', 'ana@example.com', 'u-bo', NULL, '{"n":"theirs"}', NULL, '2026-10-01');
      INSERT INTO bot_memory_forgets (id, bot_id, user_uuid) VALUES ('w7', 'b19', '${ANA}'), ('w8', 'b20', '${ANA}');
      -- One person, memories under each id, and the newer row has no name or mood (b17 newer by email, b18 newer by id)
      INSERT INTO bots_memory (bot_id, user_uuid, user_id, user_name, memories, emotions, last_emotion_update, updated_at) VALUES
        ('b17', '${ANA}', 'u-ana', 'Ana', '{"n":"older"}', '{"mood":6}', '2026-09-01', '2026-09-01'),
        ('b17', 'ana@example.com', NULL, NULL, '{"n":"newer"}', NULL, NULL, '2026-10-01'),
        ('b18', '${ANA}', 'u-ana', NULL, '{"n":"newer"}', NULL, NULL, '2026-11-01'),
        ('b18', 'ana@example.com', NULL, 'Ana', '{"n":"older"}', '{"mood":7}', '2026-10-01', '2026-10-01');
      -- An address no account has now, one row under it naming its account and one under the saved id naming none, each the older once (b21, b22)
      INSERT INTO bots_memory (bot_id, user_uuid, user_id, is_guest, memories, updated_at) VALUES
        ('b21', '${DEE}', NULL, true, '{"n":"older"}', '2026-09-01'),
        ('b21', 'dee@example.com', 'u-ana', false, '{"n":"newer"}', '2026-10-01'),
        ('b22', '${DEE}', NULL, true, '{"n":"newer"}', '2026-10-01'),
        ('b22', 'dee@example.com', 'u-ana', false, '{"n":"older"}', '2026-09-01');
    `);
    // A file needs its Brick
    await db.client.query(`INSERT INTO bots (id, name, owner_id, updated_at) VALUES ('b1', 'Nora', 'u-ana', now())`);
    // The rest of the rows are of Bricks that stand too: a later step of the deploy removes those of a bot that does not exist (#512)
    await db.client.query(`INSERT INTO bots (id, name, owner_id, updated_at) SELECT 'b' || n, 'Brick ' || n, 'u-ana', now() FROM generate_series(2, 22) AS n`);
    await db.client.query(`
      INSERT INTO bot_files (id, bot_id, number, person_ref, source, kind, name, chat_kind, chat_ref, seen_by) VALUES
        ('file-1', 'b1', 1, 'ana@example.com', 'sent', 'file', 'a.txt', 'dm', 'r', ARRAY['guest-1', 'ana@example.com', 'nobody@example.com']),
        ('file-2', 'b1', 2, 'guest-1', 'sent', 'file', 'b.txt', 'dm', 'r', ARRAY[]::text[]);
    `);
    const after = deploy(db);
    expect(after.status).toBe(0);
  }, 600_000);

  afterAll(async () => {
    await dropThrowaway(db);
  });

  it('leaves no email as an id on anything a Brick keeps (but a whole Forget still on its way, until it is reported)', async () => {
    const left = await rows(`
      SELECT id FROM (
        SELECT user_uuid AS id FROM bots_memory UNION ALL SELECT user_uuid FROM bots_conversations_recent
        UNION ALL SELECT user_uuid FROM bot_memory_item_forgets
        UNION ALL SELECT person_ref FROM bot_files UNION ALL SELECT unnest(seen_by) FROM bot_files
      ) x WHERE id ~ '^[^@]+@'`);
    expect(left).toEqual([]);
  });

  it('gives each row the guest id made from its address, which is what the bot server matches it by', async () => {
    expect(await rows(`SELECT bot_id, user_uuid, user_id, memories->>'n' AS n FROM bots_memory WHERE bot_id IN ('b1', 'b2') AND user_id = 'u-ana' ORDER BY bot_id, user_uuid`)).toEqual([
      { bot_id: 'b1', user_uuid: ANA, user_id: 'u-ana', n: '1' },
      { bot_id: 'b2', user_uuid: 'sub-ana', user_id: 'u-ana', n: 'current' },
      { bot_id: 'b2', user_uuid: ANA, user_id: 'u-ana', n: 'older' },
    ]);
  });

  it('keeps the newer memory in use where one is already under the new id, and the older one beside it', async () => {
    expect(await rows(`SELECT bot_id, user_uuid, user_id, memories->>'n' AS n FROM bots_memory WHERE bot_id IN ('b5', 'b6') ORDER BY bot_id, user_uuid`)).toEqual([
      { bot_id: 'b5', user_uuid: `earlier-${hex('ana@example.com')}`, user_id: 'u-ana', n: 'older' },
      { bot_id: 'b5', user_uuid: ANA, user_id: 'u-ana', n: 'newer' },
      { bot_id: 'b6', user_uuid: `earlier-${hex('ana@example.com')}`, user_id: 'u-ana', n: 'older' },
      { bot_id: 'b6', user_uuid: ANA, user_id: 'u-ana', n: 'newer' },
    ]);
  });

  it('gives both rows of one person to the account either of them names, the one set beside too', async () => {
    const earlier = `earlier-${hex('dee@example.com')}`;
    expect(await rows(`SELECT bot_id, user_uuid, user_id, is_guest, memories->>'n' AS n FROM bots_memory WHERE bot_id IN ('b21', 'b22') ORDER BY bot_id, user_uuid`)).toEqual(
      ['b21', 'b22'].flatMap((bot) => [
        { bot_id: bot, user_uuid: earlier, user_id: 'u-ana', is_guest: false, n: 'older' },
        { bot_id: bot, user_uuid: DEE, user_id: 'u-ana', is_guest: false, n: 'newer' },
      ]),
    );
  });

  it('makes one row where only one of the two holds memories, with them and the newer mood', async () => {
    expect(await rows(`SELECT bot_id, user_uuid, user_id, user_name, memories->>'n' AS n, emotions->>'mood' AS mood, to_char(updated_at, 'MM-DD') AS day FROM bots_memory WHERE bot_id IN ('b7', 'b8') ORDER BY bot_id`)).toEqual([
      { bot_id: 'b7', user_uuid: ANA, user_id: 'u-ana', user_name: 'Ana', n: 'kept', mood: '2', day: '10-01' },
      { bot_id: 'b8', user_uuid: ANA, user_id: 'u-ana', user_name: 'Ana', n: 'kept', mood: '3', day: '11-01' },
    ]);
  });

  it('gives the row that stays in use the name and mood it lacks from the older one', async () => {
    expect(await rows(`SELECT bot_id, user_name, memories->>'n' AS n, emotions->>'mood' AS mood, to_char(last_emotion_update, 'MM-DD') AS felt FROM bots_memory WHERE bot_id IN ('b17', 'b18') AND user_uuid = '${ANA}' ORDER BY bot_id`)).toEqual([
      { bot_id: 'b17', user_name: 'Ana', n: 'newer', mood: '6', felt: '09-01' },
      { bot_id: 'b18', user_name: 'Ana', n: 'newer', mood: '7', felt: '10-01' },
    ]);
  });

  it('does not move in what a whole Forget still on its way covers, one person or everyone', async () => {
    expect(await rows(`SELECT bot_id FROM bots_memory WHERE bot_id IN ('b10', 'b11', 'b13')`)).toEqual([]);
  });

  it('never makes one row of two accounts’ rows', async () => {
    expect(await rows(`SELECT user_uuid, user_id, memories->>'n' AS n, emotions->>'mood' AS mood FROM bots_memory WHERE bot_id = 'b12' ORDER BY user_uuid`)).toEqual([
      { user_uuid: `apart-${hex('ana@example.com')}-u-bo`, user_id: 'u-bo', n: 'theirs', mood: null },
      { user_uuid: ANA, user_id: 'u-ana', n: null, mood: '5' },
    ]);
  });

  it('never takes another account’s row with one person’s waiting Forget', async () => {
    expect(await rows(`SELECT user_uuid, user_id FROM bots_memory WHERE bot_id = 'b14'`)).toEqual([{ user_uuid: ANA, user_id: 'u-bo' }]);
  });

  it('sets another account’s row apart when the waiting Forget was kept under the saved id alone', async () => {
    for (const bot of ['b19', 'b20']) {
      expect(await rows(`SELECT user_uuid, user_id, memories->>'n' AS n FROM bots_memory WHERE bot_id = '${bot}'`)).toEqual([{ user_uuid: `apart-${hex('ana@example.com')}-u-bo`, user_id: 'u-bo', n: 'theirs' }]);
    }
  });

  it('keeps each account’s Forgets with its own row when one is set aside', async () => {
    expect(await rows(`SELECT user_uuid, user_id FROM bots_memory WHERE bot_id = 'b15' ORDER BY user_id`)).toEqual([
      { user_uuid: ANA, user_id: 'u-ana' },
      { user_uuid: `apart-${hex('ana@example.com')}-u-bo`, user_id: 'u-bo' },
    ]);
    expect(await rows(`SELECT user_uuid, item_key, dropped_at IS NOT NULL AS dropped FROM bot_memory_item_forgets WHERE bot_id = 'b15' ORDER BY item_key`)).toEqual([
      { user_uuid: `apart-${hex('ana@example.com')}-u-bo`, item_key: 'k3', dropped: true },
      { user_uuid: ANA, item_key: 'k4', dropped: false },
    ]);
  });

  it('sets the older row aside with its own Forgets where it is the one under the email', async () => {
    expect(await rows(`SELECT user_uuid, user_id, memories->>'n' AS n FROM bots_memory WHERE bot_id = 'b16' ORDER BY user_id`)).toEqual([
      { user_uuid: `apart-${hex('ana@example.com')}-u-ana`, user_id: 'u-ana', n: 'mine' },
      { user_uuid: ANA, user_id: 'u-bo', n: 'theirs' },
    ]);
    expect(await rows(`SELECT user_uuid, item_key, dropped_at IS NOT NULL AS dropped FROM bot_memory_item_forgets WHERE bot_id = 'b16' ORDER BY item_key`)).toEqual([
      { user_uuid: `apart-${hex('ana@example.com')}-u-ana`, item_key: 'k5', dropped: true },
      { user_uuid: ANA, item_key: 'k6', dropped: false },
    ]);
  });

  it('keeps one person’s single Forget away from another account’s row when their own was removed', async () => {
    expect(await rows(`SELECT user_uuid, item_key, dropped_at IS NOT NULL AS dropped FROM bot_memory_item_forgets WHERE bot_id = 'b14'`)).toEqual([
      { user_uuid: `apart-${hex('ana@example.com')}-u-ana`, item_key: 'k9', dropped: true },
    ]);
  });

  it('leaves other ids alone', async () => {
    const ids = (await rows(`SELECT user_uuid FROM bots_memory WHERE bot_id = 'b1' ORDER BY user_uuid`)).map((row) => row.user_uuid);
    expect(ids).toEqual(['guest-1', ANA, `unverified-${hex('bo@example.com')}`, `unverified-${hex('nobody@example.com')}`].sort());
    expect(await rows(`SELECT user_uuid FROM bots_conversations_recent WHERE user_uuid LIKE '@%'`)).toEqual([{ user_uuid: '@ana:matrix.example.com' }]);
  });

  it('keeps every chat, closing the ones that were open under an email', async () => {
    expect(await rows(`SELECT bot_id, user_uuid = 'sub-ana' AS account, ended_at = started_at AS open, user_id FROM bots_conversations_recent WHERE user_uuid IN ('sub-ana', '${ANA}') ORDER BY started_at`)).toEqual([
      { bot_id: 'b1', account: false, open: false, user_id: 'u-ana' },
      { bot_id: 'b4', account: false, open: false, user_id: 'u-ana' },
      { bot_id: 'b1', account: true, open: true, user_id: null },
    ]);
  });

  it('still knows whose a row is when the account is named by an address it no longer uses', async () => {
    expect(await rows(`SELECT user_uuid, user_id FROM bots_memory WHERE bot_id = 'b3'`)).toEqual([{ user_uuid: `unverified-${hex('cy@old.example.com')}`, user_id: 'u-cy' }]);
  });

  it('keeps every Forget, the newer where both ids had one', async () => {
    expect(await rows(`SELECT user_uuid, item_key, to_char(created_at, 'MM-DD') AS day FROM bot_memory_item_forgets WHERE bot_id NOT IN ('b14', 'b15', 'b16') ORDER BY item_key`)).toEqual([
      { user_uuid: ANA, item_key: 'k1', day: '11-02' },
      { user_uuid: ANA, item_key: 'k2', day: '11-03' },
    ]);
    // One row each, as before the move: a report of them all stays within what the bot server may send
    expect(await rows(`SELECT user_uuid FROM bot_memory_forgets WHERE bot_id = 'b9' ORDER BY user_uuid NULLS LAST`)).toEqual([{ user_uuid: 'ana@example.com' }, { user_uuid: null }]);
  });

  it('moves who a file is from and who saw it, in the same order', async () => {
    expect(await rows(`SELECT id, person_ref, seen_by FROM bot_files ORDER BY id`)).toEqual([
      { id: 'file-1', person_ref: ANA, seen_by: ['guest-1', ANA, `unverified-${hex('nobody@example.com')}`] },
      { id: 'file-2', person_ref: 'guest-1', seen_by: [] },
    ]);
  });
});
