import { createHash } from 'crypto';
import type { AppConnection, BotMcpServer, Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { connectedState, ownCopyWorks, rowSignedIn, sameApp } from '@/lib/app-same';
import { appendEvent, lastEvent, providerPause, PROVIDER_PAUSE, routeStream } from '@/lib/app-route-events';

type Grant = BotMcpServer & { connection: AppConnection | null };
type Db = Pick<Prisma.TransactionClient, 'appSetting' | 'bot' | 'botMcpServer' | 'appRoute'>;

const preferences = z.object({
  picks: z.array(z.object({ serverId: z.string(), members: z.array(z.string()), binding: z.string(), switchedFrom: z.string().optional() })),
  separate: z.array(z.object({ binding: z.string(), others: z.array(z.string()) })).default([]),
});
type Preferences = z.infer<typeof preferences>;

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const words = {
  paused: PROVIDER_PAUSE,
  refused: 'The App refused this sign-in or key. This step is on hold.',
  offline: 'The App did not answer. Check what happened before asking again.',
  disconnected: 'Sign-in is incomplete. Finish connecting before continuing.',
  changed: 'The connection or its access changed. Check it before continuing.',
};
const policy = (value: string) => value === 'rightAway' ? 'allowed' : value === 'asksFirst' ? 'ask first' : 'off';

function candidate(row: Grant, paused: boolean) {
  const app = row.connection;
  const quick = app?.source === 'ready_made';
  const name = app?.name || row.name;
  const account = app?.connectKind === 'none' ? 'No account needed' : 'Account or workspace unresolved';
  // A provider connection id can prove reuse of one credential within its own namespace.
  // Different ids (or matching names, domains or email hints) do not prove different workspaces.
  const verified = quick && app.providerAccountId && app.providerConfirmedAt
    ? digest([app.providerToolkit, app.providerAccountId]) : null;
  const payer = !quick ? 'No Universe connector fee · your App plan still applies'
    : app.connectKind === 'key' ? 'Universe pays the connector fee outside your allowance · your App plan still applies'
    : app.connectKind == null ? 'Universe pays the connector fee · allowance use unknown'
    : 'Universe pays the connector fee from your monthly allowance';
  const access = `Look up: ${policy(row.lookUpSetting)} · Make: ${policy(row.makeSetting)} · Change: ${policy(row.changeSetting)} · Delete or send: ${policy(row.deleteSendSetting)}`;
  const failure = quick && paused ? 'paused' : app?.signInLostAt || row.signInLostAt ? 'refused'
    : !ownCopyWorks(true, app, row) ? 'offline'
    : !(app ? connectedState(app).connected : rowSignedIn(row)) ? 'disconnected' : null;
  return {
    serverId: row.id, connectionId: row.connectionId, name, key: app?.providerToolkit ?? app?.catalogKey,
    serverUrl: app?.serverUrl ?? row.serverUrl, quick, access, account, payer, failure, verified,
    kind: !app ? 'Added on this Brick' : app.kind === 'direct' || app.connectKind === 'key' ? 'Personal key'
      : app.source === 'listed' ? 'Listed connection' : quick ? 'Quick connect' : 'Own connection',
    since: row.createdAt.toISOString(),
    // A changed account, payer or grant cannot inherit a previous pick. No credentials are stored in the event.
    binding: digest([row.id, row.connectionId, app?.providerAccountId, app?.source, app?.connectKind, app?.signInGeneration ?? row.signInGeneration, app?.keyVersion, app?.serverUrl ?? row.serverUrl, row.policyRevision, access, payer]),
  } as const;
}

type Candidate = ReturnType<typeof candidate>;
type AppHint = Pick<Candidate, 'quick' | 'key' | 'name' | 'serverUrl'>;
const matches = (a: AppHint, b: AppHint) => {
  if (a.quick && b.quick && a.key && b.key) return a.key === b.key;
  return sameApp(a, b) || sameApp(b, a) || (!!a.key && a.key === b.key);
};

/** Group possible alternatives first, then select without looking at health. Failure holds the step. */
function resolve(candidates: Candidate[], saved: Preferences) {
  const groups: Candidate[][] = [];
  for (const entry of candidates) {
    const matching = groups.filter((group) => group.some((one) => matches(one, entry)));
    const group = matching.shift();
    if (!group) groups.push([entry]);
    else {
      group.push(entry);
      for (const also of matching) {
        group.push(...also);
        groups.splice(groups.indexOf(also), 1);
      }
    }
  }
  // The owner can distinguish unresolved accounts. The assertion concerns exactly
  // the grants on their card. A replaced credential cannot inherit the assertion.
  return groups.flatMap((group) => {
    const separate = group.filter((one) => saved.separate.some((marked) =>
      marked.binding === one.binding && group.every((other) => other === one || marked.others.includes(other.binding)),
    ));
    const unresolved = group.filter((one) => !separate.includes(one));
    return [...separate.map((one) => [one]), ...(unresolved.length ? [unresolved] : [])];
  }).flatMap((group) => {
    const members = group.map((one) => one.serverId);
    const picks = saved.picks.filter((pick) => members.includes(pick.serverId) ||
      (!candidates.some((one) => one.serverId === pick.serverId) && pick.members.some((id) => members.includes(id))));
    const pick = picks[0];
    const selected = pick ? group.find((one) => one.serverId === pick.serverId) : group.find((one) => !one.quick) ?? group[0];
    const changed = !!pick && (picks.length !== 1 || pick.binding !== selected?.binding);
    // Until the owner picks, every connection of their own stays in use, as before: two accounts of one App are not one choice made for them
    const inUse = (one: Candidate) => one === selected || (!pick && !one.quick);
    const several = group.filter(inUse).length > 1;
    return group.map((one) => ({
      ...one, members, selected: inUse(one), several, explicit: !!pick && one === selected,
      account: saved.separate.some((marked) => marked.binding === one.binding && members.length === 1)
        ? 'Separate account, confirmed by you'
        : group.length > 1 && one.verified && group.every((other) => other.verified === one.verified)
          ? 'Same connected account' : one.account,
      canSeparate: !!selected && !inUse(one) && !changed && !one.failure && group.every((other) => other === one || !one.verified || other.verified !== one.verified),
      offer: !!one.key && one.quick && one === selected && !changed && !one.failure && group.some((other) => !other.quick && !other.failure),
      removeFromBrick: !changed && !selected?.quick && one.quick && pick?.switchedFrom === one.serverId ? one.connectionId : null,
      ownCopyServerId: one.quick && selected && !selected.quick ? selected.serverId : null,
      failure: one.failure ?? (changed && (!selected || one === selected) ? 'changed' as const : null),
    }));
  });
}

async function snapshot(botId: string, ownerId: string | undefined, db: Db) {
  const bot = await db.bot.findFirst({ where: { id: botId, ownerId, deletedAt: null, roomId: null }, select: { name: true, ownerId: true } });
  if (!bot?.ownerId) return null;
  const [rows, event] = await Promise.all([
    db.botMcpServer.findMany({
      where: { botId, enabled: true, OR: [{ connectionId: null }, { connection: { ownerId: bot.ownerId } }] },
      include: { connection: true }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    }),
    lastEvent(routeStream(botId, bot.ownerId), db),
  ]);
  const saved = event ? preferences.parse(event.value) : { picks: [], separate: [] };
  const toolkits = rows.flatMap(({ connection }) => connection?.source === 'ready_made' && connection.providerToolkit ? [connection.providerToolkit] : []);
  const paused = toolkits.length > 0 && !!await providerPause(db);
  // A provider-wide pause follows the execution route, even for keyed quick connect.
  const independent = paused ? await db.appRoute.findMany({ where: { appKey: { in: toolkits }, route: 'universe' }, select: { appKey: true } }) : [];
  const routes = resolve(rows.map((row) => candidate(row, paused && !independent.some((one) => one.appKey === row.connection?.providerToolkit))), saved)
    .map((one) => ({ ...one, message: one.failure ? words[one.failure] : null }));
  const revision = digest([botId, bot.ownerId, event?.key, routes.map((one) => [one.binding, one.failure, one.name, one.members])]);
  return { botId, name: bot.name, revision, routes, saved };
}

export function selectionForBrick(botId: string, ownerId?: string) {
  return snapshot(botId, ownerId, prisma);
}

export const choicesPath = (botId: string) => '/apps/connections?botId=' + encodeURIComponent(botId);

/** The only projection sent to the authenticated owner. Never return a provider id, address or header. */
export async function choicesForOwner(botId: string, ownerId: string) {
  const state = await selectionForBrick(botId, ownerId);
  if (!state) return null;
  return {
    botId, name: state.name, revision: state.revision,
    choices: state.routes.map(({ serverId, name, quick, selected, several, explicit, access, account, payer, failure, kind, since, canSeparate, offer, removeFromBrick }) => ({
      kind, since, canSeparate, offer, removeFromBrick,
      serverId, name, route: quick ? 'Quick connect' : 'Own connection', selected, access, account, payer,
      issue: failure ? words[failure] : null, canChoose: failure === 'changed' || ((!selected || !explicit && (quick || several)) && !failure),
    })),
  };
}

export type OwnerChoices = NonNullable<Awaited<ReturnType<typeof choicesForOwner>>>;
export const pickSchema = z.object({ botId: z.string().min(1), serverId: z.string().min(1), revision: z.string(), action: z.enum(['choose', 'separate', 'showSwitch']).optional() }).strict();

/** Only an enabled, existing grant can be selected. This never grants access, resumes a job or replays a write. */
export async function pickConnection(ownerId: string, input: z.infer<typeof pickSchema>) {
  if (input.action === 'showSwitch') {
    const state = await selectionForBrick(input.botId, ownerId);
    const offer = state?.routes.find((one) => one.serverId === input.serverId && one.offer);
    if (!offer?.key || state?.revision !== input.revision) return false;
    // One presentation per person and App, even with two open pages or multiple Bricks.
    return appendEvent('app-switch:' + digest([ownerId, offer.key]) + ':', ownerId, async (prior) => prior ? null : { shown: true });
  }
  return appendEvent(routeStream(input.botId, ownerId), ownerId, async (_, tx) => {
    const state = await snapshot(input.botId, ownerId, tx);
    if (!state || state.revision !== input.revision) return null;
    const choice = state.routes.find((one) => one.serverId === input.serverId);
    if (!choice || (choice.failure && choice.failure !== 'changed')) return null;
    const { serverId, binding, members } = choice;
    if (input.action === 'separate') {
      if (!choice.canSeparate) return null;
      const others = state.routes.filter((one) => one !== choice && (members.includes(one.serverId) || matches(one, choice))).map((one) => one.binding);
      if (!others.length) return null;
      return { ...state.saved, separate: [...state.saved.separate, { binding, others }] };
    }
    const previous = state.saved.picks.filter((pick) => !members.includes(pick.serverId) &&
      (state.routes.some((one) => one.serverId === pick.serverId) || !pick.members.some((id) => members.includes(id))));
    const old = state.routes.find((one) => one.selected && one.quick && members.includes(one.serverId));
    const switchedFrom = old && !choice.quick ? { switchedFrom: old.serverId } : {};
    return { ...state.saved, picks: [...previous, { serverId, binding, members, ...switchedFrom }] };
  });
}
