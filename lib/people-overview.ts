import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { personUsage } from '@/lib/meter-person';
import { getUniverseAiReplyLimits } from '@/lib/bot-limits';
import { getCodeJobLimits } from '@/lib/workbench/state';
import { getMeterSettingsStrict } from '@/lib/meter';
import { everyoneWaiting, closeAnsweredAskNotes } from '@/lib/meter-requests';
import { tellPerson } from '@/lib/brick-tell';
import { noWords } from '@/lib/say-no';
import { SHOWN_DAYS, seenOf } from '@/lib/assistance';
import { repliesPerWindowFor } from '@/lib/credit-replies';
import { runningExtra } from '@/lib/meter-grants';
import { peopleWithExtras, readExtraFor, type ExtraKind } from '@/lib/limit-extras';
import { usd } from '@/lib/grants-view';
import { monthOf } from '@/lib/meter-values';
import { wokaLayersForMany } from '@/lib/woka-avatar';
import { aloneFor } from '@/lib/people-extra';
import { idsReached, ruleFacts } from '@/lib/credit-store';
import { LOT_KEY, helpWords, type HelpView, type PeopleList, type PeopleTab, type PersonDetail, type PersonRow, type StopKind } from '@/lib/people-overview-view';

/**
 * The People page: who a limit stopped lately, who is waiting for an answer, who has extra, and one person's limits. Reads only,
 * apart from `sayNo`. A stop comes from the records each limit already keeps (limit_stops, computer jobs, goals and jobs held for usage, asks for more).
 */

const DAY = 24 * 60 * 60 * 1000;
export const STOPPED_DAYS = 7;
const PAGE = 100;

interface Stop {
  personId: string;
  kind: StopKind;
  at: Date;
}

const KIND_OF_PRODUCT: Record<string, StopKind> = { replies: 'replies', computer: 'computer', apps: 'apps', speech: 'voice' };

/** The newest stop of each person, over the last week. */
async function recentStops(now: Date): Promise<Map<string, Stop>> {
  const since = new Date(now.getTime() - STOPPED_DAYS * DAY);
  const [records, jobs, pauses, goals, handed] = await Promise.all([
    prisma.$queryRaw<{ person_id: string; product: string; reason: string; at: Date }[]>(Prisma.sql`
      SELECT "person_id", "product", "reason", MAX("last_at") AS at FROM "limit_stops"
      WHERE "person_id" <> '' AND "last_at" >= ${since} GROUP BY "person_id", "product", "reason"`),
    prisma.computerJob.findMany({ where: { endedBy: 'allowance', endedAt: { gte: since } }, select: { personId: true, endedAt: true } }),
    // A running job that reaches the person's allowance is paused, not ended
    prisma.$queryRaw<{ person_id: string; at: Date }[]>(Prisma.sql`
      SELECT j."person_id", MAX(p."at") AS at FROM "computer_job_pauses" p JOIN "computer_jobs" j ON j."id" = p."job_id"
      WHERE p."why" = 'allowance' AND p."at" >= ${since} GROUP BY j."person_id"`),
    // A goal or check waiting for usage is stopped now, however long it has waited: its share can be used up while chat still has room
    prisma.brickItem.findMany({ where: { state: 'on', heldSince: { not: null }, bot: { enabled: true, deletedAt: null } }, select: { ownerId: true, heldSince: true } }),
    // A job one Brick was doing for another, ended for the same reason
    prisma.brickWorkCard.findMany({ where: { status: 'ended', reason: 'usage', endedAt: { gte: since } }, select: { ownerId: true, endedAt: true } }),
  ]);
  const stops: Stop[] = [
    // A limit everyone shares is named as that one: giving one person more would not lift it
    ...records.map((row) => ({ personId: row.person_id, at: row.at, kind: row.reason !== 'person' && row.product === 'apps' ? ('apps_shared' as const) : row.reason !== 'person' && row.product === 'speech' ? ('voice_shared' as const) : (KIND_OF_PRODUCT[row.product] ?? 'apps') })),
    ...jobs.map((job) => ({ personId: job.personId, at: job.endedAt as Date, kind: 'computer' as const })),
    ...pauses.map((pause) => ({ personId: pause.person_id, at: pause.at, kind: 'computer' as const })),
    ...goals.map((goal) => ({ personId: goal.ownerId, at: goal.heldSince as Date, kind: 'tasks' as const })),
    ...handed.map((card) => ({ personId: card.ownerId, at: card.endedAt as Date, kind: 'tasks' as const })),
  ];
  const newest = new Map<string, Stop>();
  for (const stop of stops) {
    const held = newest.get(stop.personId);
    if (!held || held.at < stop.at) newest.set(stop.personId, stop);
  }
  return newest;
}

