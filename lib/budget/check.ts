import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { monthOf } from '@/lib/meter-values';
import { addNotice, clearNotices } from '@/lib/notices';
import { LANGUAGE_KEY } from '@/lib/user-preferences';
import { isSuperAdmin } from '@/lib/super-admin';
import { factsOf, readBudgetState, type BudgetState, type ShareRow } from './state';
import { levelOf, readWarnSettings, recovered, toppedUp, warningBody, warningTitle, type WarnSettings, type WarningFacts } from './values';

/**
 * The warnings. The scheduled check opens one when something is running out, moves it to urgent once, and closes it when there is room
 * again. Each super admin is told once per step, on Orbit home; the chat message is picked up from the same open warning
 * (lib/budget/chat.ts). Nothing here stops, limits or tops up anything.
 */

export const WARN_SETTING = 'budget-warnings';
const CHECK_SETTING = 'budget-check';
/** The computer sweep runs every minute; the warnings are looked at this often. */
export const CHECK_EVERY_MS = 15 * 60 * 1000;
export const BUDGET_PATH = '/admin/ai-providers/costs';
/** Where a shared limit is changed. */
export const LIMITS_PATH = '/admin/limits';
const NOTICE_KIND = 'budget';

export async function getWarnSettings(): Promise<WarnSettings> {
  const row = await prisma.appSetting.findUnique({ where: { key: WARN_SETTING } });
  return readWarnSettings(row?.value);
}

/** True for the one caller that gets to check now; two bot servers sweeping together never both do it. */
async function claimCheck(now: Date): Promise<boolean> {
  const rows = await prisma.$queryRaw<{ key: string }[]>`
    INSERT INTO app_settings (key, value, updated_at) VALUES (${CHECK_SETTING}, jsonb_build_object('at', ${now.toISOString()}::text), ${now})
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at
    WHERE app_settings.value->>'at' <= ${new Date(now.getTime() - CHECK_EVERY_MS).toISOString()}
    RETURNING key`;
  return rows.length > 0;
}

/** The people who are told: super admins, and nobody else. */
export async function superAdmins(): Promise<{ id: string; email: string | null; matrixChatId: string | null; ar: boolean }[]> {
  const emails = (process.env.SUPER_ADMINS ?? '')
    .split(',')
    .map((email) => email.trim())
    .filter(Boolean);
  if (!emails.length) return [];
  const users = await prisma.user.findMany({
    where: { isGuest: false, OR: emails.map((email) => ({ email: { equals: email, mode: 'insensitive' as const } })) },
    select: { id: true, email: true, matrixChatId: true, preferences: { where: { key: LANGUAGE_KEY }, select: { value: true } } },
  });
  // The same test every other super admin door uses has the last word
  return users.filter((user) => isSuperAdmin(user.email)).map(({ preferences, ...user }) => ({
    ...user, ar: /^ar(-|$)/i.test(String(preferences[0]?.value)),
  }));
}

/** A step of a warning: 'soon' or 'urgent' by days left, or the share of a limit reached. */
export type Step = 'soon' | 'urgent' | '50' | '75' | '100';
const noticeKey = (warningId: string, level: Step) => `budget:${warningId}:${level}`;

/**
 * Which open warnings are said, and at which step. A share passed before the limit was raised stays quiet. When a limit is used up, the
 * 100% warning is the one that says so: the days-left warning for the same limit does not say it a second time.
 */
export function toTell<T extends { id: string; item: string; urgentAt: Date | null; facts: unknown }>(open: T[]): { tell: { warning: T; level: Step }[]; instead: T[] } {
  const facts = (warning: T) => warning.facts as unknown as WarningFacts;
  const usedUp = new Set(open.filter((warning) => facts(warning).share === 100 && (facts(warning).quiet ?? 0) < 100).map((warning) => warning.item));
  const tell: { warning: T; level: Step }[] = [];
  const instead: T[] = [];
  for (const warning of open) {
    const { share, quiet, out } = facts(warning);
    if (share) {
      if (share > (quiet ?? 0)) tell.push({ warning, level: String(share) as Step });
    } else if (out && usedUp.has(warning.item.replace(/^limit_/, 'share_'))) instead.push(warning);
    else tell.push({ warning, level: warning.urgentAt ? 'urgent' : 'soon' });
  }
  return { tell, instead };
}

