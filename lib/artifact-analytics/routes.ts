import { randomUUID } from 'node:crypto';
import type { NextRequest } from 'next/server';
import type { z } from 'zod';
import { artifactRoute, type ArtifactCaller } from '@/lib/artifact-http';
import type { ArtifactView, Person } from '@/lib/artifact-service';
import { ArtifactError, ARTIFACT_KINDS, CHANGE_SCOPES, isOneOf, OPEN_SCOPES, type MediaUpload } from '@/lib/artifacts';
import { isBotIdentifier } from '@/lib/bot-visitor';
import { prisma } from '@/lib/db';
import type { ArtifactEvent } from './events';
import { checks, type Observation } from './observation';
import { issueGameRender } from './render';
import { afterAction, recordArtifact, serverOptedOut } from './record';
import { onDiscoverNow } from './facts';

type Action = 'make' | 'change' | 'read' | 'open' | 'share' | 'publish' | 'unpublish' | 'copy' | 'restore';
type Answer = { renderToken?: string; artifact: ArtifactView; version?: { number: number }; you?: { owner: boolean } };
type Input = { viewer?: { person: Person; chat?: unknown }; version?: number | null; number?: number };

function schedule(events: ArtifactEvent[], userId: string | null, at: number, doNotTrack: boolean, made?: { artifactId: string; number: number }, fromChat = false, listedNow?: Promise<boolean | undefined>): void {
  if (!events.length) return;
  afterAction(async () => {
    // Creation does not have a prior access check. Read only the Orbit id recorded on this exact version.
    if (made) {
      const row = await prisma.artifactVersion.findUnique({ where: { artifactId_number: made }, select: { askedById: true } });
      userId = row?.askedById ?? null;
    }
    const listed = await listedNow;
    for (const event of events) {
      if (fromChat || listed !== undefined) await recordArtifact(event, userId, at, doNotTrack, fromChat, listed);
      else await recordArtifact(event, userId, at, doNotTrack);
    }
  });
}

function refused(error: unknown, doNotTrack: boolean) {
  if (!(error instanceof ArtifactError) || error.status !== 404) return;
  const reason = error.code === 'not_found' || error.code === 'kept_private' || error.code === 'version_not_found' ? error.code : 'other';
  schedule([{ name: 'artifact_open_refused', reason }], null, Date.now(), doNotTrack);
}

function measured(action: Action, input: Input, result: Answer, { id, before, committed, optedOut: doNotTrack = false }: Observation): Answer {
  const at = Date.now();
  const a = result.artifact;
  const app = { artifactId: a.id, version: result.version?.number ?? a.version };
  const userId = before?.userId ?? null;
  const events: ArtifactEvent[] = [];
  if (action === 'open' || action === 'read') {
    const brick = action === 'read' || isBotIdentifier(input.viewer?.person.identifier);
    const viewer = brick ? 'brick' : result.you?.owner ? 'owner' : userId ? 'person' : 'guest';
    const openingId = randomUUID();
    // The game names the chat when the window was opened from one: that opening never adds to a public number.
    const fromChat = !!input.viewer?.chat;
    // Only a member's opening outside a chat can ever be counted
    const listed = viewer === 'person' && !fromChat ? onDiscoverNow(app.artifactId) : undefined;
    schedule([{ name: 'artifact_opened', ...app, openingId, viewer, surface: 'game' }], brick ? null : userId, at, doNotTrack, undefined, fromChat, listed);
    if (action === 'open' && input.viewer && !brick && result.you && before) {
      const renderToken = issueGameRender({ ...app, openingId, openedAt: at, person: input.viewer.person, owner: result.you.owner, userId });
      if (renderToken) return { ...result, renderToken };
    }
    return result;
  }

  if (action === 'make' || action === 'copy' || (action === 'change' && a.id !== id)) {
    const copy = action !== 'make';
    if (isOneOf(ARTIFACT_KINDS, a.kind) && isOneOf(OPEN_SCOPES, a.openScope)) {
      events.push({ name: 'artifact_made', ...app, made_by: copy ? 'copy' : 'brick', kind: a.kind, scope: a.openScope });
    }
    if (copy && a.copiedFromId === id) {
      // A visitor can copy a pinned version even while the owner has a newer draft.
      const pinned = action === 'copy' && !before?.owner && !before?.inChat && before?.publishedVersion;
      const source = input.version ?? (pinned || before?.latestVersion);
      events.push({ name: 'artifact_copy_completed', ...app, sourceId: id, source_version: source });
    }
  } else if (action === 'change' || action === 'restore') {
    events.push({ name: 'artifact_version', ...app });
    if (action === 'restore' && input.number) events.push({ name: 'artifact_restored', ...app, from_version: input.number });
  } else if (action === 'share' && committed?.kind === 'share') {
    const { fromScope, toScope, fromChange, toChange, version } = committed;
    if ((fromScope !== toScope || fromChange !== toChange) &&
        isOneOf(OPEN_SCOPES, fromScope) && isOneOf(OPEN_SCOPES, toScope) && isOneOf(CHANGE_SCOPES, fromChange) && isOneOf(CHANGE_SCOPES, toChange)) {
      events.push({ name: 'artifact_sharing_changed', artifactId: a.id, version, from_scope: fromScope, to_scope: toScope,
        from_change: fromChange, to_change: toChange, by_owner: before?.owner ?? true });
    }
  } else if (action === 'publish' && committed?.kind === 'publish') {
    events.push({ name: 'artifact_published', artifactId: a.id, version: committed.version });
  } else if (action === 'unpublish' && committed?.kind === 'unpublish') {
    events.push({ name: 'artifact_unpublished', artifactId: a.id, version: committed.version });
  }
  schedule(events, userId, at, doNotTrack, action === 'make' ? { artifactId: a.id, number: app.version } : undefined);
  return result;
}

/** Keep the existing authentication, validation, upload limits, errors and response serialization in artifactRoute. */
export function measuredRoute<B extends z.ZodType>(
  action: Action,
  name: string,
  caller: ArtifactCaller,
  schema: B,
  run: (input: z.infer<B>, params: Record<string, string>, media: MediaUpload[], headers: Headers) => Promise<Answer>,
  options: { media?: boolean } = {},
) {
  return (request: NextRequest, context?: { params?: Promise<Record<string, string>> }) => {
    const intent = request.headers.get('x-artifact-intent');
    return artifactRoute(name, caller, schema, async (input, params, media, headers) => {
      // Polling, list lookups, renewals and retries are not openings.
      if (action === 'open' && intent !== 'window') return run(input, params, media, headers);
      // These routes are called by servers only, so the browser's choice is what the server says it saw.
      const observation: Observation = { id: params.id, optedOut: serverOptedOut(request.headers) };
      let result: Answer;
      try {
        result = await checks.run(observation, () => run(input, params, media, headers));
      } catch (error) {
        if (action === 'open' || action === 'read') refused(error, observation.optedOut === true);
        throw error;
      }
      try {
        return measured(action, input as Input, result, observation);
      } catch {
        return result;
      }
    }, options)(request, context);
  };
}
