import { z } from 'zod';
import { ARTIFACT_KINDS, CHANGE_SCOPES, OPEN_SCOPES } from '@/lib/artifacts';
import { artifactHash, personHash } from './identity';
import { enqueueExport } from './transport';

const version = z.int().positive();
const app = { artifactId: z.string().min(1), version };
const opening = {
  ...app,
  openingId: z.uuid(),
  surface: z.enum(['game', 'public']),
  viewer: z.enum(['owner', 'person', 'guest', 'brick']),
};

/** Every property is a scalar with a closed set of values, a number, or an id. Zod strips unlisted input keys. */
export const artifactEventSchema = z.discriminatedUnion('name', [
  z.object({ name: z.literal('discover_activity'), ...app, kind: z.enum(['artifact', 'brick_template']), action: z.enum(['impression', 'open', 'star', 'made']) }),
  z.object({ name: z.literal('artifact_made'), ...app, kind: z.enum(ARTIFACT_KINDS), made_by: z.enum(['brick', 'person', 'copy']), scope: z.enum(OPEN_SCOPES) }),
  z.object({ name: z.literal('artifact_version'), ...app }),
  z.object({ name: z.literal('artifact_opened'), ...opening }),
  z.object({ name: z.literal('artifact_rendered'), ...opening }),
  z.object({ name: z.literal('artifact_preview'), ...app }),
  z.object({ name: z.literal('artifact_open_refused'), reason: z.enum(['not_found', 'kept_private', 'version_not_found', 'other']) }),
  z.object({
    name: z.literal('artifact_sharing_changed'), ...app,
    from_scope: z.enum(OPEN_SCOPES), to_scope: z.enum(OPEN_SCOPES),
    from_change: z.enum(CHANGE_SCOPES), to_change: z.enum(CHANGE_SCOPES),
    by_owner: z.boolean(),
  }),
  z.object({ name: z.literal('artifact_published'), ...app }),
  z.object({ name: z.literal('artifact_unpublished'), ...app }),
  z.object({ name: z.literal('artifact_copy_completed'), ...app, sourceId: z.string().min(1), source_version: version.optional() }),
  z.object({ name: z.literal('artifact_restored'), ...app, from_version: version }),
]);
export type ArtifactEvent = z.infer<typeof artifactEventSchema>;

function fields({ name: event, ...input }: ArtifactEvent) {
  if ('reason' in input) return { event, properties: { reason: input.reason } };
  const { artifactId, ...details } = input;
  const artifact_hash = artifactHash(artifactId);
  if ('sourceId' in details) {
    const { sourceId, ...copy } = details;
    return { event, properties: { artifact_hash, ...copy, source_hash: artifactHash(sourceId) } };
  }
  if ('openingId' in details) {
    const { openingId, ...view } = details;
    return { event, properties: { artifact_hash, ...view, opening_id: openingId } };
  }
  return { event, properties: { artifact_hash, ...details } };
}

// PostHog's single-event capture endpoint and regional ingest hosts.
// https://github.com/PostHog/posthog.com/blob/master/contents/docs/api/capture.mdx#single-event
// The key and the person's digest travel in the body, so only https is ever used. Anything else sends nothing, never a fallback host.
export function postHogIngestHost(): string {
  const configured = process.env.POSTHOG_HOST?.trim() || process.env.POSTHOG_URL?.trim() || 'https://eu.i.posthog.com';
  return configured.replace(/\/+$/, '').replace(/^https:\/\/(eu|us)\.posthog\.com$/, 'https://$1.i.posthog.com');
}

function endpoint(): string | null {
  const host = postHogIngestHost();
  try {
    if (new URL(host).protocol !== 'https:') return null;
  } catch {
    return null;
  }
  return `${host}/i/v0/e/`;
}

function send(url: string, body: string): void {
  enqueueExport(async (signal) => {
    const response = await fetch(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body,
      cache: 'no-store', redirect: 'error', signal,
    });
    await response.body?.cancel();
  });
}

/**
 * After the action is decided. userId is User.id from Orbit, never a game identifier, email or guest id. It never leaves Orbit:
 * PostHog gets personHash(userId). optedOut (Do Not Track or Global Privacy Control on the request) sends nothing at all.
 */
export function captureArtifact(event: ArtifactEvent, userId: string | null, occurredAt: number = Date.now(), optedOut = false): void {
  try {
    if (optedOut) return;
    const key = process.env.POSTHOG_API_KEY?.trim();
    if (!key) return;
    const parsed = artifactEventSchema.safeParse(event);
    if (!parsed.success) return;
    const input = parsed.data;
    const anonymous = input.name === 'artifact_preview' || input.name === 'artifact_open_refused'
      || ('viewer' in input && (input.viewer === 'guest' || input.viewer === 'brick'));
    const person = anonymous || userId === null ? null : z.uuid().parse(userId);
    const distinctId = person === null ? 'guest' : personHash(person);
    if ('artifactId' in input && (input.artifactId === person
      || ('sourceId' in input && input.sourceId === person)
      || ('openingId' in input && input.openingId === input.artifactId))) return;
    const url = endpoint();
    if (!url) return;
    const capture = fields(input);
    send(url, JSON.stringify({
      api_key: key,
      event: capture.event,
      distinct_id: distinctId,
      timestamp: new Date(occurredAt).toISOString(),
      properties: { ...capture.properties, $geoip_disable: true, $process_person_profile: false },
    }));
  } catch {
    // Bad input, missing encryption key or failed scheduling. Never fall back to a raw id.
  }
}