function noticeWords(facts: WarningFacts, ar: boolean) {
  if (ar) {
    const next = facts.fix === 'topup' ? 'اضغط لإضافة رصيد.' : facts.locked ? 'اضغط لعرضها.' : 'اضغط لتغيير الحد.';
    return { title: warningTitle(facts, 'ar'), body: `${warningBody(facts, 'ar', 'UTC')} ${next}` };
  }
  return { title: warningTitle(facts), body: `${warningBody(facts, 'en', 'UTC')} ${facts.fix === 'topup' ? 'Tap to top up.' : facts.locked ? 'Tap to see it.' : 'Tap to change the limit.'}` };
}

async function close(warningId: string, now: Date, db?: Pick<Prisma.TransactionClient, 'budgetWarning' | 'userNotice'>): Promise<void> {
  // The warning and its notices go together: a warning closed with its notice left behind is never looked at again
  if (!db) return prisma.$transaction((tx) => close(warningId, now, tx));
  await db.budgetWarning.updateMany({ where: { id: warningId, closedAt: null }, data: { closedAt: now } });
  // Off everyone's home, not only today's super admins': whoever was one when it was said must not keep its figures
  await db.userNotice.updateMany({ where: { kind: NOTICE_KIND, dedupeKey: { startsWith: `budget:${warningId}:` }, dismissedAt: null }, data: { dismissedAt: now } });
}

/** Whether the month a limit's warning was about, or the plan period a service's was about, has ended since. */
function periodOver(warning: { item: string; openedAt: Date; facts: unknown }, row: { renewsAt?: string | null }, now: Date): boolean {
  if (warning.item.startsWith('limit_')) return warning.openedAt < monthOf(now).start;
  const before = (warning.facts as unknown as WarningFacts).renewsAt;
  return !!before && new Date(before) <= now && !!row.renewsAt && row.renewsAt !== before;
}

/**
 * The 50%, 75% and 100% warnings: one open per shared limit for the month, saying the highest step reached. A limit that is raised starts
 * again: what is already passed under the new number is kept quiet, and the next step up is said. Under 100%, use that only dips never says
 * a step twice. "Used up" is different: it says work waits, so the moment there is room again it ends, and running out again is said again.
 */
