import { createHash, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import type { ArtifactEvent } from './events';

export interface Opening {
  openingId: string;
  artifactId: string;
  version: number;
  surface: 'game' | 'public';
  viewer: 'person' | 'guest' | 'owner' | 'brick' | 'reviewer';
  userId: string | null;
  openedAt: number;
}

// OpenTelemetry's log processor queue and exporter deadline. Serial, independent of both the request pool
// and PostHog. The driver bounds the wait for its one connection and the work on either side of the socket.
// https://github.com/open-telemetry/opentelemetry-specification/blob/main/specification/logs/sdk.md#batching-processor
// https://github.com/open-telemetry/opentelemetry-specification/blob/main/specification/protocol/exporter.md#configuration-options
const MAX_PENDING = 2048;

// Volume limits. Opening a page (/a/:id, or a window in the game) is something anyone can script, so what it can write is bounded, in the
// database, so every Orbit process shares the one budget. These bound rows; they are not rate limits on the page, which always opens.
//  - OPEN_ROWS_PER_MINUTE: rows of each kind (page openings, Discover impressions, Discover openings, saves: counted separately, each with its own
//    budget), per App version, in each clock (UTC) minute. The surplus is simply not stored (PostHog still counts a surplus opening, impression or
//    Discover opening, but not a surplus save: a save is exported only when recordSave stored a new fact).
//    It is a bucket, not a sliding window, so a late-committing write cannot make a 121st row in its minute; across a boundary up to twice the
//    number of one kind can be stored in a short interval (documented in docs/analytics/artifacts.md; change both together).
//  - ANONYMOUS_RENDERS_PER_MINUTE: guest renders, per App version, in any one minute. A guest has no identity to limit, so the App is the key.
//  - One verified render per account per App version per hour: more of them from the same account says nothing new about
//    how many different people saw the App, and each one would move the App's "last verified render" time.
//  - RETENTION: an opening that never rendered can never become evidence (its receipt lives 10 minutes), so it is deleted after RETENTION_DAYS.
export const OPEN_ROWS_PER_MINUTE = 120;
export const ANONYMOUS_RENDERS_PER_MINUTE = 60;
export const RETENTION_DAYS = 30;
const SWEEP_EVERY_MS = 60 * 60_000;
const SWEEP_BATCH = 1000;
const SWEEP_MAX_BATCHES = 20;
let nextSweepAt = 0;
const DEADLINE_MS = 10_000;
const shared = globalThis as typeof globalThis & { artifactFactsPool?: Pool };

async function write(sql: string, values: unknown[], lockKey?: string, via?: Pool): Promise<boolean> {
  return (await run(sql, values, lockKey, via)) === 1;
}

/**
 * lockKey makes a quota check and the write that spends it one step across every Orbit worker: both run in one transaction that first takes
 * a transaction-level advisory lock on the key. A check and a write in one statement are not enough at READ COMMITTED, because two workers
 * each read before either one's insert is visible. Writes with no quota need no key. via is only for tests that stand in for other workers.
 */
async function run(sql: string, values: unknown[], lockKey?: string, via?: Pool): Promise<number | null> {
  try {
    if (!process.env.DATABASE_URL && !via) return null;
    const pool = via ?? (shared.artifactFactsPool ??= new Pool({
      connectionString: process.env.DATABASE_URL,
      max: 1,
      connectionTimeoutMillis: DEADLINE_MS,
      query_timeout: DEADLINE_MS,
      statement_timeout: DEADLINE_MS,
      allowExitOnIdle: true,
    }).on('error', () => {
      // pg removes disconnected idle clients. Never forward driver errors, which can contain private values.
    }));
    if (pool.waitingCount + pool.totalCount - pool.idleCount >= MAX_PENDING) return null;
    if (lockKey === undefined) return (await pool.query(sql, values)).rowCount;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [lockKey]);
      const { rowCount } = await client.query(sql, values);
      await client.query('COMMIT');
      return rowCount;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  } catch {
    // No retry or fallback onto Orbit's request pool, even on an older database during a rollout.
    return null;
  }
}

// Whether an opening may count its person in Discover (lib/discover-counts): the page is on Discover at that moment.
const onDiscover = (artifact: string) => `EXISTS (SELECT 1 FROM discover_items i JOIN discover_listings l ON l.item_id = i.id
  WHERE i.artifact_id = ${artifact} AND i.on_discover AND l.state = 'on_discover' AND l.listed_at IS NOT NULL)`;