const RULE = { program: true, recipients: { select: { userId: true } } } as const;

/** Who a gift's rule reaches: the people saved with it, or a changing universe's members now. */
const reachedBy = (rule: Parameters<typeof ruleFacts>[0]) => idsReached(prisma, ruleFacts(rule));

/** Shared gift money, with who may draw on each pool: by the rule version it was issued under, as spending decides it. */
async function sharedPools(where: Prisma.CreditLotWhereInput) {
  const lots = await prisma.creditLot.findMany({ where: { ...where, source: 'gift', subjectKey: { startsWith: 'pool:' } }, select: { id: true, programId: true, ruleVersion: true, amountMicros: true, covers: true, expiresAt: true } });
  if (!lots.length) return [];
  const rules = await prisma.grantRule.findMany({ where: { programId: { in: lots.map((lot) => lot.programId ?? '') } }, include: RULE, orderBy: { version: 'desc' } });
  return Promise.all(
    lots.map(async (lot) => {
      const versions = rules.filter((rule) => rule.programId === lot.programId);
      const issued = versions.find((rule) => rule.version === lot.ruleVersion) ?? versions[0];
      return { ...lot, people: issued ? await reachedBy(issued) : new Set<string>() };
    }),
  );
}

/** A gift of money that may not be in their name yet: theirs all the same. A universe's members count as picked people do. */
const giftsOnTheWay = (now: Date): Prisma.GrantRuleWhereInput => ({ state: 'current', recipientType: { in: ['people', 'universe'] }, claimStartsAt: { lte: now }, lotExpiresAt: { gt: now }, OR: [{ claimEndsAt: null }, { claimEndsAt: { gt: now } }], program: { kind: 'gift', status: 'active' } });

/** What gift credit may be spent on, as the page says it. */
const forWords = (covers: string[]) => (covers.includes('computers') ? (covers.includes('instant_apps') ? 'computers or Instant Apps' : 'computers') : 'Instant Apps');
const forWordsAr = (covers: string[]) => (covers.includes('computers') ? (covers.includes('instant_apps') ? 'للكمبيوتر أو التطبيقات الفورية' : 'للكمبيوتر') : 'للتطبيقات الفورية');

/** Everyone with extra running now, and until when: extra usage a super admin gave, or gift credit not used up. */
async function withExtra(now: Date): Promise<Map<string, Date>> {
  const [grants, lots, counted, gifts, pools] = await Promise.all([
    prisma.meterGrant.findMany({ where: { startsAt: { lte: now }, endsAt: { gt: now }, cancelledAt: null }, select: { personId: true, endsAt: true } }),
    prisma.creditLot.findMany({ where: { source: 'gift', personId: { not: null }, startsAt: { lte: now }, expiresAt: { gt: now } }, select: { id: true, personId: true, amountMicros: true, expiresAt: true } }),
    peopleWithExtras(now),
    // Not in their name yet when they haven't used anything since it was given
    prisma.grantRule.findMany({ where: giftsOnTheWay(now), include: RULE }),
    sharedPools({ startsAt: { lte: now }, expiresAt: { gt: now } }),
  ]);
  // Gift money all spent is no longer extra, and a gift already in someone's name is judged by what is left of it there
  const [spent, arrived] = await Promise.all([
    lots.length || pools.length ? prisma.creditAllocation.groupBy({ by: ['lotId'], where: { lotId: { in: [...lots, ...pools].map((lot) => lot.id) }, state: 'settled' }, _sum: { settledMicros: true } }) : [],
    gifts.length ? prisma.creditLot.findMany({ where: { programId: { in: gifts.map((gift) => gift.programId) } }, select: { programId: true, personId: true } }) : [],
  ]);
  const used = new Map(spent.map((row) => [row.lotId, row._sum.settledMicros ?? BigInt(0)]));
  const inName = new Set(arrived.map((lot) => `${lot.programId}:${lot.personId}`));
  const until = new Map<string, Date>();
  const add = (personId: string, end: Date) => {
    const held = until.get(personId);
    if (!held || held < end) until.set(personId, end);
  };
  for (const grant of [...grants, ...counted]) add(grant.personId, grant.endsAt);
  for (const lot of lots) if ((used.get(lot.id) ?? BigInt(0)) < lot.amountMicros) add(lot.personId as string, lot.expiresAt as Date);
  for (const pool of pools) if ((used.get(pool.id) ?? BigInt(0)) < pool.amountMicros) for (const personId of pool.people) add(personId, pool.expiresAt as Date);
  for (const gift of gifts) {
    // A shared gift that has started is judged by its pool, above; a full group takes nobody new
    const held = arrived.filter((lot) => lot.programId === gift.programId);
    if (held.some((lot) => lot.personId === null) || (gift.joinerCap !== null && held.length >= gift.joinerCap)) continue;
    for (const personId of await reachedBy(gift)) if (!inName.has(`${gift.programId}:${personId}`)) add(personId, gift.lotExpiresAt as Date);
  }
  return until;
}

