import { inTeam, teamPart } from '@/lib/brick-team-access';
import { canRunTeam } from '@/lib/brick-team-posts';
import { endTeamSignIn } from '@/lib/brick-team-signins';
import { getAdapter } from '@/lib/app-adapter';
import { runTeamAction } from '@/lib/brick-team-provider';
import { resolveOnApp } from '@/lib/provider-apps/resolve';

/** A single claimed revision. Nothing supplied by a model can choose a personal account or a tool. */
export interface TeamDelivery {
  botId: string;
  appId: string;
  key: string;
  signerId: string;
  generation: number;
  postId: string;
  revision: number;
  plannerId: string;
  userUuid: string;
  text: string;
  imageEventId: string | null;
  roomId: string | null;
  imageUrl: string | null;
  idempotencyKey: string;
}

export type TeamDeliveryResult = 'sent' | 'failed' | 'paused';

/** Game resolves only the exact shared image in the approved team room at delivery time. */
async function picture(job: TeamDelivery) {
  const token = process.env.BOT_SERVICE_TOKEN;
  if (!token || !job.imageEventId || !job.roomId) return null;
  const endpoint = new URL('/api/bots/' + encodeURIComponent(job.botId) + '/team-chat/post-image',
    process.env.BOT_SERVER_URL || 'http://bot-server:3001');
  const response = await fetch(endpoint, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-bot-service-token': token },
    body: JSON.stringify({ userUuid: job.userUuid, postId: job.postId, revision: job.revision, imageEventId: job.imageEventId }),
    redirect: 'error', signal: AbortSignal.timeout(35_000),
  });
  if (!response.ok) return null;
  const { url } = await response.json();
  if (typeof url !== 'string') return null;
  const media = new URL(url);
  return media.protocol === 'https:' && !media.username && !media.password ? media.href : null;
}

/** Check the recorded revision, signer and planner again after asynchronous steps. */
async function current(job: TeamDelivery, action: 'read' | 'expire' | 'publish' = 'read') {
  return inTeam(job.botId, { userId: job.plannerId, service: true, roomId: job.roomId ?? undefined }, async (tx) => {
    const post = await tx.brickTeamPost.findFirst({
      where: {
        id: job.postId, botId: job.botId, appId: job.appId, revision: job.revision, status: 'sending', publishingAt: null,
        text: job.text, imageEventId: job.imageEventId, roomId: job.roomId, generation: job.generation,
        plannerId: job.plannerId, planner: { uuid: job.userUuid },
      },
      include: { app: { include: { signIn: true } } },
    });
    if (!post || !post.approvedAt || !await canRunTeam(tx, job.botId, post.approverId)) return null;
    const { app } = post;
    if (app.post === 'off' || (post.automatic && app.post !== 'rightAway') || app.key !== job.key ||
        app.signerId !== job.signerId || app.generation !== job.generation || app.account !== post.account ||
        !app.signIn?.confirmedAt || app.signIn.startedById !== app.signerId) return null;
    const part = await teamPart(tx, job.botId, app.signerId);
    if (action === 'expire' || (part !== 'holder' && part !== 'runs')) {
      await endTeamSignIn(tx, app);
      return null;
    }
    if (action === 'publish') {
      const sealed = await tx.brickTeamPost.updateMany({
        where: { id: job.postId, revision: job.revision, status: 'sending', publishingAt: null },
        data: { publishingAt: new Date() },
      });
      if (sealed.count !== 1) return null;
    }
    return app.signIn;
  });
}

/** Only the provider-specific photo and publish operations are reachable from a post. */
export async function deliverTeamPost(job: TeamDelivery): Promise<TeamDeliveryResult> {
  const adapter = getAdapter();
  if (!adapter || job.key !== 'instagram' || !job.imageEventId || !job.roomId) return 'paused';
  try {
    const account = await current(job);
    if (!account?.externalId || (await resolveOnApp(job.key))?.connect !== 'signIn') return 'paused';
    const status = await adapter.connectionStatus({ providerAccountId: account.providerAccountId });
    if (status !== 'active') {
      if (status === 'failed') await current(job, 'expire');
      return 'paused';
    }
    const url = await picture(job);
    if (!url || !await current(job)) return 'paused';
    const context = { botId: job.botId, ownerId: job.plannerId, account, toolkit: job.key };
    const container = await runTeamAction(context, job.idempotencyKey + ':image', 'INSTAGRAM_POST_IG_USER_MEDIA', {
      ig_user_id: account.externalId, image_url: url, caption: job.text,
    });
    if (!container?.id) return 'failed';
    if (!await current(job)) return 'paused';
    const published = await runTeamAction(context, job.idempotencyKey + ':publish', 'INSTAGRAM_POST_IG_USER_MEDIA_PUBLISH', {
      ig_user_id: account.externalId, creation_id: container.id,
    }, async () => !!await current(job, 'publish'));
    return published?.id ? 'sent' : 'failed';
  } catch {
    // A lost response may have been a successful send. Never replay the public action.
    return 'failed';
  }
}