/**
 * Whether the page is on Discover now, asked as the page is opened: the fact is written after the answer has gone, and the
 * maker may have changed it by then. Starts at once and never delays or fails the opening; undefined when it can't be read.
 */
export function onDiscoverNow(artifactId: string): Promise<boolean | undefined> {
  // run never throws; null is "could not ask"
  return run(`SELECT 1 WHERE ${onDiscover('$1')}`, [artifactId]).then((rows) => (rows === null ? undefined : rows === 1));
}

// One lock per App version: every quota below is per App version (or narrower), so one key covers them all.
const lockOf = (artifactId: string, version: number) => `artifact-facts:${artifactId}:${version}`;

/**
 * Deletes openings that never rendered and are older than RETENTION_DAYS, a bounded number per call. Rendered openings, shares, publications
 * and copies are the record and are kept. Returns how many were deleted.
 */
export async function sweepFacts(): Promise<number> {
  let deleted = 0;
  for (let batch = 0; batch < SWEEP_MAX_BATCHES; batch++) {
    const count = await run(
      `DELETE FROM artifact_facts WHERE id IN (
         SELECT id FROM artifact_facts
         WHERE action IN ('open', 'impression', 'template_impression', 'discover_open', 'template_open')
           AND verified_rendered_at IS NULL AND anonymous_rendered_at IS NULL
           AND occurred_at < (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') - make_interval(days => $1::int)
         ORDER BY occurred_at LIMIT $2::int)`,
      [RETENTION_DAYS, SWEEP_BATCH],
    );
    if (!count) break;
    deleted += count;
    if (count < SWEEP_BATCH) break;
  }
  return deleted;
}

/**
 * Erasure for one person: every fact that names their Orbit account. Account deletion must call this (and ask PostHog to delete the person
 * whose distinct_id is personHash(userId)). Rows are deleted, not blanked: a verified render without its account is no longer a verified render.
 * Returns how many facts were deleted, or null when the database could not be reached, so a caller can retry.
 */
export async function eraseFactsOfPerson(userId: string): Promise<number | null> {
  return run('DELETE FROM artifact_facts WHERE user_id = $1', [userId]);
}

function sweepSometimes(): void {
  const now = Date.now();
  if (now < nextSweepAt) return;
  nextSweepAt = now + SWEEP_EVERY_MS;
  void sweepFacts().catch(() => undefined);
}