export async function settleShares(shares: ShareRow[], now: Date): Promise<void> {
  const open = await prisma.budgetWarning.findMany({ where: { closedAt: null, item: { startsWith: 'share_' } } });
  const month = monthOf(now);
  // The old one is closed and the new one opened together: a check running beside this one never finds neither and says a quiet step
  const start = async (row: ShareRow, share: 50 | 75 | 100, quiet: number, instead?: string) => {
    const facts: WarningFacts = { item: row.item, fix: 'limit', days: null, out: share === 100, percentLeft: null, remaining: null, unit: null, renewsAt: null, runsOutAt: null, resetsAt: month.end.toISOString(), share, quiet, used: row.used, ceiling: row.ceiling, measure: row.measure, atLeast: row.atLeast, locked: row.locked };
    try {
      await prisma.$transaction(async (tx) => {
        if (instead) await close(instead, now, tx);
        await tx.budgetWarning.create({ data: { item: row.item, openedAt: now, facts: facts as unknown as Prisma.InputJsonValue } });
      });
    } catch (error) {
      // Someone else opened it first
      if (!(error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002')) throw error;
    }
  };
  for (const warning of open) {
    // Last month's, or a limit that was emptied or set to 0: nothing left to say
    if (warning.openedAt < month.start || !shares.some((row) => row.item === warning.item)) await close(warning.id, now);
  }
  for (const row of shares) {
    const current = open.find((warning) => warning.item === row.item && warning.openedAt >= month.start);
    if (!current) {
      if (row.reached) await start(row, row.reached, 0);
      continue;
    }
    const before = current.facts as unknown as WarningFacts;
    const share = before.share ?? 50;
    // Room again under "used up", or a raised limit: what is already passed is not said again, the next step up is
    if (row.reached < share && (share === 100 || row.ceiling > (before.ceiling ?? 0))) {
      if (row.reached) await start(row, row.reached, row.reached, current.id);
      else await close(current.id, now);
      continue;
    }
    // Use that dipped under the step already said leaves its words as they were said
    if (row.reached < share) continue;
    const facts: WarningFacts = { ...before, share: row.reached as 50 | 75 | 100, out: row.reached === 100, used: row.used, ceiling: row.ceiling, atLeast: row.atLeast, locked: row.locked };
    await prisma.budgetWarning.update({ where: { id: current.id }, data: { facts: facts as unknown as Prisma.InputJsonValue } });
  }
}

function anotherRicherAccount(before: WarningFacts, after: WarningFacts): boolean {
  if (!before.account || !after.account || before.account === after.account) return false;
  // Another currency or measure cannot be the same money
  if (before.unit !== after.unit) return true;
  if (typeof before.room !== 'number' || typeof after.room !== 'number' || after.room <= before.room) return false;
  // A cent more under a new key is the same money: the rise is worth a day of use, as in `toppedUp`
  return !(before.room > 0 && before.days && ((after.room - before.room) / before.room) * before.days < 1);
}

/** Opens, raises and closes warnings to match the figures. */
export async function settleWarnings(state: BudgetState, settings: WarnSettings, now: Date): Promise<void> {
  const rows = [...state.services, ...state.limits];
  const open = await prisma.budgetWarning.findMany({ where: { closedAt: null } });
  for (const row of rows) {
    const level = levelOf(row.outlook, settings);
    let current = open.find((warning) => warning.item === row.item);
    const account = state.accounts?.[row.item];
    const worked: WarningFacts = { ...factsOf(row, now), ...(account ? { account } : {}) };
    const facts = worked as unknown as Prisma.InputJsonValue;
    // Another account with more in it: the warning was about money that is no longer the one being spent. Holding no more, it may be the
    // same money under a new key, so the warning stays. A key that cannot be read is not another account (no mark, no change)
    if (current && anotherRicherAccount(current.facts as unknown as WarningFacts, worked)) {
      await close(current.id, now);
      current = undefined;
    }
    // A new month, a new plan period or money added ends the old warning: running short again is news again. For a first warning, added
    // room ends it once it is past its line: the wider margin of `recovered` is only for a pace that slowed
    if (current && (periodOver(current, 'renewsAt' in row ? row : {}, now) || ((current.urgentAt || level === null) && toppedUp(row.outlook, settings, current.facts as unknown as WarningFacts, worked)))) {
      await close(current.id, now);
      current = undefined;
    }
    // It said "used up" and there is something left again: that is over, whatever is known of the pace. A failed read settles nothing
    if (current && (current.facts as unknown as WarningFacts).out && !row.outlook.out && row.outlook.why !== 'unknown') {
      await close(current.id, now);
      current = undefined;
    }
    if (current && recovered(row.outlook, settings, now, new Date(row.outlook.lasts === 'renews' && 'renewsAt' in row && row.renewsAt ? row.renewsAt : state.month.end))) {
      await close(current.id, now);
      continue;
    }
    if (!current) {
      if (!level) continue;
      try {
        await prisma.budgetWarning.create({ data: { item: row.item, openedAt: now, urgentAt: level === 'urgent' ? now : null, facts } });
      } catch (error) {
        // Someone else opened it first
        if (!(error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002')) throw error;
      }
      continue;
    }
    // Room that could not be read keeps the words it was last warned with
    if (row.outlook.out || row.outlook.days !== null) {
      await prisma.budgetWarning.update({ where: { id: current.id }, data: { facts, urgentAt: current.urgentAt ?? (level === 'urgent' ? now : null) } });
    }
  }
  // Something no longer in use has nothing left to warn about
  // The share-of-limit ones have their own life (`settleShares`)
  for (const warning of open) if (!warning.item.startsWith('share_') && !rows.some((row) => row.item === warning.item)) await close(warning.id, now);
}

/** Puts each open warning on every super admin's Orbit home: once when it opens, once more at each step up. */
export async function tellOnHome(): Promise<void> {
  const [open, admins] = await Promise.all([prisma.budgetWarning.findMany({ where: { closedAt: null } }), superAdmins()]);
  // Someone who is no longer a super admin stops seeing the figures
  await prisma.userNotice.updateMany({ where: { kind: NOTICE_KIND, dismissedAt: null, userId: { notIn: admins.map((admin) => admin.id) } }, data: { dismissedAt: new Date() } });
  const { tell, instead } = toTell(open);
  for (const warning of instead) await prisma.userNotice.updateMany({ where: { kind: NOTICE_KIND, dedupeKey: { startsWith: `budget:${warning.id}:` }, dismissedAt: null }, data: { dismissedAt: new Date() } });
  for (const { warning, level } of tell) {
    const href = level === 'soon' || level === 'urgent' ? BUDGET_PATH : LIMITS_PATH;
    for (const admin of admins) {
      const words = noticeWords(warning.facts as unknown as WarningFacts, admin.ar);
      const dedupeKey = noticeKey(warning.id, level);
      // Looked up first: this runs every quarter of an hour, and adding one that is there already would log a database error each time
      const there = await prisma.userNotice.findUnique({ where: { userId_dedupeKey: { userId: admin.id, dedupeKey } }, select: { dismissedAt: true } });
      // The days left move on; a notice still showing says today's figure
      if (there && !there.dismissedAt) await prisma.userNotice.updateMany({ where: { userId: admin.id, dedupeKey, dismissedAt: null }, data: words });
      if (!there) await addNotice({ userId: admin.id, kind: NOTICE_KIND, dedupeKey, href, ...words });
      // The step before gives way to this one. Done each time, so a clearing that failed is done at the next look
      const earlier: Step[] = level === 'urgent' ? ['soon'] : level === '75' ? ['50'] : level === '100' ? ['50', '75'] : [];
      for (const step of earlier) await clearNotices(admin.id, NOTICE_KIND, noticeKey(warning.id, step));
    }
  }
}

/** The check, at once, after someone saved a limit or a key: the warnings match what they see. A failure here never fails their save. */
export async function checkAfterSave(): Promise<void> {
  try {
    await checkBudget({ force: true });
  } catch (error) {
    console.error('[Budget] The warning check failed:', error instanceof Error ? error.message : 'unknown');
  }
}

const SETTLED_SETTING = 'budget-settled';

async function clock(db: Pick<Prisma.TransactionClient, '$queryRaw'>): Promise<string> {
  const [row] = await db.$queryRaw<{ at: string }[]>`SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US') AS at`;
  return row.at;
}

/** This server's checks settle in turn, so only one of them at a time holds or waits for the database lock below. */
const turns = globalThis as unknown as { budgetSettling?: Promise<unknown> };

/**
 * Writes what one check found, one check at a time, and not at all when a check that began reading later has already written. A slow
 * check that read a limit as full must not open its warning again after the limit was raised and looked at.
 */
async function inTurn(began: string, settle: () => Promise<void>): Promise<void> {
  const next = (turns.budgetSettling ?? Promise.resolve()).catch(() => undefined).then(() =>
    prisma.$transaction(
      async (lock) => {
        await lock.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${SETTLED_SETTING}, 0))`;
        const last = await lock.appSetting.findUnique({ where: { key: SETTLED_SETTING } });
        const theirs = (last?.value as { began?: string } | null)?.began ?? '';
        // One that is ahead of the database's clock itself is from a clock since put right, and is not believed
        if (theirs > began && theirs <= (await clock(lock))) return;
        // A settle that fails halfway keeps what it already wrote, so its place in the order is marked too and the error passed on after
        const failed = await settle().then(
          () => null,
          (error: unknown) => ({ error }),
        );
        await lock.appSetting.upsert({ where: { key: SETTLED_SETTING }, create: { key: SETTLED_SETTING, value: { began } }, update: { value: { began } } });
        return failed;
      },
      { maxWait: 30_000, timeout: 60_000 },
    ),
  );
  turns.budgetSettling = next;
  const failed = await next;
  if (failed) throw failed.error;
}

/** Looks at everything and tells whoever needs telling. `force` skips the every-so-often claim (a changed setting, a test). */
export async function checkBudget(options: { now?: Date; force?: boolean; read?: typeof readBudgetState } = {}): Promise<boolean> {
  const now = options.now ?? new Date();
  if (!options.force && !(await claimCheck(now))) return false;
  // The database's clock, so two servers' checks are put in the same order
  const began = await clock(prisma);
  const state = await (options.read ?? readBudgetState)({ now });
  await inTurn(began, async () => {
    await settleWarnings(state, await getWarnSettings(), now);
    // Unread settles nothing: what is open stays as it was said
    if (state.shares) await settleShares(state.shares, now);
    await tellOnHome();
  });
  return true;
}