/**
 * Requests for assistance that wait, or were answered lately: longest waiting first, then the latest answered. One the team began
 * ("Message") is only listed once the person writes back.
 */
async function helpRequests(now: Date, personId?: string) {
  const since = new Date(now.getTime() - SHOWN_DAYS * DAY);
  const theirs = personId ? { personId } : {};
  const include = { messages: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] } } satisfies Prisma.AssistanceRequestInclude;
  // Everyone who waits is listed; only the answered ones are cut to the latest
  const [waiting, answered] = await Promise.all([
    prisma.assistanceRequest.findMany({ where: { ...theirs, waitingSince: { not: null } }, orderBy: { waitingSince: 'asc' }, include }),
    prisma.assistanceRequest.findMany({ where: { ...theirs, waitingSince: null, answeredAt: { gte: since }, NOT: { ref: { startsWith: 'ask:' } } }, orderBy: { answeredAt: 'desc' }, include, take: 200 }),
  ]);
  const rows = [...waiting, ...answered];
  const ids = [...new Set(rows.flatMap((row) => (row.answeredById ? [row.answeredById] : [])))];
  const admins = ids.length ? await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, email: true } }) : [];
  const names = new Map(admins.map((admin) => [admin.id, admin.name?.trim() || admin.email || 'Someone']));
  return rows.map((row) => ({ ...row, answeredBy: row.waitingSince || !row.answeredById ? null : (names.get(row.answeredById) ?? 'Someone') }));
}

const helpView = (row: Awaited<ReturnType<typeof helpRequests>>[number]): HelpView => ({
  id: row.id,
  words: helpWords(row.about, row.app, row.ref),
  wordsAr: helpWords(row.about, row.app, row.ref, true),
  title: row.title,
  line: row.line,
  askedAt: (row.waitingSince ?? row.createdAt).toISOString(),
  waitingSince: row.waitingSince?.toISOString() ?? null,
  seen: seenOf(row),
  answeredBy: row.answeredBy,
  messages: row.messages.map((message) => ({ fromTeam: message.fromTeam, text: message.text, at: message.createdAt.toISOString() })),
});

/** What a person who waits is shown as stopped by: what they asked for, so "Say no" and "Give extra" are about that. */
function askedStop(what: string, askedAt: Date, newest: Stop | undefined): { kind: StopKind; at: Date } {
  const kind: StopKind = what === 'apps' ? 'instant' : what === 'replies' || what === 'storage' || what === 'tasks' ? what : 'computer';
  return { kind, at: newest?.kind === kind ? newest.at : askedAt };
}