/** The same member's save of the same App version is the same fact: a key derived from them, shaped like the ids made elsewhere. */
function saveFactId(action: string, artifactId: string, version: number, userId: string): string {
  const hex = createHash('sha256').update(['save', action, artifactId, version, userId].join('\0')).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * A member's save (a page or a template). Answers whether a NEW fact was stored: false for a save of a version they had saved before, one over
 * the minute's budget, or one the database could not take. A reversible save is something a member can undo and do again: the fact is one per
 * member and App version whatever the number of times they save it (the key is derived, so removing and saving again finds it), and a
 * minute's worth of them is bounded like openings are. Anything else that counts saves (the PostHog export) goes by this answer.
 */
export async function recordSave(event: ArtifactEvent, userId: string, occurredAt: number, via?: Pool): Promise<boolean> {
  if (event.name !== 'discover_activity' || event.action !== 'star') return false;
  const action = event.kind === 'brick_template' ? 'template_star' : 'star';
  const at = new Date(occurredAt).toISOString();
  return write(
    `INSERT INTO artifact_facts (id, action, artifact_id, version, user_id, occurred_at)
     SELECT $1::text, $2::text, $3::text, $4::int, $5::text, $6::timestamp
       WHERE (SELECT count(*) FROM artifact_facts
               WHERE artifact_id = $3 AND version = $4 AND action = $2
                 AND occurred_at >= date_trunc('minute', $6::timestamp) AND occurred_at < date_trunc('minute', $6::timestamp) + interval '1 minute') < $7::int
     ON CONFLICT (id) DO NOTHING`,
    [saveFactId(action, event.artifactId, event.version, userId), action, event.artifactId, event.version, userId, at, OPEN_ROWS_PER_MINUTE], lockOf(event.artifactId, event.version), via,
  );
}

/** Called after the response. The viewer is always the Orbit account, never a guest identifier or a Brick id. */
export async function recordFact(event: ArtifactEvent, userId: string | null, occurredAt: number, via?: Pool, fromChat = false, listed?: boolean): Promise<void> {
  if (!('artifactId' in event)) return;
  const at = new Date(occurredAt).toISOString();
  const base = [event.artifactId, event.version, userId, at];
  switch (event.name) {
    case 'discover_activity': {
      const template = event.kind === 'brick_template';
      if (event.action === 'made' && !template) return;
      // Completions are emitted only after successful server-side writes. Copies already have
      // their own source and version below. A tile selection never advances a render clock.
      if (event.action === 'star' || event.action === 'made') {
        if (!userId) return;
        const action = event.action === 'made' ? 'template_use' : template ? 'template_star' : 'star';
        if (action === 'template_use') {
          await write(
            `INSERT INTO artifact_facts (id, action, artifact_id, version, user_id, occurred_at)
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [randomUUID(), action, ...base], undefined, via,
          );
          return;
        }
        await recordSave(event, userId, occurredAt, via);
        return;
      }
      const action = event.action === 'open' ? (template ? 'template_open' : 'discover_open') : (template ? 'template_impression' : 'impression');
      sweepSometimes();
      await write(
        `INSERT INTO artifact_facts (id, action, artifact_id, version, user_id, occurred_at)
         SELECT $1::text, $6::text, $2::text, $3::int, $4::text, $5::timestamp
           WHERE (SELECT count(*) FROM artifact_facts
                   WHERE artifact_id = $2 AND version = $3 AND action = $6
                     AND occurred_at >= date_trunc('minute', $5::timestamp) AND occurred_at < date_trunc('minute', $5::timestamp) + interval '1 minute') < $7::int`,
        [randomUUID(), ...base, action, OPEN_ROWS_PER_MINUTE], lockOf(event.artifactId, event.version), via,
      );
      return;
    }
    case 'artifact_opened': {
      const person = event.viewer === 'guest' || event.viewer === 'brick' ? null : userId;
      sweepSometimes();
      // The receipt can have stored this opening first: it could not know about the chat, so that is filled in here.
      await write(
        `INSERT INTO artifact_facts AS f (id, action, artifact_id, version, user_id, occurred_at, surface, viewer, public_open)
           SELECT $1::text, 'open', $2::text, $3::int, $4::text, $5::timestamp, $6::text, $7::text, NOT $9::boolean AND COALESCE($10::boolean, ${onDiscover('$2')})
           WHERE (SELECT count(*) FROM artifact_facts
                  WHERE artifact_id = $2 AND version = $3 AND action = 'open'
                    AND occurred_at >= date_trunc('minute', $5::timestamp) AND occurred_at < date_trunc('minute', $5::timestamp) + interval '1 minute') < $8::int
           ON CONFLICT (id) DO UPDATE SET public_open = EXCLUDED.public_open WHERE f.action = 'open' AND f.public_open IS NULL`,
        [event.openingId, event.artifactId, event.version, person, at, event.surface, event.viewer, OPEN_ROWS_PER_MINUTE, fromChat, listed ?? null],
        lockOf(event.artifactId, event.version), via,
      );
      return;
    }
    case 'artifact_sharing_changed':
      await write(
        `INSERT INTO artifact_facts (id, action, artifact_id, version, user_id, occurred_at, from_scope, to_scope, from_change, to_change, by_owner)
           VALUES ($1, 'share', $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [randomUUID(), ...base, event.from_scope, event.to_scope, event.from_change, event.to_change, event.by_owner],
      );
      return;
    case 'artifact_published':
    case 'artifact_unpublished':
      await write(
        `INSERT INTO artifact_facts (id, action, artifact_id, version, user_id, occurred_at)
           VALUES ($1, $2, $3, $4, $5, $6)`,
        [randomUUID(), event.name === 'artifact_published' ? 'publish' : 'unpublish', ...base],
      );
      return;
    case 'artifact_copy_completed':
      await write(
        `INSERT INTO artifact_facts (id, action, artifact_id, version, user_id, occurred_at, source_id, source_version)
           VALUES ($1, 'copy', $2, $3, $4, $5, $6, $7)`,
        [randomUUID(), ...base, event.sourceId, event.source_version ?? null], undefined, via,
      );
  }
}

/**
 * Only for an opening verified by the host endpoint. Its signed data can arrive before the background open insert.
 * Both use the same primary key. Only the first matching receipt can fill an empty render time. The same statement
 * checks the live version and account, and moves the per-App time forward only for a signed-in non-owner.
 */
export async function acceptRender(opening: Opening, via?: Pool): Promise<boolean> {
  const guest = opening.viewer === 'guest' && opening.userId === null;
  if (!guest && !(opening.viewer === 'person' && opening.userId)) return false;
  return write(
    `WITH accepted AS (
       INSERT INTO artifact_facts AS f
         (id, action, artifact_id, version, user_id, occurred_at, surface, viewer, verified_rendered_at, anonymous_rendered_at)
       SELECT $1, 'open', a.id, v.number, $4::text, $5::timestamp, $6, $7,
              CASE WHEN $4::text IS NOT NULL THEN CURRENT_TIMESTAMP AT TIME ZONE 'UTC' END,
              CASE WHEN $4::text IS NULL THEN CURRENT_TIMESTAMP AT TIME ZONE 'UTC' END
       FROM artifacts a JOIN artifact_versions v ON v.artifact_id = a.id AND v.number = $3
       WHERE a.id = $2 AND (a.expires_at IS NULL OR a.expires_at > CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
         AND ($4::text IS NULL OR (
           a.owner_id IS DISTINCT FROM $4 AND EXISTS (SELECT 1 FROM users WHERE id = $4 AND NOT is_guest)
         ))
         -- A receipt lives 10 minutes, so a render in the last minute or hour belongs to an opening at most 11 or 70 minutes old.
         -- Searching only that part of the (artifact, version, time) index keeps this cheap however many rows the App has.
         -- A row this receipt creates (its opening was never stored) counts against the same opening budget as any other opening row.
         -- An opening row that exists is only updated, whatever the budget.
         AND (EXISTS (SELECT 1 FROM artifact_facts e WHERE e.id = $1) OR (
           SELECT count(*) FROM artifact_facts o
           WHERE o.artifact_id = $2 AND o.version = $3 AND o.action = 'open'
             AND o.occurred_at >= date_trunc('minute', $5::timestamp) AND o.occurred_at < date_trunc('minute', $5::timestamp) + interval '1 minute'
         ) < $9::int)
         AND ($4::text IS NOT NULL OR (
           SELECT count(*) FROM artifact_facts g
           WHERE g.artifact_id = $2 AND g.version = $3 AND g.occurred_at > CURRENT_TIMESTAMP AT TIME ZONE 'UTC' - interval '11 minutes'
             AND g.anonymous_rendered_at > CURRENT_TIMESTAMP AT TIME ZONE 'UTC' - interval '1 minute'
         ) < $8::int)
         AND ($4::text IS NULL OR NOT EXISTS (
           SELECT 1 FROM artifact_facts p
           WHERE p.artifact_id = $2 AND p.version = $3 AND p.user_id = $4
             AND p.occurred_at > CURRENT_TIMESTAMP AT TIME ZONE 'UTC' - interval '70 minutes'
             AND p.verified_rendered_at > CURRENT_TIMESTAMP AT TIME ZONE 'UTC' - interval '1 hour'
         ))
       ON CONFLICT (id) DO UPDATE SET
         verified_rendered_at = EXCLUDED.verified_rendered_at,
         anonymous_rendered_at = EXCLUDED.anonymous_rendered_at
       WHERE f.action = 'open' AND f.artifact_id = EXCLUDED.artifact_id AND f.version = EXCLUDED.version
         AND f.user_id IS NOT DISTINCT FROM EXCLUDED.user_id AND f.occurred_at = EXCLUDED.occurred_at
         AND f.surface = EXCLUDED.surface AND f.viewer = EXCLUDED.viewer
         AND f.verified_rendered_at IS NULL AND f.anonymous_rendered_at IS NULL
       RETURNING artifact_id, verified_rendered_at
     ), stamped AS (
       INSERT INTO artifact_renders AS r (artifact_id, last_verified_non_owner_render_at)
       SELECT artifact_id, verified_rendered_at FROM accepted WHERE verified_rendered_at IS NOT NULL
       ON CONFLICT (artifact_id) DO UPDATE SET last_verified_non_owner_render_at =
         GREATEST(r.last_verified_non_owner_render_at, EXCLUDED.last_verified_non_owner_render_at)
     )
     SELECT artifact_id FROM accepted`,
    [opening.openingId, opening.artifactId, opening.version, opening.userId, new Date(opening.openedAt).toISOString(), opening.surface, opening.viewer, ANONYMOUS_RENDERS_PER_MINUTE, OPEN_ROWS_PER_MINUTE],
    lockOf(opening.artifactId, opening.version), via,
  );
}
