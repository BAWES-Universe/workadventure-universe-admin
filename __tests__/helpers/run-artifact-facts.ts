// Run the same SQL as production, with every migration applied to a disposable Postgres: PGlite by default, or the real server in CREDIT_BOOKS_PG (the database tests workflow sets it).
// PGlite loads modules dynamically, so Jest starts this file as a separate process.
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { NextRequest } from 'next/server';
import { acceptRender, eraseFactsOfPerson, recordFact, sweepFacts, ANONYMOUS_RENDERS_PER_MINUTE, OPEN_ROWS_PER_MINUTE, RETENTION_DAYS, type Opening } from '@/lib/artifact-analytics/facts';
import { recordArtifact } from '@/lib/artifact-analytics/record';
import { startTestDatabase } from './credit-books-db';

const shared = globalThis as typeof globalThis & { artifactFactsPool?: Pool; prisma?: PrismaClient };
const app = { artifactId: 'app', version: 1 };
// Two hours ago, to the second: a time that stays recent for the retention sweep, and outside the windows the volume limits look at.
const openedAt = Math.floor(Date.now() / 1000) * 1000 - 2 * 3_600_000;
const opening = (values: Partial<Opening> = {}): Opening => ({
  ...app, openingId: randomUUID(), openedAt, surface: 'game', viewer: 'person', userId: 'reader', ...values,
});
const recordOpen = ({ openedAt: at, userId, viewer, ...rest }: Opening) =>
  recordArtifact({ name: 'artifact_opened', ...rest, viewer: viewer === 'reviewer' ? 'person' : viewer }, userId, at);