export async function listPeople(tab: PeopleTab, search: string, now: Date = new Date()): Promise<PeopleList> {
  const [stops, extra, asks, help] = await Promise.all([recentStops(now), withExtra(now), everyoneWaiting(), helpRequests(now)]);
  // Someone still waiting for an answer is listed however old the stop that made them ask. A person with two asks shows the older one
  const waiting = new Map<string, { at: Date; what: string }>();
  for (const ask of asks) if (!waiting.has(ask.personId)) waiting.set(ask.personId, { at: ask.createdAt, what: ask.what });
  // The request each row speaks of: the longest waiting one, else the latest answered. One that has waited longer than their ask for more
  // is what the row is about
  const helped = new Map<string, (typeof help)[number]>();
  for (const row of help) if (!helped.has(row.personId)) helped.set(row.personId, row);
  const waitingSince = (id: string) => {
    const times = [waiting.get(id)?.at, helped.get(id)?.waitingSince].filter((at): at is Date => !!at);
    return times.length ? new Date(Math.min(...times.map((at) => at.getTime()))) : null;
  };
  const stopped = new Set<string>([...stops.keys(), ...waiting.keys(), ...helped.keys()]);

  const term = search.trim().slice(0, 100);
  const matches: Prisma.UserWhereInput = term ? { OR: [{ name: { contains: term, mode: 'insensitive' } }, { email: { contains: term, mode: 'insensitive' } }] } : {};
  const ids = tab === 'stopped' ? [...stopped] : tab === 'extra' ? [...extra.keys()] : null;
  const where: Prisma.UserWhereInput = { isGuest: false, ...matches, ...(ids ? { id: { in: ids } } : {}) };
  const users = await prisma.user.findMany({ where, select: { id: true, name: true, email: true }, orderBy: [{ name: 'asc' }, { id: 'asc' }], ...(ids ? {} : { take: PAGE + 1 }) });
  // Waiting people first, whoever has waited longest at the top, so more than one page of them never hides the oldest; then the newest
  // stop. The whole list is in order of name otherwise
  const rank = (id: string) => (waitingSince(id) ? 0 : 1);
  const order = (id: string) => waitingSince(id)?.getTime() ?? -Math.max(stops.get(id)?.at.getTime() ?? 0, helped.get(id)?.answeredAt?.getTime() ?? 0);
  if (tab === 'stopped') users.sort((a, b) => rank(a.id) - rank(b.id) || order(a.id) - order(b.id));
  const shown = users.slice(0, PAGE);
  const wokas = await wokaLayersForMany(shown.map((user) => user.id)).catch(() => new Map<string, string[]>());

  const people = shown.map((user): PersonRow => {
    const ask = waiting.get(user.id);
    const stop = ask ? askedStop(ask.what, ask.at, stops.get(user.id)) : stops.get(user.id);
    const request = helped.get(user.id);
    // Their ask for more speaks for the row only while it has waited longer than the request
    const showHelp = !!request && !(ask && (!request.waitingSince || ask.at < request.waitingSince));
    return {
      id: user.id,
      name: user.name?.trim() || user.email || 'Someone',
      woka: wokas.get(user.id) ?? [],
      stop: stop ? { kind: stop.kind, at: stop.at.toISOString() } : null,
      askedAt: waitingSince(user.id)?.toISOString() ?? null,
      extraUntil: extra.get(user.id)?.toISOString() ?? null,
      help: showHelp ? { words: helpWords(request.about, request.app, request.ref), wordsAr: helpWords(request.about, request.app, request.ref, true), answeredBy: request.answeredBy } : null,
    };
  });
  // The heading speaks of this week; someone who has waited longer is listed and counted on the tab, not there
  const since = now.getTime() - STOPPED_DAYS * DAY;
  const thisWeek = [...stopped].filter((id) => stops.has(id) || (waiting.get(id)?.at.getTime() ?? 0) >= since);
  const [stoppedCount, extraCount, weekCount] = await Promise.all([
    prisma.user.count({ where: { isGuest: false, id: { in: [...stopped] } } }),
    prisma.user.count({ where: { isGuest: false, id: { in: [...extra.keys()] } } }),
    prisma.user.count({ where: { isGuest: false, id: { in: thisWeek } } }),
  ]);
  return { people, counts: { stopped: stoppedCount, extra: extraCount, thisWeek: weekCount }, more: users.length > shown.length };
}

/** A part of a limit used, 0 to 1; null when there is no limit to measure against. An allowance of 0 is all used: they have none. */
const share = (used: number, limit: number | null | undefined) => (limit === null || limit === undefined || limit < 0 ? null : limit === 0 ? 1 : Math.min(1, used / limit));

