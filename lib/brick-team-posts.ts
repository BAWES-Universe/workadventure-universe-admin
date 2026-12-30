import type { BrickTeamApp, Prisma } from '@prisma/client';
import { z } from 'zod';
import { BrickPeopleError } from '@/lib/brick-members';
import { inTeam, teamPart, teamView, type TeamActor, type TeamContext } from '@/lib/brick-team-access';
import { anotherYes } from '@/lib/brick-team-post-state';

const id = z.string().min(1).max(256).refine((value) => !value.includes('\0'));
const card = { id, revision: z.number().int().positive() };
const content = {
  text: z.string().max(4000).refine((text) => text.trim().length > 0 && !/[\u0000\uD800-\uDFFF]/u.test(text)),
  scheduledAt: z.string().datetime({ offset: true }).nullish(),
  // A picture is the event people saw in this team room. Never accept a user-supplied download address.
  imageEventId: z.string().regex(/^\$[^\s\u0000]{1,254}$/).nullish(),
  imageUrl: z.null().optional(),
};
const action = z.union([
  z.object({ action: z.literal('draft'), requestId: id, appId: id, confirmed: z.boolean().optional(), ...content }).strict(),
  z.object({ action: z.literal('edit'), ...card, ...content }).strict(),
  z.object({ action: z.enum(['approve', 'stop', 'takeOver']), ...card }).strict(),
]);

type Tx = Prisma.TransactionClient;
type Draft = Extract<z.infer<typeof action>, { action: 'draft' }>;

export async function canRunTeam(tx: Tx, botId: string, userId: string | null) {
  const role = await teamPart(tx, botId, userId);
  return role === 'runs' || role === 'holder';
}

/** No connection tokens, private grants, user UUIDs or personal Apps are part of a team response. */
export async function teamAppViews(tx: Tx, ctx: TeamContext) {
  const rows = await tx.brickTeamApp.findMany({
    where: { botId: ctx.botId }, orderBy: { name: 'asc' }, include: { signer: { select: { name: true } } },
  });
  return Promise.all(rows.map(async (app) => {
    const active = await canRunTeam(tx, ctx.botId, app.signerId);
    return {
      id: app.id, key: app.key, name: app.name, account: app.account, post: app.post,
      signedInBy: active ? app.signer?.name ?? '' : null, mine: active && app.signerId === ctx.userId, needsSignIn: !active,
    };
  }));
}

async function destination(tx: Tx, botId: string, appId: string): Promise<BrickTeamApp> {
  // A team may prepare a first Instagram draft before a runner has signed in. No grant is made here.
  if (appId === 'instagram') {
    return tx.brickTeamApp.upsert({
      where: { botId_key: { botId, key: 'instagram' } }, update: {}, create: { botId, key: 'instagram', name: 'Instagram' },
    });
  }
  const app = await tx.brickTeamApp.findUnique({ where: { botId_id: { botId, id: appId } } });
  if (!app) throw new BrickPeopleError('not_found');
  return app;
}

async function createDraft(tx: Tx, ctx: TeamContext, input: Draft, roomId: string | null) {
  const { botId, userId } = ctx;
  const replay = await tx.brickTeamPost.findFirst({ where: { botId, authorId: userId, requestId: input.requestId } });
  if (replay) return replay.id;
  const app = await destination(tx, botId, input.appId);
  if (app.post === 'off') throw new BrickPeopleError('not_allowed');
  // Right away is only for a runner submitting their own content. A model proposal alone never sends.
  const automatic = app.post === 'rightAway' && ctx.part === 'runs' && (!ctx.service || input.confirmed === true)
    && await canRunTeam(tx, botId, app.signerId);
  const row = await tx.brickTeamPost.create({
    data: {
      botId, appId: app.id, account: app.account, generation: app.generation, authorId: userId, plannerId: userId,
      roomId, requestId: input.requestId, text: input.text, imageEventId: input.imageEventId,
      scheduledAt: input.scheduledAt ? new Date(input.scheduledAt) : null,
      ...(automatic && { status: 'approved', automatic, approverId: userId, approvedAt: new Date() }),
    },
  });
  return row.id;
}

