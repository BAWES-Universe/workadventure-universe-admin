import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { getAdapter } from '@/lib/app-adapter';
import { readOverridesNow } from '@/lib/app-adapter/settings';
import { APP_KEY } from '@/lib/provider-apps/key';
import { effectiveConnect } from '@/lib/provider-apps/values';
import { resolveOnApp } from '@/lib/provider-apps/resolve';
import { prisma } from '@/lib/db';
import { BrickPeopleError } from '@/lib/brick-members';
import { inTeam, teamPart, teamView, type TeamActor, type TeamContext } from '@/lib/brick-team-access';
import { pauseTeamPosts } from '@/lib/brick-team-post-state';
import { runTeamAction } from '@/lib/brick-team-provider';
import { endTeamSignIn } from '@/lib/brick-team-signins';

const id = z.string().min(1).max(100);
const change = z.discriminatedUnion('action', [
  z.object({ action: z.literal('connect'), key: z.string().regex(APP_KEY), id: id.optional(), confirmed: z.literal(true), returnUrl: z.string().max(4096).optional() }).strict(),
  z.object({ action: z.literal('disconnect'), id }).strict(),
  z.object({ action: z.literal('policy'), id, post: z.enum(['rightAway', 'asksFirst', 'off']) }).strict(),
]);
const requireRunner = (ctx: TeamContext) => {
  if (ctx.part !== 'runs') throw new BrickPeopleError('not_allowed');
};

async function availableApps() {
  if (!getAdapter()) return [];
  const [rows, overrides] = await Promise.all([
    prisma.providerApp.findMany({ where: { duplicateOf: null }, select: { key: true, name: true, connect: true } }),
    readOverridesNow(),
  ]);
  const list = new Map(rows.map((row) => [row.key, row]));
  for (const [key, override] of overrides) {
    if (override.name && !list.has(key)) list.set(key, { key, name: override.name, connect: 'signIn' });
  }
  return [...list.values()].flatMap(({ key, name, connect }) => {
    const settings = overrides.get(key);
    if (settings?.enabled === false || effectiveConnect(connect, !!settings?.authConfigId) !== 'signIn') return [];
    return [{ key, name: settings?.name ?? name }];
  }).sort((a, b) => a.name.localeCompare(b.name));
}

// A sign-in has a fresh identity at the provider, even when a personal account for the same App already exists.
// A restart replaces only an unfinished attempt. An active connection must first be explicitly disconnected.
async function start(botId: string, actor: TeamActor, input: Extract<z.infer<typeof change>, { action: 'connect' }>, returnUrl: string) {
  const adapter = getAdapter();
  const app = await resolveOnApp(input.key);
  if (!app || app.connect !== 'signIn' || !adapter) throw new BrickPeopleError('not_found');
  const person = 'brick-' + randomUUID();
  const made = await adapter.startConnect({ person, toolkit: app.key, returnUrl, authConfigId: app.authConfigId });
  try {
    if (new URL(made.redirectUrl).protocol !== 'https:') throw new BrickPeopleError('changed');
    await inTeam(botId, actor, async (tx, ctx) => {
      requireRunner(ctx);
      const previous = await tx.brickTeamApp.findUnique({ where: { botId_key: { botId, key: app.key } } });
      if ((input.id && previous?.id !== input.id) || previous?.signerId) throw new BrickPeopleError('changed');
      const slot = previous ?? await tx.brickTeamApp.create({ data: { botId, key: app.key, name: app.name } });
      await endTeamSignIn(tx, slot);
      await tx.brickTeamSignIn.create({ data: {
        appId: slot.id, person, providerAccountId: made.providerAccountId,
        startedById: actor.userId, kind: app.authConfigId ? 'setup' : 'signIn',
      } });
    });
  } catch (error) {
    await adapter.dropConnectedAccount?.(made.providerAccountId);
    throw error;
  }
  return made.redirectUrl;
}

