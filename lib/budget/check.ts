import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { monthOf } from '@/lib/meter-values';
import { addNotice, clearNotices } from '@/lib/notices';
import { isSuperAdmin } from '@/lib/super-admin';
import { factsOf, readBudgetState, type BudgetState } from './state';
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
export async function superAdmins(): Promise<{ id: string; email: string | null; matrixChatId: string | null }[]> {
  const emails = (process.env.SUPER_ADMINS ?? '')
    .split(',')
    .map((email) => email.trim())
    .filter(Boolean);
  if (!emails.length) return [];
  const users = await prisma.user.findMany({
    where: { isGuest: false, OR: emails.map((email) => ({ email: { equals: email, mode: 'insensitive' as const } })) },
    select: { id: true, email: true, matrixChatId: true },
  });
  // The same test every other super admin door uses has the last word
  return users.filter((user) => isSuperAdmin(user.email));
}

const noticeKey = (warningId: string, level: 'soon' | 'urgent') => `budget:${warningId}:${level}`;

function noticeWords(facts: WarningFacts) {
  return { title: warningTitle(facts), body: `${warningBody(facts, 'en', 'UTC')} ${facts.fix === 'topup' ? 'Tap to top up.' : 'Tap to change the limit.'}` };
}

async function close(warningId: string, now: Date): Promise<void> {
  await prisma.budgetWarning.updateMany({ where: { id: warningId, closedAt: null }, data: { closedAt: now } });
  // Off everyone's home, not only today's super admins': whoever was one when it was said must not keep its figures
  await prisma.userNotice.updateMany({ where: { kind: NOTICE_KIND, dedupeKey: { startsWith: `budget:${warningId}:` }, dismissedAt: null }, data: { dismissedAt: now } });
}

/** Whether the month a limit's warning was about, or the plan period a service's was about, has ended since. */
function periodOver(warning: { item: string; openedAt: Date; facts: unknown }, row: { renewsAt?: string | null }, now: Date): boolean {
  if (warning.item.startsWith('limit_')) return warning.openedAt < monthOf(now).start;
  const before = (warning.facts as unknown as WarningFacts).renewsAt;
  return !!before && new Date(before) <= now && !!row.renewsAt && row.renewsAt !== before;
}

/** Opens, raises and closes warnings to match the figures. */
export async function settleWarnings(state: BudgetState, settings: WarnSettings, now: Date): Promise<void> {
  const rows = [...state.services, ...state.limits];
  const open = await prisma.budgetWarning.findMany({ where: { closedAt: null } });
  for (const row of rows) {
    const level = levelOf(row.outlook, settings);
    let current = open.find((warning) => warning.item === row.item);
    const worked = factsOf(row, now);
    const facts = worked as unknown as Prisma.InputJsonValue;
    // A new month, a new plan period or money added ends the old warning: running short again is news again. A first warning that is past
    // its line also ends on added room when some use has no price, since `recovered` never closes one on such a figure
    const unpriced = !!row.outlook.atMost || row.outlook.why === 'unpriced';
    if (current && (periodOver(current, 'renewsAt' in row ? row : {}, now) || ((current.urgentAt || (level === null && unpriced)) && toppedUp(row.outlook, settings, current.facts as unknown as WarningFacts, worked)))) {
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
  for (const warning of open) if (!rows.some((row) => row.item === warning.item)) await close(warning.id, now);
}

/** Puts each open warning on every super admin's Orbit home: once when it opens, once more when it turns urgent. */
export async function tellOnHome(): Promise<void> {
  const [open, admins] = await Promise.all([prisma.budgetWarning.findMany({ where: { closedAt: null } }), superAdmins()]);
  // Someone who is no longer a super admin stops seeing the figures
  await prisma.userNotice.updateMany({ where: { kind: NOTICE_KIND, dismissedAt: null, userId: { notIn: admins.map((admin) => admin.id) } }, data: { dismissedAt: new Date() } });
  for (const warning of open) {
    const level = warning.urgentAt ? 'urgent' : 'soon';
    const words = noticeWords(warning.facts as unknown as WarningFacts);
    for (const admin of admins) {
      const dedupeKey = noticeKey(warning.id, level);
      // Looked up first: this runs every quarter of an hour, and adding one that is there already would log a database error each time
      const there = await prisma.userNotice.findUnique({ where: { userId_dedupeKey: { userId: admin.id, dedupeKey } }, select: { dismissedAt: true } });
      if (there) {
        // The days left move on; a notice still showing says today's figure
        if (!there.dismissedAt) await prisma.userNotice.updateMany({ where: { userId: admin.id, dedupeKey, dismissedAt: null }, data: words });
        continue;
      }
      const fresh = await addNotice({ userId: admin.id, kind: NOTICE_KIND, dedupeKey, href: BUDGET_PATH, ...words });
      if (fresh && level === 'urgent') await clearNotices(admin.id, NOTICE_KIND, noticeKey(warning.id, 'soon'));
    }
  }
}

/** Looks at everything and tells whoever needs telling. `force` skips the every-so-often claim (a changed setting, a test). */
export async function checkBudget(options: { now?: Date; force?: boolean; read?: typeof readBudgetState } = {}): Promise<boolean> {
  const now = options.now ?? new Date();
  if (!options.force && !(await claimCheck(now))) return false;
  const state = await (options.read ?? readBudgetState)({ now });
  await settleWarnings(state, await getWarnSettings(), now);
  await tellOnHome();
  return true;
}
