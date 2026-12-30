import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { NOT_SYSTEM_USER, NOT_SYSTEM_USER_SQL } from '@/lib/system-user';
import { FAIR_USAGE_WINDOW_HOURS } from '@/lib/bot-limit-values';
import { getServerLimitsOrThrow } from '@/lib/bot-limits';
import { goalsRoom } from '@/lib/brick-items';
import { currentRules, personFacts } from '@/lib/credit-store';
import { baseRank, pickBase, reaches, type CategoryId, type RuleFacts } from '@/lib/credit-values';
import { moneyLine } from '@/lib/credit-usage';
import { appsUsage, chatBar, computerUsage } from '@/lib/meter-usage';
import { runningExtra } from '@/lib/meter-grants';
import { UNIVERSE_AI_REF } from '@/lib/universe-ai';

export type PeopleTab = 'waiting' | 'requests' | 'exceptions' | 'everyone';
// Same page size as app/api/admin/users/route.ts. Never truncate the set of people before filtering.
const PAGE_SIZE = 50;
const day = 24 * 60 * 60 * 1000;

// Resolve the same audiences as reaches(), server-side, without scanning the whole user table in the client.
function target(rule: RuleFacts): Prisma.Sql {
  const recipient = rule.recipient;
  if (recipient.kind === 'all') return Prisma.sql`TRUE`;
  if (recipient.kind === 'new_from') return Prisma.sql`u.created_at >= ${recipient.from} ${recipient.to ? Prisma.sql`AND u.created_at < ${recipient.to}` : Prisma.empty}`;
  if (recipient.kind === 'universe' && recipient.mode === 'changing') {
    return Prisma.sql`EXISTS (SELECT FROM universe_members m WHERE m.user_id = u.id AND m.universe_id = ${recipient.universeId})`;
  }
  return Prisma.sql`EXISTS (SELECT FROM grant_recipients r WHERE r.rule_id = ${rule.id} AND r.user_id = u.id)`;
}

export async function peopleList(tab: PeopleTab, search: string, offset: number, now = new Date()) {
  let scope = Prisma.sql`TRUE`;
  if (tab === 'waiting') scope = Prisma.sql`EXISTS (
    SELECT FROM brick_items i JOIN bots b ON b.id = i.bot_id WHERE i.owner_id = u.id AND b.owner_id = u.id
      AND i.state = 'on' AND i.held_since IS NOT NULL AND b.room_id IS NULL AND b.enabled AND b.deleted_at IS NULL AND b.ai_provider_ref = ${UNIVERSE_AI_REF}
  )`;
  if (tab === 'requests') scope = Prisma.sql`EXISTS (
    SELECT FROM meter_requests q WHERE q.person_id = u.id AND q.answered_at IS NULL
  )`;
  if (tab === 'exceptions') {
    const targets = (await currentRules(prisma, { now })).filter((r) => r.programKind === 'exception').map(target);
    targets.push(Prisma.sql`EXISTS (
      SELECT FROM meter_grants g WHERE g.person_id = u.id AND g.cancelled_at IS NULL AND g.starts_at <= ${now} AND g.ends_at > ${now}
    )`);
    scope = Prisma.join(targets, ') OR (', '(', ')');
  }
  const filter = search ? Prisma.sql`AND (strpos(lower(u.name), lower(${search})) > 0 OR strpos(lower(u.email), lower(${search})) > 0)` : Prisma.empty;
  const rows = await prisma.$queryRaw<{ id: string; name: string | null }[]>(Prisma.sql`
    SELECT u.id, COALESCE(NULLIF(btrim(u.name), ''), u.email) AS name
    FROM users u WHERE NOT u.is_guest AND ${NOT_SYSTEM_USER_SQL} AND (${scope}) ${filter}
    ORDER BY lower(COALESCE(u.name, u.email)), u.id
    LIMIT ${PAGE_SIZE + 1} OFFSET ${offset}`);
  return { people: rows.slice(0, PAGE_SIZE), more: rows.length > PAGE_SIZE };
}

export type PeopleList = Awaited<ReturnType<typeof peopleList>>;