// Only the provider may mark a pending sign-in complete. A late return cannot restore a replaced or revoked account.
async function refresh(botId: string, actor: TeamActor) {
  const adapter = getAdapter();
  if (!adapter) return;
  const pending = await inTeam(botId, actor, async (tx) =>
    tx.brickTeamSignIn.findMany({ where: { app: { botId }, startedById: actor.userId, confirmedAt: null }, include: { app: { select: { key: true } } } }),
  );
  for (const attempt of pending) {
    const status = await adapter.connectionStatus({ providerAccountId: attempt.providerAccountId }).catch(() => 'pending');
    if (status === 'pending') continue;
    const key = attempt.app.key;
    const enabled = (await resolveOnApp(key))?.connect === 'signIn';
    // A newer start or a removal may have won while the sign-in page was open.
    const stillPending = await inTeam(botId, actor, async (tx, ctx) => ctx.part === 'runs' && !!await tx.brickTeamSignIn.findFirst({
      where: { appId: attempt.appId, person: attempt.person, startedById: actor.userId, confirmedAt: null },
      select: { appId: true },
    }));
    if (!stillPending) continue;
    const profile = status === 'active' && enabled && key === 'instagram'
      ? await runTeamAction({ botId, ownerId: actor.userId, account: attempt, toolkit: key }, 'team-profile-' + attempt.person, 'INSTAGRAM_GET_USER_INFO', { fields: 'id,username' })
      : null;
    await inTeam(botId, actor, async (tx, ctx) => {
      const slot = await tx.brickTeamApp.findFirst({ where: { id: attempt.appId, botId, signIn: { person: attempt.person } } });
      if (!slot || slot.signerId) return;
      if (ctx.part !== 'runs' || status !== 'active' || !enabled) {
        await endTeamSignIn(tx, slot);
        return;
      }
      // Another refresh may own the one metered profile lookup. Never discard its pending binding.
      if (key === 'instagram' && !profile?.username) return;
      // Include drafts made after sign-in started but before the provider returned.
      await pauseTeamPosts(tx, botId, { appId: slot.id });
      await tx.brickTeamSignIn.update({ where: { appId: slot.id }, data: { confirmedAt: new Date(), externalId: profile?.id ?? null } });
      await tx.brickTeamApp.update({ where: { id: slot.id }, data: {
        signerId: ctx.userId, generation: { increment: 1 }, account: profile?.username ? '@' + profile.username : slot.name,
      } });
    });
  }
}

export async function teamApps(botId: string, actor: TeamActor, body?: unknown, returnTo?: (url?: string) => string) {
  const input = body === undefined ? null : change.parse(body);
  const runner = await inTeam(botId, actor, async (_tx, ctx) => {
    if (input) requireRunner(ctx);
    return ctx.part === 'runs';
  });
  let url: string | undefined;
  if (input?.action === 'connect') {
    if (actor.service || !returnTo) throw new BrickPeopleError('not_allowed');
    url = await start(botId, actor, input, returnTo(input.returnUrl));
  } else if (input) {
    await inTeam(botId, actor, async (tx, ctx) => {
      requireRunner(ctx);
      const slot = await tx.brickTeamApp.findFirst({ where: { botId, id: input.id } });
      if (!slot) throw new BrickPeopleError('not_found');
      if (input.action === 'disconnect') return endTeamSignIn(tx, slot);
      if (input.post !== slot.post) {
        await tx.brickTeamApp.update({ where: { id: slot.id }, data: { post: input.post } });
        if (input.post !== 'rightAway') await pauseTeamPosts(tx, botId, { appId: slot.id });
      }
    });
  } else if (!actor.service && runner) {
    await refresh(botId, actor);
  }

  const catalog = runner ? await availableApps() : [];
  return inTeam(botId, actor, async (tx, ctx) => {
    const slots = await tx.brickTeamApp.findMany({ where: { botId }, orderBy: { name: 'asc' }, include: {
      signer: { select: { name: true } }, signIn: { select: { startedById: true, confirmedAt: true } },
    } });
    const apps = [];
    for (const slot of slots) {
      const part = await teamPart(tx, botId, slot.signIn?.startedById ?? null);
      const invalid = slot.signIn && (part !== 'runs' && part !== 'holder' || slot.signIn.confirmedAt && slot.signerId !== slot.signIn.startedById);
      if (invalid) await endTeamSignIn(tx, slot);
      const connected = !!slot.signerId && !invalid && !!slot.signIn?.confirmedAt;
      apps.push({
        id: slot.id, name: slot.name, key: slot.key, post: slot.post, canPost: slot.key === 'instagram',
        account: connected ? slot.account : '', signedInBy: connected ? slot.signer?.name ?? null : null,
        mine: connected && slot.signerId === actor.userId, needsSignIn: !connected,
      });
    }
    const available = ctx.part === 'runs' ? catalog.filter((app) => !slots.some((slot) => slot.key === app.key)) : [];
    return { ...teamView(ctx), apps, available, ...(url ? { url } : {}) };
  });
}
