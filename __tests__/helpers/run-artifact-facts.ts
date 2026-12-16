// Run the same SQL as production, with every migration applied to disposable, local Postgres (PGlite).
// PGlite loads modules dynamically, so Jest starts this file as a separate process.
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { NextRequest } from 'next/server';
import { acceptRender, type Opening } from '@/lib/artifact-analytics/facts';
import { recordArtifact } from '@/lib/artifact-analytics/record';
import { startTestDatabase } from './credit-books-db';

const shared = globalThis as typeof globalThis & { artifactFactsPool?: Pool; prisma?: PrismaClient };
const app = { artifactId: 'app', version: 1 };
const openedAt = Date.parse('2026-12-01T10:00:00Z');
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

async function scenarios(pool: Pool) {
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

  // A failure in either half of the write can never leave the other committed.
  await pool.query('DROP TABLE artifact_renders');
  const unavailable = await acceptRender(opening());
  const afterFailure = (await perVersion()).rows;
  await pool.query('DROP TABLE artifact_facts');
  await recordArtifact({ name: 'artifact_published', ...app }, 'maker', openedAt);

  return { route, apart, guestClock, withoutData, actions, excluded, anonymous, guestFact, mismatches, before, accepted, after, retry, afterRetry, beforeWrite, firstOnly, anotherVersion, both, retained, unavailable, afterFailure };
}

export type FactReport = Awaited<ReturnType<typeof scenarios>>;

async function main() {
  delete process.env.CREDIT_BOOKS_PG;
  delete process.env.POSTHOG_API_KEY;
  const database = await startTestDatabase();
  try {
    process.env.DATABASE_URL = database.url;
    await recordArtifact({ name: 'artifact_published', ...app }, 'maker', openedAt);
    if (!shared.artifactFactsPool) throw new Error('No facts connection');
    console.log(JSON.stringify(await scenarios(shared.artifactFactsPool)));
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