// Use the real service, token issuer, API routes and account lookup. No server, network fetch or live storage.
async function routeProof(pool: Pool) {
  process.env.ENCRYPTION_KEY = 'ab'.repeat(32);
  process.env.ADMIN_API_TOKEN = 'test-game';
  process.env.ARTIFACTS_PUBLIC_URL = 'https://files.example.test';
  process.env.ARTIFACTS_S3_ENDPOINT = 'https://files.example.test';
  process.env.ARTIFACTS_S3_ACCESS_KEY_ID = 'test';
  process.env.ARTIFACTS_S3_SECRET_ACCESS_KEY = 'test';
  process.env.ARTIFACTS_S3_BUCKET = 'test';
  process.env.SUPER_ADMINS = 'reviewer@example.test';
  // PGlite supports a single session. Share that test connection between Prisma and the writer.
  shared.prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
  const { POST: open } = await import('@/app/api/artifacts/[id]/open/route');
  const { POST: render } = await import('@/app/api/artifacts/[id]/render/route');
  const context = { params: Promise.resolve({ id: 'other' }) };
  const request = (name: string, body: object) => new NextRequest(`http://localhost/api/artifacts/other/${name}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-game', 'X-Artifact-Intent': 'window' },
    body: JSON.stringify(body),
  });
  const report = async (identifier: string) => {
    const viewer = { person: { signedIn: true, identifier }, inChat: false };
    const response = await open(request('open', { viewer }), context);
    const { renderToken } = await response.json();
    const receipt = await render(request('render', { viewer, renderToken }), context);
    const verified = await shared.prisma?.artifactRender.findUnique({ where: { artifactId: 'other' } });
    return { status: response.status, receipt: receipt.status, verified: !!verified?.lastVerifiedNonOwnerRenderAt };
  };
  await pool.query(`UPDATE artifacts SET published_version = 1, published_title = title, published_at = now() WHERE id = 'other';
    UPDATE users SET email = 'reviewer@example.test' WHERE id = 'visitor';`);
  return { owner: await report('maker-uuid'), reviewer: await report('visitor-uuid'), reader: await report('reader-uuid') };
}

// Volume limits, retention and erasure, with openings made now (the limits look at the last minutes and hour).
async function volumeLimits(pool: Pool, workers: { url: string } | null) {
  const now = () => Math.floor(Date.now() / 1000) * 1000;
  const rows = async (where: string, ...values: unknown[]) => Number((await pool.query(`SELECT count(*)::int AS n FROM artifact_facts WHERE ${where}`, values)).rows[0].n);
  // Page loads: a flood of guest openings writes at most OPEN_ROWS_PER_MINUTE rows for one App version in a minute, and the next minute is open again.
  const at = now() - 10 * 60_000;
  for (let i = 0; i < OPEN_ROWS_PER_MINUTE + 30; i++) await recordOpen(opening({ viewer: 'guest', userId: null, surface: 'public', artifactId: 'other', openedAt: at }));
  const flooded = await rows("artifact_id = 'other' AND occurred_at = $1", new Date(at).toISOString());
  await recordOpen(opening({ viewer: 'guest', userId: null, surface: 'public', artifactId: 'other', openedAt: at + 120_000 }));
  const nextMinute = await rows("artifact_id = 'other' AND occurred_at = $1", new Date(at + 120_000).toISOString());
  // Another App is not slowed by it.
  await recordOpen(opening({ viewer: 'guest', userId: null, surface: 'public', openedAt: at }));
  const otherApp = await rows("artifact_id = 'app' AND occurred_at = $1", new Date(at).toISOString());

  // The budget is the minute on the clock, whatever order the writes commit in: 120 rows made for the END of a minute, then one for an EARLIER
  // moment of the same minute (a write that was held up), is the 121st of that minute and is not stored. The same for each way a row is made.
  const minute = Math.floor((now() - 5 * 3_600_000) / 60_000) * 60_000;
  const late = { artifactId: 'other', version: 3 };
  const lateRows = (where: string) => rows(`artifact_id = 'other' AND version = 3 AND ${where} AND occurred_at >= $1 AND occurred_at < $2`, new Date(minute).toISOString(), new Date(minute + 60_000).toISOString());
  const impression = (openedAt: number) => recordFact({ name: 'discover_activity', ...late, kind: 'artifact', action: 'impression' }, null, openedAt);
  for (let i = 0; i < OPEN_ROWS_PER_MINUTE; i++) await impression(minute + 50_000 + i);
  await impression(minute + 10_000);
  for (let i = 0; i < OPEN_ROWS_PER_MINUTE; i++) await recordOpen(opening({ ...late, version: 1, viewer: 'guest', userId: null, surface: 'public', openedAt: minute + 50_000 + i }));
  await recordOpen(opening({ ...late, version: 1, viewer: 'guest', userId: null, surface: 'public', openedAt: minute + 10_000 }));
  const received = await acceptRender(opening({ ...late, version: 1, viewer: 'guest', userId: null, surface: 'public', openedAt: minute + 20_000 }));
  const outOfOrder = {
    impressions: await lateRows("action = 'impression'"),
    receipt: received,
    secondPath: await rows("artifact_id = 'other' AND version = 1 AND action = 'open' AND occurred_at >= $1 AND occurred_at < $2", new Date(minute).toISOString(), new Date(minute + 60_000).toISOString()),
    nextMinute: await (async () => { await impression(minute + 61_000); return rows("artifact_id = 'other' AND version = 3 AND action = 'impression' AND occurred_at >= $1", new Date(minute + 60_000).toISOString()); })(),
  };

  // A save can be undone and done again, so it is one fact for a member and an App version however many times they save it, and a minute's
  // worth of them is bounded like openings are. A person's other save, another version and a template's save are their own facts.
  const save = (userId: string, values: { version?: number; kind?: 'artifact' | 'brick_template'; at?: number } = {}) =>
    recordFact({ name: 'discover_activity', artifactId: 'other', version: values.version ?? 5, kind: values.kind ?? 'artifact', action: 'star' }, userId, values.at ?? minute + 5_000);
  const saves = (action: string, version = 5) => rows("artifact_id = 'other' AND version = $1 AND action = $2", version, action);
  for (let i = 0; i < 3; i++) await save('extra');
  const afterRepeats = await saves('star');
  await save('extra2');
  await save('extra', { version: 6 });
  await save('extra', { kind: 'brick_template' });
  await save('extra', { kind: 'brick_template', at: minute + 6_000 });
  for (let i = 0; i < OPEN_ROWS_PER_MINUTE + 20; i++) await save('crowd-' + i, { version: 7 });
  const saved = {
    afterRepeats,
    twoMembers: await saves('star'),
    anotherVersion: await saves('star', 6),
    template: await saves('template_star'),
    minuteBudget: await saves('star', 7),
  };

  // The budget is kept per KIND of row: for one App version in one minute, page openings, Discover impressions, Discover openings and saves each
  // have their own OPEN_ROWS_PER_MINUTE, so a flood of one kind never takes the room of another (docs/analytics/artifacts.md says the same).
  const mixedMinute = minute + 2 * 60_000;
  const mixedWhere = (action: string) => rows("artifact_id = 'other' AND version = 8 AND action = $1 AND occurred_at >= $2 AND occurred_at < $3", action, new Date(mixedMinute).toISOString(), new Date(mixedMinute + 60_000).toISOString());
  const mixedEvent = (action: 'impression' | 'open', i: number) => recordFact({ name: 'discover_activity', artifactId: 'other', version: 8, kind: 'artifact', action }, null, mixedMinute + 1_000 + i);
  for (let i = 0; i < OPEN_ROWS_PER_MINUTE + 5; i++) await mixedEvent('impression', i);
  for (let i = 0; i < OPEN_ROWS_PER_MINUTE + 5; i++) await mixedEvent('open', i);
  for (let i = 0; i < OPEN_ROWS_PER_MINUTE + 5; i++) await recordFact({ name: 'discover_activity', artifactId: 'other', version: 8, kind: 'artifact', action: 'star' }, 'mixed-' + i, mixedMinute + 1_000 + i);
  for (let i = 0; i < OPEN_ROWS_PER_MINUTE + 5; i++) await recordOpen(opening({ artifactId: 'other', version: 8, viewer: 'guest', userId: null, surface: 'public', openedAt: mixedMinute + 1_000 + i }));
  const perKind = { impression: await mixedWhere('impression'), discoverOpen: await mixedWhere('discover_open'), star: await mixedWhere('star'), open: await mixedWhere('open') };

  // A receipt that would CREATE an opening row is held to the same budget; one whose opening row is stored is only updated, whatever the budget.
  const longAgo = now() - 3 * 3_600_000;
  const guestOpen = (values: Partial<Opening> = {}) => opening({ viewer: 'guest', userId: null, surface: 'public', version: 2, openedAt: longAgo, ...values });
  for (let i = 0; i < OPEN_ROWS_PER_MINUTE + 30; i++) await recordOpen(guestOpen());
  const storedId = (await pool.query("SELECT id FROM artifact_facts WHERE artifact_id = 'app' AND version = 2 AND occurred_at = $1 LIMIT 1", [new Date(longAgo).toISOString()])).rows[0].id;
  const receiptCap = {
    created: await acceptRender(guestOpen()),
    stored: await acceptRender(guestOpen({ openingId: storedId })),
    rows: await rows("artifact_id = 'app' AND version = 2 AND occurred_at = $1", new Date(longAgo).toISOString()),
  };

  // Guests' verified renders: ANONYMOUS_RENDERS_PER_MINUTE per App version in a minute, then refused.
  const anonymous: boolean[] = [];
  for (let i = 0; i < ANONYMOUS_RENDERS_PER_MINUTE + 5; i++) {
    anonymous.push(await acceptRender(opening({ viewer: 'guest', userId: null, surface: 'public', artifactId: 'other', version: 1, openedAt: now() - 1000 })));
  }
  const guestRenders = await rows("anonymous_rendered_at IS NOT NULL AND artifact_id = 'other'");

  // One account, one verified render per App version per hour, even from new openings. Another account, another App version, an old render: each admitted.
  await pool.query("INSERT INTO users (id, uuid, is_guest, updated_at) VALUES ('extra', 'extra-uuid', false, now()), ('extra2', 'extra2-uuid', false, now())");
  const fresh = () => opening({ artifactId: 'other', version: 1, openedAt: now() - 1000, userId: 'extra', surface: 'public' });
  const first = await acceptRender(fresh());
  const again = await acceptRender(fresh());
  const otherPerson = await acceptRender({ ...fresh(), userId: 'extra2' });
  await pool.query("UPDATE artifact_facts SET verified_rendered_at = verified_rendered_at - interval '2 hours' WHERE user_id = 'extra' AND artifact_id = 'other' AND occurred_at > now() - interval '1 hour'");
  const afterAnHour = await acceptRender(fresh());
  const account = { first, again, otherPerson, afterAnHour };

  // Retention: an opening that never rendered goes after RETENTION_DAYS; a rendered one, a share and a copy stay.
  const old = `now() - interval '${RETENTION_DAYS + 5} days'`;
  const [stale, rendered] = [randomUUID(), randomUUID()];
  await pool.query(`INSERT INTO artifact_facts (id, action, artifact_id, version, occurred_at, surface, viewer) VALUES ($1, 'open', 'other', 1, ${old}, 'public', 'guest')`, [stale]);
  await pool.query(`INSERT INTO artifact_facts (id, action, artifact_id, version, user_id, occurred_at, surface, viewer, verified_rendered_at) VALUES ($1, 'open', 'other', 1, 'extra2', ${old}, 'game', 'person', ${old})`, [rendered]);
  await pool.query(`INSERT INTO artifact_facts (id, action, artifact_id, version, user_id, occurred_at, from_scope, to_scope, from_change, to_change, by_owner) VALUES ($1, 'share', 'other', 1, 'maker', ${old}, 'me', 'link', 'owner', 'owner', true)`, [randomUUID()]);
  const before = await rows('occurred_at < now() - interval \'30 days\'');
  const swept = await sweepFacts();
  const left = await rows('occurred_at < now() - interval \'30 days\'');
  const kept = await rows('id = $1', rendered);
  const retention = { before, swept, left, kept, staleLeft: await rows('id = $1', stale) };

  // Erasure: every fact that names the account, and only those.
  const named = await rows("user_id = 'extra2'");
  const erased = await eraseFactsOfPerson('extra2');
  const erasure = { named, erased, left: await rows("user_id = 'extra2'"), others: await rows("user_id = 'extra'") };
  return { flooded, outOfOrder, saved, perKind, nextMinute, otherApp, receiptCap, anonymous, guestRenders, account, retention, erasure, race: workers ? await races(pool, workers.url) : null };
}

// Separate Orbit workers, each with its own connection, all at once. The shared limits must hold across them: a check and the write
// that spends it cannot be read by two workers before either has written. PGlite has one session, so this runs on a real Postgres only.
async function races(pool: Pool, url: string) {
  await pool.query(`
    INSERT INTO artifacts (id, owner_id, maker_bot_id, maker_name, title, kind, open_scope, latest_version, updated_at)
    VALUES ('raced-a', 'maker', 'builder', 'Builder', 'Race', 'app', 'link', 1, now()), ('raced-b', 'maker', 'builder', 'Builder', 'Race', 'app', 'link', 1, now());
    INSERT INTO artifact_versions (id, artifact_id, number, file_key, size_bytes) VALUES ('ra1', 'raced-a', 1, 'ra', 1), ('rb1', 'raced-b', 1, 'rb', 1);
    INSERT INTO users (id, uuid, is_guest, updated_at) VALUES ('racer', 'racer-uuid', false, now());`);
  const workers = Array.from({ length: 8 }, () => new Pool({ connectionString: url, max: 1 }));
  const at = Math.floor(Date.now() / 1000) * 1000 - 1000;
  const spread = <T,>(count: number, work: (worker: Pool, index: number) => Promise<T>) =>
    Promise.all(Array.from({ length: count }, (_, index) => work(workers[index % workers.length], index)));
  try {
    // One account, eight new openings of one App version at once: one verified render.
    const person = await spread(8, (worker) => acceptRender(opening({ artifactId: 'raced-a', userId: 'racer', surface: 'public', openedAt: at }), worker));
    // Ninety guests at once: the guests' budget, no more.
    const guests = await spread(ANONYMOUS_RENDERS_PER_MINUTE + 30, (worker) => acceptRender(opening({ artifactId: 'raced-b', viewer: 'guest', userId: null, surface: 'public', openedAt: at }), worker));
    // A flood of page loads at once: the opening budget, no more (the guests above are inside it).
    await spread(OPEN_ROWS_PER_MINUTE + 60, (worker) => recordFact({
      name: 'artifact_opened', artifactId: 'raced-b', version: 1, openingId: randomUUID(), surface: 'public', viewer: 'guest',
    }, null, at, worker));
    const rows = Number((await pool.query("SELECT count(*)::int AS n FROM artifact_facts WHERE artifact_id = 'raced-b' AND action = 'open'")).rows[0].n);
    return { verified: person.filter(Boolean).length, guests: guests.filter(Boolean).length, rows };
  } finally {
    await Promise.all(workers.map((worker) => worker.end()));
  }
}

async function scenarios(pool: Pool, workers: { url: string } | null = null) {
  await pool.query(`
    INSERT INTO users (id, uuid, is_guest, updated_at)
    VALUES ('maker', 'maker-uuid', false, now()), ('reader', 'reader-uuid', false, now()),
           ('visitor', 'visitor-uuid', false, now()), ('guest', 'guest-uuid', true, now());
    INSERT INTO artifacts (id, owner_id, maker_bot_id, maker_name, title, kind, open_scope, latest_version, updated_at)
    VALUES ('app', 'maker', 'builder', 'Builder', 'Sample', 'app', 'link', 2, now()),
           ('other', 'maker', 'builder', 'Builder', 'Example', 'page', 'link', 1, now());
    INSERT INTO artifact_versions (id, artifact_id, number, file_key, size_bytes)
    VALUES ('one', 'app', 1, 'first', 10), ('two', 'app', 2, 'second', 20), ('else', 'other', 1, 'third', 30);
  `);
  const stamp = async () => (await pool.query('SELECT last_verified_non_owner_render_at AS at FROM artifact_renders WHERE artifact_id = $1', ['app'])).rows[0]?.at ?? null;
  const withoutData = await stamp();
  await recordArtifact({ name: 'artifact_sharing_changed', ...app, from_scope: 'chat', to_scope: 'link', from_change: 'openers', to_change: 'owner', by_owner: true }, 'maker', openedAt);
  await recordArtifact({ name: 'artifact_unpublished', ...app, version: 2 }, 'maker', openedAt);
  await recordArtifact({ name: 'artifact_copy_completed', ...app, artifactId: 'copy', sourceId: app.artifactId, source_version: 2 }, 'reader', openedAt);
  await recordArtifact({ name: 'artifact_copy_completed', ...app, artifactId: 'legacy', sourceId: app.artifactId }, 'reader', openedAt);
  await recordArtifact({ name: 'artifact_preview', ...app }, null, openedAt);
  await recordArtifact({ name: 'artifact_open_refused', reason: 'not_found' }, null, openedAt);
  const actions = (await pool.query('SELECT * FROM artifact_facts ORDER BY action, artifact_id')).rows;

  await pool.query("UPDATE artifacts SET expires_at = CURRENT_TIMESTAMP - INTERVAL '1 day' WHERE id = 'app'");
  const expired = await acceptRender(opening());
  await pool.query("UPDATE artifacts SET expires_at = NULL WHERE id = 'app'");
  const excluded = {
    expired,
    owner: await acceptRender(opening({ viewer: 'owner' })),
    ownerAsReader: await acceptRender(opening({ userId: 'maker' })),
    reviewer: await acceptRender(opening({ viewer: 'reviewer' })),
    brick: await acceptRender(opening({ viewer: 'brick' })),
    guestAccount: await acceptRender(opening({ userId: 'guest' })),
    unknownAccount: await acceptRender(opening({ userId: 'missing' })),
    guestWithId: await acceptRender(opening({ viewer: 'guest' })),
    personWithoutId: await acceptRender(opening({ userId: null })),
    missingVersion: await acceptRender(opening({ version: 3 })),
    missingApp: await acceptRender(opening({ artifactId: 'missing' })),
  };

  const guest = opening({ viewer: 'guest', userId: null, surface: 'public' });
  await recordOpen({ ...guest, userId: 'must-be-discarded' });
  const brick = opening({ viewer: 'brick', userId: 'must-be-discarded' });
  await recordOpen(brick);
  const apart = (await pool.query('SELECT viewer, user_id FROM artifact_facts WHERE action = $1 ORDER BY viewer', ['open'])).rows;
  const anonymous = [await acceptRender(guest), await acceptRender(guest)];
  const guestFact = (await pool.query('SELECT * FROM artifact_facts WHERE id = $1', [guest.openingId])).rows[0];
  const guestClock = (await pool.query('SELECT * FROM artifact_renders')).rowCount;
  const current = opening();
  await recordOpen(current);
  const mismatches = {
    app: await acceptRender({ ...current, artifactId: 'other' }),
    version: await acceptRender({ ...current, version: 2 }),
    account: await acceptRender({ ...current, userId: 'visitor' }),
    surface: await acceptRender({ ...current, surface: 'public' }),
    openedAt: await acceptRender({ ...current, openedAt: openedAt + 1 }),
  };
  const before = await stamp();
  const accepted = await Promise.all([acceptRender(current), acceptRender(current)]);
  const after = await stamp();
  const retry = await acceptRender(current);
  const afterRetry = await stamp();
  await pool.query("UPDATE artifact_facts SET verified_rendered_at = verified_rendered_at - interval '1 day' WHERE id = $1", [current.openingId]);
  const early = opening({ surface: 'public', openedAt: openedAt + 86_400_000 });
  const beforeWrite = await acceptRender(early);
  await recordOpen(early);
  await recordOpen(early);
  const perVersion = () => pool.query(`
    SELECT version, count(*)::int AS renders, count(DISTINCT user_id)::int AS people, count(DISTINCT verified_rendered_at::date)::int AS days
    FROM artifact_facts WHERE artifact_id = 'app' AND verified_rendered_at IS NOT NULL GROUP BY version ORDER BY version`);
  const firstOnly = (await perVersion()).rows;
  await pool.query("UPDATE artifact_renders SET last_verified_non_owner_render_at = '9999-01-01' WHERE artifact_id = 'app'");
  const anotherVersion = await acceptRender(opening({ version: 2, userId: 'visitor' }));
  const both = (await perVersion()).rows;
  const retained = (await pool.query("SELECT last_verified_non_owner_render_at = '9999-01-01' AS kept FROM artifact_renders WHERE artifact_id = 'app'")).rows[0]?.kept;

  const route = await routeProof(pool);

  const limits = await volumeLimits(pool, workers);

  // A failure in either half of the write can never leave the other committed.
  await pool.query('DROP TABLE artifact_renders');
  const unavailable = await acceptRender(opening());
  const afterFailure = (await perVersion()).rows;
  await pool.query('DROP TABLE artifact_facts');
  await recordArtifact({ name: 'artifact_published', ...app }, 'maker', openedAt);

  return { limits, route, apart, guestClock, withoutData, actions, excluded, anonymous, guestFact, mismatches, before, accepted, after, retry, afterRetry, beforeWrite, firstOnly, anotherVersion, both, retained, unavailable, afterFailure };
}

export type FactReport = Awaited<ReturnType<typeof scenarios>>;

async function main() {
  delete process.env.POSTHOG_API_KEY;
  const database = await startTestDatabase();
  try {
    process.env.DATABASE_URL = database.url;
    await recordArtifact({ name: 'artifact_published', ...app }, 'maker', openedAt);
    if (!shared.artifactFactsPool) throw new Error('No facts connection');
    console.log(JSON.stringify(await scenarios(shared.artifactFactsPool, database.kind === 'postgres' ? { url: database.url } : null)));
  } finally {
    await shared.prisma?.$disconnect();
    await shared.artifactFactsPool?.end();
    await database.stop();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
