import { createHash } from 'crypto';
import type { AppConnection, BotMcpServer, Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { connectedState, ownCopyWorks, rowSignedIn, sameApp } from '@/lib/app-same';
import { appendEvent, lastEvent, providerPause, PROVIDER_PAUSE, routeStream } from '@/lib/app-route-events';

type Grant = BotMcpServer & { connection: AppConnection | null; tools?: { heading: string | null; suggestedHeading: string | null; setting: string | null }[] };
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

export type Ability = 'reads' | 'adds' | 'changes';
const ABILITIES = [
  ['looksUp', 'reads', 'lookUpSetting'],
  ['makesNew', 'adds', 'makeSetting'],
  ['changesThings', 'changes', 'changeSetting'],
] as const;

/** What this grant's own tools let the Brick do today. Empty while its tools have not been read: nothing is claimed about it. */
function abilities(row: Grant): Ability[] {
  return ABILITIES.filter(([heading, , setting]) =>
    row.tools?.some((tool) => (tool.heading ?? tool.suggestedHeading) === heading && (tool.setting ?? row[setting]) !== 'off'),
  ).map(([, ability]) => ability);
}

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
  const authType = app?.authType ?? row.authType;
  return {
    serverId: row.id, connectionId: row.connectionId, name, key: app?.providerToolkit ?? app?.catalogKey,
    serverUrl: app?.serverUrl ?? row.serverUrl, quick, access, account, payer, failure, verified,
    kind: !app ? 'Added on this Brick' : app.kind === 'direct' || app.connectKind === 'key' ? 'Personal key'
      : app.source === 'listed' ? 'Listed connection' : quick ? 'Quick connect' : 'Own connection',
    since: row.createdAt.toISOString(),
    can: abilities(row),
    signIn: quick ? 'quick' as const : authType === 'oauth' ? 'signIn' as const : authType === 'none' ? 'link' as const : 'key' as const,
    signedInAt: app?.reconnectedAt ?? app?.providerConfirmedAt ?? app?.createdAt ?? row.reconnectedAt ?? row.createdAt ?? null,
    // Another account, address or payer cannot inherit a previous pick. Changing what the Brick may do, or signing in again to
    // the same connection, leaves the pick as it is. No credentials are stored in the event.
    binding: digest([row.id, row.connectionId, app?.providerAccountId, app?.source, app?.connectKind, app?.serverUrl ?? row.serverUrl, payer]),
  } as const;
}

type Candidate = ReturnType<typeof candidate>;
type AppHint = Pick<Candidate, 'quick' | 'key' | 'name' | 'serverUrl'>;
const matches = (a: AppHint, b: AppHint) => {
  if (a.quick && b.quick && a.key && b.key) return a.key === b.key;
  return sameApp(a, b) || sameApp(b, a) || (!!a.key && a.key === b.key);
};

/** The one to suggest: the one that can do more, and between equals the person's own sign-in. */
function bestOf(group: Candidate[]) {
  const known = group.every((one) => one.can.length > 0);
  const best = [...group].sort((a, b) => (known ? b.can.length - a.can.length : 0) || Number(a.quick) - Number(b.quick))[0];
  const others = group.filter((one) => one !== best);
  const why = known && others.length > 0 && best.can.length > 1 && others.every((one) => one.can.join() === 'reads') ? 'othersOnlyRead' as const
    : known && others.every((one) => best.can.length > one.can.length) ? 'canMore' as const
    : !best.quick ? 'own' as const : 'quick' as const;
  return { serverId: best.serverId, why };
}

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
    const best = bestOf(group);
    return group.map((one) => ({
      ...one, members, selected: inUse(one), several, explicit: !!pick && one === selected,
      picked: !!pick && !changed, best: one.serverId === best.serverId, why: best.why,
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
      include: { connection: true, tools: { select: { heading: true, suggestedHeading: true, setting: true } } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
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

type Selection = NonNullable<Awaited<ReturnType<typeof selectionForBrick>>>;

/**
 * The question a Brick puts to its owner in their chat before it first uses an App they have two ways into (quick connect and
 * their own): which one it suggests and why. Null once they picked, and whenever there is nothing to pick between.
 */
export function askWhich(state: Selection, serverId: string) {
  const asked = state.routes.find((one) => one.serverId === serverId);
  if (!asked || asked.picked) return null;
  const group = state.routes.filter((one) => asked.members.includes(one.serverId));
  if (!group.some((one) => one.quick) || !group.some((one) => !one.quick)) return null;
  const best = group.find((one) => one.best);
  if (!best || (best.failure && best.failure !== 'changed')) return null;
  return {
    appName: best.name, serverId: best.serverId, connectionId: best.connectionId, signIn: best.signIn,
    signedInAt: best.signedInAt?.toISOString() ?? null, can: best.can, why: best.why,
  };
}

export type AppRouteAsk = NonNullable<ReturnType<typeof askWhich>>;

/** The only projection sent to the authenticated owner. Never return a provider id, address or header. */
export async function choicesForOwner(botId: string, ownerId: string) {
  const state = await selectionForBrick(botId, ownerId);
  if (!state) return null;
  return {
    botId, name: state.name, revision: state.revision,
    choices: state.routes.map(({ serverId, connectionId, name, quick, selected, several, explicit, access, account, payer, failure, kind, since, canSeparate, offer, removeFromBrick, members, picked, best, why, can, signIn, signedInAt }) => ({
      kind, since, canSeparate, offer, removeFromBrick,
      serverId, connectionId, name, route: quick ? 'Quick connect' : 'Own connection', selected, access, account, payer,
      issue: failure ? words[failure] : null, canChoose: failure === 'changed' || ((!selected || !explicit && (quick || several)) && !failure),
      // Choices of one App share a group: the game asks "which sign-in" only where a group has two
      group: members[0], quick, picked, best, why: best ? why : null, can, signIn, signedInAt: signedInAt?.toISOString() ?? null,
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