async function inspectPerson(id: string, now: Date, tx: Prisma.TransactionClient) {
  const person = await tx.user.findFirst({ where: { id, isGuest: false, AND: NOT_SYSTEM_USER }, select: { name: true, email: true } });
  if (!person) return null;
  const facts = await personFacts(tx, id);
  if (!facts) return null;
  const limits = await getServerLimitsOrThrow(tx);
  const { goalsShare, runsPerDay } = limits.bricks;
  const { signedIn } = limits.fairUsage;
  const settings = { signedIn, goalsShare, windowHours: FAIR_USAGE_WINDOW_HOURS };
  const extra = await runningExtra(id, now, tx);
  const rules = (await currentRules(tx, { now })).filter((r) => r.programKind !== 'gift' && reaches(r, facts));
  const ruleFor = (category: CategoryId) => pickBase(rules.filter((r) => r.categoryId === category && (category !== 'universe_ai' || r.programKind === 'exception'))).winner;
  const source = (category: CategoryId): 'standard' | 'personal' | 'group' => {
    const winner = ruleFor(category);
    return !winner || winner.programKind !== 'exception' ? 'standard' : baseRank(winner) === 1 ? 'personal' : 'group';
  };
  const replyRule = ruleFor('universe_ai');
  const replies = !replyRule ? signedIn : replyRule.schedule === 'none' ? 0 : replyRule.amount;
  const chat = await chatBar(id, now, extra, { tx, limits: settings, perWindow: replies });
  const gate = await goalsRoom(id, now, tx, settings);
  const window = await tx.replyWindow.findUnique({ where: { key: `ua:person:${id}` }, select: { startedAt: true } });
  const live = window && window.startedAt.getTime() + settings.windowHours * 3_600_000 > now.getTime();
  const calls = live ? await tx.botsAiUsage.groupBy({
    by: ['botId', 'channel', 'brickRunId'],
    where: { talkedPersonId: id, keyOwnerId: null, error: false, greeting: false, imageRead: false, timestamp: { gte: window.startedAt } },
    _count: { _all: true },
  }) : [];
  // Explain reservations separately, using the same snapshot as goalsRoom. An errored call does not release a place.
  // Eligibility itself comes from goalsRoom, never from this display calculation.
  const claims = live && !extra?.noLimit ? await tx.brickItemRun.findMany({
    where: { state: 'claimed', leaseUntil: { gt: now }, item: { ownerId: id, kind: { not: 'reminder' }, bot: { aiProviderRef: UNIVERSE_AI_REF } } },
    select: { id: true },
  }) : [];
  const pending = new Set(claims.map((claim) => claim.id));
  const usage = new Map<string, { chat: number; steps: number }>();
  for (const row of calls) {
    if (row.channel === 'task' && row.brickRunId) pending.delete(row.brickRunId);
    const used = usage.get(row.botId) ?? { chat: 0, steps: 0 };
    used[row.channel === 'task' ? 'steps' : 'chat'] += row._count._all;
    usage.set(row.botId, used);
  }
  const bots = await tx.bot.findMany({
    where: { ownerId: id, roomId: null, deletedAt: null },
    select: { id: true, name: true, aiProviderRef: true }, orderBy: [{ name: 'asc' }, { id: 'asc' }],
  });
  const ownKeys = new Set((await tx.botsAiProvider.findMany({ where: { ownerId: id }, select: { providerId: true } })).map((row) => row.providerId));
  const bricks = bots.map((bot) => {
    const counts = usage.get(bot.id) ?? { chat: 0, steps: 0 };
    usage.delete(bot.id);
    return { name: bot.name, ownKey: !!bot.aiProviderRef && ownKeys.has(bot.aiProviderRef), ...counts };
  });
  // Room bots, deleted Bricks and former Bricks count without exposing another account's information.
  const other = [...usage.values()].reduce((total, u) => total + u.chat + u.steps, 0);
  const waiting = await tx.brickItem.findMany({
    where: { ownerId: id, state: 'on', heldSince: { not: null }, bot: { ownerId: id, roomId: null, deletedAt: null, enabled: true, aiProviderRef: UNIVERSE_AI_REF } },
    select: { bot: { select: { name: true } }, kind: true },
    orderBy: { heldSince: 'asc' },
  });
  const requests = await tx.meterRequest.findMany({ where: { personId: id, answeredAt: null }, select: { what: true, createdAt: true } });
  const runs = await tx.brickItemRun.count({ where: {
    item: { ownerId: id, kind: { not: 'reminder' } }, universeAi: true, state: { not: 'queued' },
    NOT: { state: 'dropped', attempts: 0 }, claimedAt: { gt: new Date(now.getTime() - day) },
  } });
  const usualWithExtra = signedIn * (extra?.multiplier ?? 1);
  return {
    id, name: person.name?.trim() || person.email,
    chat, goalsShare, runs, runsPerDay, usualWithExtra,
    shareSteps: extra?.noLimit ? null : Math.max(1, Math.floor((usualWithExtra * goalsShare) / 100)),
    heldSteps: pending.size,
    countedSteps: calls.reduce((n, c) => n + (c.channel === 'task' ? c._count._all : 0), 0),
    checkAgain: gate.ok ? null : gate.resumesAt.toISOString(),
    sources: { chat: source('universe_ai'), computer: source('computers'), apps: source('instant_apps') },
    waiting: waiting.map((row) => ({ name: row.bot.name, kind: row.kind })),
    requests: requests.map((row) => ({ category: row.what, at: row.createdAt.toISOString() })),
    bricks, other,
  };
}

// No memberUsage/creditUsage here. Both issue due credit. An owner inspecting a member must issue nothing.
export async function personLimits(id: string, now = new Date()) {
  const person = await prisma.$transaction((tx) => inspectPerson(id, now, tx), { isolationLevel: 'RepeatableRead' });
  if (!person) return null;
  const [apps, computer] = await Promise.all([
    moneyLine(id, 'instant_apps', now),
    computerUsage(id, now),
  ]);
  return { ...person, apps: appsUsage(apps), computer: computer?.computer ?? null };
}

export type PersonLimits = NonNullable<Awaited<ReturnType<typeof personLimits>>>;