/** Every extra a person was ever given, newest end first: extra usage, extras on a counted limit and gifts of money. */
async function extrasGiven(personId: string, now: Date): Promise<PersonDetail['given']> {
  const [grants, counted, lots, mine, open, pools] = await Promise.all([
    prisma.meterGrant.findMany({ where: { personId, cancelledAt: null }, select: { multiplier: true, noLimit: true, endsAt: true } }),
    prisma.limitExtra.findMany({ where: { personId }, select: { grantKey: true, what: true, amount: true, endsAt: true, endedAt: true } }),
    prisma.creditLot.findMany({ where: { personId, source: 'gift' }, select: { id: true, programId: true, amountMicros: true, covers: true, expiresAt: true } }),
    // The gifts made from this page, which can be ended here
    prisma.grantProgram.findMany({ where: aloneFor(personId), select: { id: true } }),
    prisma.grantRule.findMany({ where: giftsOnTheWay(now), include: RULE }),
    sharedPools({}),
  ]);
  // The gifts on their way that reach this person, unless the group they would join is full
  const holders = open.length ? await prisma.creditLot.findMany({ where: { programId: { in: open.map((gift) => gift.programId) }, personId: { not: null } }, select: { programId: true } }) : [];
  const reaching = await Promise.all(open.map(async (gift) => (await reachedBy(gift)).has(personId) && (gift.joinerCap === null || holders.filter((lot) => lot.programId === gift.programId).length < gift.joinerCap)));
  const coming = open.filter((_, index) => reaching[index]);
  const arrived = new Set([...lots, ...pools].map((lot) => lot.programId));
  const fromHere = new Set(mine.map((program) => program.id));
  const rows: { words: string; wordsAr: string; until: Date | null; endKey?: string }[] = [
    ...grants.map((grant) => ({ words: grant.noLimit ? 'No limit on usage' : `${grant.multiplier}× usage`, wordsAr: grant.noLimit ? 'استخدام بلا حدّ' : `الاستخدام × ${grant.multiplier}`, until: grant.endsAt })),
    // What still runs can be ended here
    ...counted.map((extra) => ({ words: extraWords(extra.what as ExtraKind, Number(extra.amount)), wordsAr: extraWordsAr(extra.what as ExtraKind, Number(extra.amount)), until: extra.endedAt ?? extra.endsAt, ...(!extra.endedAt && extra.endsAt > now && { endKey: extra.grantKey }) })),
    ...lots.map((lot) => ({
      words: `${usd(Number(lot.amountMicros))} for ${forWords(lot.covers)}`,
      wordsAr: `${usd(Number(lot.amountMicros))} ${forWordsAr(lot.covers)}`,
      until: lot.expiresAt,
      ...(lot.programId && fromHere.has(lot.programId) && (!lot.expiresAt || lot.expiresAt > now) && { endKey: `${LOT_KEY}${lot.id}` }),
    })),
    // Shared gift money they may draw on. It isn't theirs alone, so it is ended where it was made
    ...pools
      .filter((pool) => pool.people.has(personId))
      .map((pool) => ({
        words: `${usd(Number(pool.amountMicros))} for ${forWords(pool.covers)}${pool.people.size > 1 ? ', shared with others' : ''}`,
        wordsAr: `${usd(Number(pool.amountMicros))} ${forWordsAr(pool.covers)}${pool.people.size > 1 ? '، مشترك مع آخرين' : ''}`,
        until: pool.expiresAt,
      })),
    // Counted by the list above, so said here too. Nothing is in their name to end yet
    ...coming
      .filter((gift) => !arrived.has(gift.programId))
      .map((gift) => ({
        words: `${usd(Number(gift.amount))} for ${forWords(gift.covers)}${gift.share === 'shared' ? ', shared with others' : ''}`,
        wordsAr: `${usd(Number(gift.amount))} ${forWordsAr(gift.covers)}${gift.share === 'shared' ? '، مشترك مع آخرين' : ''}`,
        until: gift.lotExpiresAt,
      })),
  ];
  return rows
    .sort((a, b) => (b.until?.getTime() ?? Infinity) - (a.until?.getTime() ?? Infinity))
    .map((row) => ({ ...row, until: row.until?.toISOString() ?? null }));
}

const extraWords = (what: ExtraKind, amount: number) =>
  what === 'replies' ? `${amount} more AI replies each window` : what === 'apps' ? `${usd(amount)} more for App uses` : `${Math.round(amount / 60)} more voice minutes`;

const extraWordsAr = (what: ExtraKind, amount: number) =>
  what === 'replies' ? `ردود ذكاء اصطناعي إضافية لكل فترة (${amount})` : what === 'apps' ? `${usd(amount)} إضافية لاستخدام التطبيقات` : `دقائق صوت إضافية (${Math.round(amount / 60)})`;

