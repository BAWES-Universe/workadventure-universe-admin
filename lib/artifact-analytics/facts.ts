import { randomUUID } from 'node:crypto';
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
const DEADLINE_MS = 10_000;
const shared = globalThis as typeof globalThis & { artifactFactsPool?: Pool };

async function write(sql: string, values: unknown[]): Promise<boolean> {
  try {
    if (!process.env.DATABASE_URL) return false;
    const pool = shared.artifactFactsPool ??= new Pool({
      connectionString: process.env.DATABASE_URL,
      max: 1,
      connectionTimeoutMillis: DEADLINE_MS,
      query_timeout: DEADLINE_MS,
      statement_timeout: DEADLINE_MS,
      allowExitOnIdle: true,
    }).on('error', () => {
      // pg removes disconnected idle clients. Never forward driver errors, which can contain private values.
    });
    if (pool.waitingCount + pool.totalCount - pool.idleCount >= MAX_PENDING) return false;
    return (await pool.query(sql, values)).rowCount === 1;
  } catch {
    // No retry or fallback onto Orbit's request pool, even on an older database during a rollout.
    return false;
  }
}

/** Called after the response. The viewer is always the Orbit account, never a guest identifier or a Brick id. */
export async function recordFact(event: ArtifactEvent, userId: string | null, occurredAt: number): Promise<void> {
  if (!('artifactId' in event)) return;
  const at = new Date(occurredAt).toISOString();
  const base = [event.artifactId, event.version, userId, at];
  switch (event.name) {
    case 'artifact_opened': {
      const person = event.viewer === 'guest' || event.viewer === 'brick' ? null : userId;
      await write(
        `INSERT INTO artifact_facts (id, action, artifact_id, version, user_id, occurred_at, surface, viewer)
           VALUES ($1, 'open', $2, $3, $4, $5, $6, $7) ON CONFLICT (id) DO NOTHING`,
        [event.openingId, event.artifactId, event.version, person, at, event.surface, event.viewer],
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
        [randomUUID(), ...base, event.sourceId, event.source_version ?? null],
      );
  }
}

/**
 * Only for an opening verified by the host endpoint. Its signed data can arrive before the background open insert.
 * Both use the same primary key. Only the first matching receipt can fill an empty render time. The same statement
 * checks the live version and account, and moves the per-App time forward only for a signed-in non-owner.
 */
export async function acceptRender(opening: Opening): Promise<boolean> {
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
    [opening.openingId, opening.artifactId, opening.version, opening.userId, new Date(opening.openedAt).toISOString(), opening.surface, opening.viewer],
  );
}