async function changeCard(tx: Tx, ctx: TeamContext, input: Exclude<z.infer<typeof action>, Draft>, roomId: string | null) {
  const { botId, userId, part } = ctx;
  const post = await tx.brickTeamPost.findFirst({ where: { id: input.id, botId }, include: { app: true } });
  if (!post) throw new BrickPeopleError('not_found');
  const preparing = input.action === 'stop' && post.status === 'sending' && !post.publishingAt;
  if (post.revision !== input.revision || (!preparing && !['approved', 'pending', 'paused'].includes(post.status))) throw new BrickPeopleError('changed');
  if (part !== 'runs' && (post.authorId !== userId || (input.action !== 'edit' && input.action !== 'stop'))) {
    throw new BrickPeopleError('not_allowed');
  }
  const { app } = post;
  const where = { id: post.id, botId, revision: post.revision };
  if (input.action === 'stop') {
    await tx.brickTeamPost.update({ where, data: { status: 'stopped', revision: { increment: 1 } } });
    return;
  }
  if (app.post === 'off') throw new BrickPeopleError('not_allowed');
  if (input.action === 'takeOver') {
    if (post.status !== 'paused' || !(await canRunTeam(tx, botId, app.signerId))) throw new BrickPeopleError('changed');
    await tx.brickTeamPost.update({
      where, data: { ...anotherYes, plannerId: userId, generation: app.generation, account: app.account, status: 'pending' },
    });
    return;
  }
  if (post.status === 'paused' || app.generation !== post.generation || app.account !== post.account) throw new BrickPeopleError('changed');
  if (input.action === 'edit') {
    const picture = input.imageEventId === undefined ? {} : { imageEventId: input.imageEventId, roomId };
    const timing = input.scheduledAt === undefined ? {} : { scheduledAt: input.scheduledAt ? new Date(input.scheduledAt) : null };
    await tx.brickTeamPost.update({
      where, data: { ...anotherYes, status: 'pending', text: input.text, ...picture, ...timing },
    });
    return;
  }
  if (post.status !== 'pending' || (post.imageEventId && post.roomId !== roomId)) throw new BrickPeopleError('changed');
  await tx.brickTeamPost.update({
    where, data: { status: 'approved', approverId: userId, approvedAt: new Date(), revision: { increment: 1 } },
  });
}

/** Both the card tap and its refreshed view are inside the membership lock. The worker alone can claim an approved revision. */
export function teamPosts(botId: string, actor: TeamActor, body?: unknown) {
  return inTeam(botId, actor, async (tx, ctx) => {
    const roomId = (await tx.brickTeamChat.findUnique({ where: { botId }, select: { roomId: true } }))?.roomId ?? null;
    let postId: string | undefined;
    if (body !== undefined) {
      const input = action.parse(body);
      if (!roomId || (actor.service && !actor.roomId)) throw new BrickPeopleError('not_allowed');
      if (input.action === 'draft') postId = await createDraft(tx, ctx, input, roomId);
      else await changeCard(tx, ctx, input, roomId);
    }
    const apps = await teamAppViews(tx, ctx);
    const rows = await tx.brickTeamPost.findMany({
      where: { botId }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      include: { app: { select: { name: true } }, author: { select: { name: true } }, approver: { select: { name: true } } },
    });
    const posts = rows.map((row) => ({
      id: row.id, revision: row.revision, text: row.text, imageUrl: null, imageEventId: row.roomId === roomId ? row.imageEventId : null,
      scheduledAt: row.scheduledAt?.toISOString() ?? null, appId: row.appId, app: row.app.name, account: row.account,
      canStop: row.status === 'sending' && !row.publishingAt && (ctx.part === 'runs' || ctx.userId === row.authorId),
      status: row.status, by: row.author?.name ?? '', at: row.createdAt.toISOString(), approvedBy: row.approver?.name ?? null,
      approvedAt: row.approvedAt?.toISOString() ?? null, mine: row.authorId === ctx.userId,
    }));
    return { ...teamView(ctx), apps, posts, postId };
  });
}