export async function personDetail(id: string, viewerId: string, now: Date = new Date()): Promise<PersonDetail | null> {
  const person = await prisma.user.findFirst({ where: { id, isGuest: false }, select: { id: true, name: true, email: true, createdAt: true } });
  if (!person) return null;
  const month = monthOf(now);
  const [usage, limits, code, settings, kept, apps, bricks, given, stops, extra, ask, wokas, help] = await Promise.all([
    personUsage(id, now, viewerId),
    getUniverseAiReplyLimits(),
    getCodeJobLimits(),
    getMeterSettingsStrict(prisma),
    prisma.ownedResult.aggregate({ where: { ownerId: id }, _sum: { sizeBytes: true } }),
    prisma.$queryRaw<{ total: bigint }[]>(Prisma.sql`
      SELECT COALESCE(SUM("cost_micros"), 0)::bigint AS total FROM "meter_events"
      WHERE "pool" = 'chat' AND "kind" = 'app_use' AND "route" = 'app' AND "payer_kind" = 'universe' AND "person_id" = ${id}
        AND "occurred_at" >= ${month.start} AND "occurred_at" < ${month.end} AND COALESCE("detail"->>'capExempt', 'false') <> 'true'`),
    prisma.bot.count({ where: { ownerId: id, deletedAt: null } }),
    extrasGiven(id, now),
    recentStops(now),
    runningExtra(id, now),
    // The one that has waited longest, as in the list
    prisma.meterRequest.findFirst({ where: { personId: id, answeredAt: null }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }),
    wokaLayersForMany([id]).catch(() => new Map<string, string[]>()),
    helpRequests(now, id),
  ]);

  // Replies count in the window the person's first one opened; a window that has ended has nothing in it
  const key = `ua:person:${id}`;
  const [window] = await prisma.$queryRaw<{ started_at: Date }[]>(Prisma.sql`SELECT "started_at" FROM "reply_windows" WHERE "key" = ${key}`);
  const open = window && window.started_at.getTime() + limits.windowHours * 60 * 60 * 1000 > now.getTime();
  const replies = open ? await prisma.botsAiUsage.count({ where: { talkedPersonId: id, keyOwnerId: null, error: false, greeting: false, imageRead: false, timestamp: { gte: window.started_at } } }) : 0;
  const [moreReplies, moreApps] = await Promise.all([readExtraFor(id, 'replies', now), readExtraFor(id, 'apps', now)]);
  const perWindow = (await repliesPerWindowFor(id, limits.signedIn, now)) * (extra?.multiplier ?? 1) + moreReplies;

  const stop = ask ? askedStop(ask.what, ask.createdAt, stops.get(id)) : stops.get(id);
  return {
    id,
    name: person.name?.trim() || person.email || 'Someone',
    woka: wokas.get(id) ?? [],
    joined: person.createdAt.toISOString(),
    bricks,
    stop: stop ? { kind: stop.kind, at: stop.at.toISOString() } : null,
    askedAt: ask?.createdAt.toISOString() ?? null,
    askId: ask?.id ?? null,
    help: help.map(helpView),
    used: {
      replies: extra?.noLimit ? null : share(replies, perWindow),
      // From what is left, where it is known: spending drawn on an extra that has since ended used none of the usual allowance
      computer: usage.noLimit ? null
        : usage.leftMicros !== null && usage.allowanceMicros !== null ? share(Math.max(0, usage.allowanceMicros - usage.leftMicros), usage.allowanceMicros)
        : share(usage.computerMonthMicros, usage.allowanceMicros ?? settings.memberAllowanceMicros),
      files: share(kept._sum.sizeBytes ?? 0, code.maxKeptBytesPerPerson),
      apps: share(Number(apps[0]?.total ?? 0), settings.appUseMemberCeilingMicros === null ? null : settings.appUseMemberCeilingMicros + moreApps),
    },
    given,
    windowHours: limits.windowHours,
  };
}

/**
 * "Say no": closes the one ask on screen, giving nothing, and their Brick tells them once; any other ask of theirs stays waiting.
 * Answers 0 when it was answered already.
 */
export async function sayNo(personId: string, askId: string, now: Date = new Date()): Promise<number> {
  const ask = await prisma.meterRequest.findFirst({ where: { id: askId, personId, answeredAt: null } });
  if (!ask) return 0;
  const { text, buttons } = await noWords(personId, ask.what, ask.timeZone, now);
  return prisma.$transaction(async (tx) => {
    const { count } = await tx.meterRequest.updateMany({ where: { id: askId, personId, answeredAt: null }, data: { answeredAt: now } });
    // In the same save: what they wrote back about it is answered too, and an ask closed with "no" is one the person is told about
    if (count) await closeAnsweredAskNotes([personId], { askId }, tx);
    if (count) await tellPerson({ userId: personId, key: `no:${askId}`, text, card: buttons.length ? { buttons } : undefined, botId: ask.chatBotId ?? ask.askedByBrickId ?? undefined }, tx);
    return count;
  });
}
