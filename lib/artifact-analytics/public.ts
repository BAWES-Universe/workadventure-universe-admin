import { randomUUID } from 'node:crypto';
import { headers } from 'next/headers';
import { userAgentFromString } from 'next/server';
import { getSessionData } from '@/lib/auth-token';
import { isSessionId } from '@/lib/session-store';
import { isBotIdentifier } from '@/lib/bot-visitor';
import { prisma } from '@/lib/db';
import { afterAction, optedOut, recordArtifact } from './record';
import { onDiscoverNow } from './facts';
import { issuePublicRender } from './render';

type Outcome = number | 'gone' | 'broken';

// User agents are hints for separating link fetches, never proof of a render or an identity.
function source(request: Headers) {
  const agent = request.get('user-agent') ?? '';
  if (userAgentFromString(agent).isBot || /bot\b|crawler|spider|preview|unfurl|facebookexternal|meta-external|telegram|embedly|iMessage/i.test(agent)) return 'preview';
  if (
    request.has('next-router-prefetch') || request.has('next-router-segment-prefetch') || request.has('rsc') ||
    ['purpose', 'sec-purpose', 'x-purpose', 'x-moz'].some((key) => /prefetch|prerender|preload/i.test(request.get(key) ?? ''))
  ) return 'skip';

  const dest = request.get('sec-fetch-dest');
  const mode = request.get('sec-fetch-mode');
  if ((dest && dest !== 'document') || (mode && mode !== 'navigate')) return 'skip';
  return 'public';
}

// Public navigation normally has no session. Never take identity from a cookie, URL, name or client-supplied user ID.
async function publicViewer(artifactId: string, sessionId: string | null) {
  const guest = { viewer: 'guest', userId: null } as const;
  const session = sessionId && await getSessionData(sessionId);
  if (!session) return guest;
  const user = await prisma.user.findUnique({ where: { id: session.userId }, select: { id: true, uuid: true, isGuest: true } });
  if (!user) return guest;
  if (isBotIdentifier(user.uuid)) return { viewer: 'brick', userId: null } as const;
  if (user.isGuest) return guest;
  const app = await prisma.artifact.findUnique({ where: { id: artifactId }, select: { ownerId: true } });
  return { viewer: app?.ownerId === user.id ? 'owner' : 'person', userId: user.id } as const;
}

/** Only the page calls this, after deciding which view to return. Metadata can also load the App. */
export async function measurePublicPage(artifactId: string, outcome: Outcome) {
  try {
    const request = await headers();
    const kind = source(request);
    if (kind === 'skip') return;
    const authorization = request.get('authorization');
    const bearer = authorization?.startsWith('Bearer ') ? authorization.slice('Bearer '.length).trim() : '';
    const sessionId = isSessionId(bearer) ? bearer : null;
    const doNotTrack = optedOut(request);
    const openedAt = Date.now();
    const openingId = randomUUID();
    // Only a signed-in opening can ever be counted, so no one else's is asked about
    const listedNow = sessionId && typeof outcome === 'number' && kind !== 'preview' ? onDiscoverNow(artifactId) : undefined;
    afterAction(async () => {
      if (typeof outcome !== 'number') {
        await recordArtifact({ name: 'artifact_open_refused', reason: outcome === 'gone' ? 'not_found' : 'other' }, null, openedAt, doNotTrack);
      } else if (kind === 'preview') {
        await recordArtifact({ name: 'artifact_preview', artifactId, version: outcome }, null, openedAt, doNotTrack);
      } else {
        const { viewer, userId } = await publicViewer(artifactId, sessionId);
        const opened = { name: 'artifact_opened', surface: 'public', artifactId, version: outcome, viewer, openingId } as const;
        const listed = await listedNow;
        if (listed === undefined) await recordArtifact(opened, userId, openedAt, doNotTrack);
        else await recordArtifact(opened, userId, openedAt, doNotTrack, false, listed);
      }
    });
    // A client fetch, a preview and an unclassified request never receive a receipt to redeem.
    if (kind === 'public' && typeof outcome === 'number' && request.get('sec-fetch-dest') === 'document' && request.get('sec-fetch-mode') === 'navigate') {
      const renderToken = issuePublicRender({ artifactId, version: outcome, sessionId, openingId, openedAt });
      if (renderToken) return { renderToken, signedIn: sessionId !== null };
    }
  } catch {
    // No request context or no background work available. The same App still opens.
  }
}
