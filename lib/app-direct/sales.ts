import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { getBrickLimits } from '@/lib/bot-limits';
import { reportConnectionSignIn, reportKeyNoAnswer, reportKeyWorked } from '@/lib/tool-signin';
import { guardedRequest, GuardError, serviceDidNotAnswer, type GuardDeps } from '@/lib/app-direct/guard';
import { buildRequest, pickFields, RequestError } from '@/lib/app-direct/request';
import { readKey } from '@/lib/app-direct/connect';
import { amountToMinor, definitionOf, listPageJobs, minorToText, valueAt, type JobSummary } from '@/lib/app-direct/pay';
import { BUYER_NAME_CHARS, cleanWords, CONTACT_CHARS, itemsOf, linesOf, NOTE_CHARS, FIRST_SALE_NUMBER } from '@/lib/app-direct/items';
import { defaultWoka, wokaOutfitsFor } from '@/lib/woka-avatar';

/**
 * The seller's side of a page's sales (item 46): what each page sold, test payments apart, refunds as the payment service shows them, what
 * the seller marked as sent, and who bought (only an account that was told the seller sees their name and avatar; anyone else is shown as a buyer with an order number). Nothing here moves money: refunds are
 * made in the seller's own payment service.
 */

/** How many sales are sent at a time; earlier ones are asked for with `before`. */
export const SALES_PAGE = 30;
/** How many of each kind an export holds, newest first: a size of the file, not a limit on selling. */
export const SALES_EXPORT = 10_000;
export { CONTACT_CHARS, NOTE_CHARS };

export type SaleState = 'paid' | 'sent' | 'partly_refunded' | 'refunded' | 'checking' | 'cant_confirm';
export const SALE_FILTERS = ['all', 'tosend', 'sent', 'refunded'] as const;
export type SaleFilter = (typeof SALE_FILTERS)[number];

/** Only for an account that was told, before paying, that the seller sees their name and avatar. */
export interface SaleBuyer {
  name: string;
  /** To message them in the game; null for a guest. */
  chatId: string | null;
  /** Their avatar's layers, for an account; none for a guest. */
  woka: string[];
}

export interface SaleView {
  id: string;
  state: SaleState;
  /** Whether the seller marked it as sent: a partly refunded sale may still be to send. */
  sent: boolean;
  /** The service shows money given back that could not be read as an amount: the seller is told to check it there. */
  refundUnread: boolean;
  amount: string;
  currency: string;
  /** The service the money went through; null when that app is no longer connected. */
  app: string | null;
  /** When it was paid (when Orbit learned of it), or started when it is not paid. */
  at: string;
  /** What the buyer chose to tell the seller. Shown only once the payment is made. */
  note: string | null;
  contact: string | null;
  /** What was bought, on a page with items. `amount` is the line's total. */
  lines: { name: string; qty: number; amount: string }[] | null;
  /** The sale's number for this seller. */
  number: number | null;
  /** The payment service's own id of the payment, to find it there (for a refund). */
  ref: string | null;
  buyer: SaleBuyer | null;
  /** In the list of everything sold: the page it was sold from, and whether that sale's payment service tells Universe about refunds. */
  page?: string;
  reported?: boolean;
}

export interface SalesList {
  orders: SaleView[];
  /** Ask with `before` set to this for the ones before these; null when there are none. The sender reads nothing into it. */
  next: string | null;
}

export interface SalesTotal {
  count: number;
  totals: { currency: string; amount: string }[];
}

/** Real payments only, without the ones given back in full. */
export interface SalesStats {
  today: SalesTotal;
  week: SalesTotal;
  toSend: { count: number; oldest: string | null };
}

export interface Sales {
  page: JobSummary;
  /** Payments made with a live key, or a key of no known kind. */
  live: SalesList;
  /** Payments made with a test key: no money moved. Always apart. */
  test: SalesList;
  /** Whether this page's payment service tells Universe about refunds. */
  refundsReported: boolean;
  stats: SalesStats;
}

export interface SalesAsk {
  /** Where the list shown so far ends: the oldest sale's time and, so that sales made in the same instant are not skipped, its id. */
  before?: { kind: 'live' | 'test'; time: Date; id?: string };
  filter?: SaleFilter;
  /** A buyer's name, an item or an order number. */
  q?: string;
  /** When the seller's day and week began, by their own clock. */
  today?: Date;
  week?: Date;
  /** Everything at once, for the export. */
  all?: boolean;
}

type SaleRow = { id: string; status: string; amountMinor: number; currency: string; createdAt: Date; paidAt: Date | null; sentAt: Date | null; refundedAt: Date | null; refundPartial: boolean | null; note: string | null; contact: string | null; items?: Prisma.JsonValue; number?: number | null; providerRef?: string | null; buyerKey?: string | null; buyerName?: string | null; connection?: { name: string } | null };

function stateOfSale(order: SaleRow): SaleState {
  if (order.status === 'pending') return 'checking';
  if (order.status !== 'paid') return 'cant_confirm';
  if (order.refundedAt) return order.refundPartial ? 'partly_refunded' : 'refunded';
  return order.sentAt ? 'sent' : 'paid';
}

/** `next` as it is sent back in `before`; one without an id (made before this) is a time alone. */
export function readCursor(before: string | null): { time: Date; id?: string } | undefined {
  const [at, id] = (before ?? '').split('_', 2);
  const time = new Date(at);
  return Number.isNaN(time.getTime()) ? undefined : { time, ...(id ? { id } : {}) };
}

const accountOf = (order: SaleRow): string | null => (order.buyerName && order.buyerKey?.startsWith('acct:') ? order.buyerKey.slice('acct:'.length) : null);

type Faces = Map<string, { chatId: string | null; woka: string[] }>;

async function facesOf(rows: SaleRow[]): Promise<Faces> {
  const ids = [...new Set(rows.flatMap((row) => accountOf(row) ?? []))];
  if (ids.length === 0) return new Map();
  const [users, outfits] = await Promise.all([prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, matrixChatId: true } }), wokaOutfitsFor(ids)]);
  return new Map(users.map((user) => [user.id, { chatId: user.matrixChatId, woka: outfits.get(user.id)?.map((layer) => layer.url) ?? defaultWoka(user.id) }]));
}

const saleView = (order: SaleRow, faces: Faces): SaleView => {
  const face = faces.get(accountOf(order) ?? '');
  return {
    id: order.id,
    state: stateOfSale(order),
    sent: !!order.sentAt,
    // `refundPartial` without `refundedAt`: something was given back, and nothing about how much could be read
    refundUnread: !order.refundedAt && order.refundPartial === true,
    amount: minorToText(order.amountMinor, order.currency),
    currency: order.currency,
    at: (order.paidAt ?? order.createdAt).toISOString(),
    note: order.status === 'paid' ? order.note : null,
    contact: order.status === 'paid' ? order.contact : null,
    lines: linesOf(order.items)?.map(({ name, qty, unitMinor }) => ({ name, qty, amount: minorToText(unitMinor * qty, order.currency) })) ?? null,
    number: order.number ?? null,
    app: order.connection?.name ?? null,
    ref: order.providerRef ?? null,
    buyer: order.status === 'paid' && order.buyerName ? { name: order.buyerName, chatId: face?.chatId ?? null, woka: face?.woka ?? [] } : null,
  };
};

/** An order whose money may still be given back: not refunded, or refunded only in part. */
const NOT_ALL_BACK: Prisma.AppPageOrderWhereInput = { OR: [{ refundedAt: null }, { refundPartial: true }] };
const LIVE: Prisma.AppPageOrderWhereInput = { OR: [{ mode: null }, { mode: { not: 'test' } }] };

const FILTERS: Record<SaleFilter, Prisma.AppPageOrderWhereInput> = {
  // A checkout that was started and never paid is not a sale; one still open is being checked
  all: { status: { in: ['paid', 'pending', 'cant_confirm'] } },
  tosend: { status: 'paid', sentAt: null, AND: [NOT_ALL_BACK] },
  sent: { status: 'paid', sentAt: { not: null }, AND: [NOT_ALL_BACK] },
  refunded: { status: 'paid', refundedAt: { not: null } },
};

/** The orders of a page, or of every page (`artifactId` null), that match what the seller typed: the buyer's name, an item's name or the order number. */
async function idsMatching(ownerId: string, artifactId: string | null, words: string): Promise<string[]> {
  const like = `%${words.replace(/[\\%_]/g, '\\$&')}%`;
  const number = Number(/^#?\s*(\d{1,9})$/.exec(words)?.[1] ?? -1);
  const rows = await prisma.$queryRaw<{ id: string }[]>`
    SELECT "id" FROM "app_page_orders"
    WHERE (${artifactId}::text IS NULL OR "artifact_id" = ${artifactId}) AND "owner_id" = ${ownerId} AND (
      ("status" = 'paid' AND "buyer_name" ILIKE ${like})
      OR "number" = ${number}
      OR EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof("items") = 'array' THEN "items" ELSE '[]'::jsonb END) AS line WHERE line->>'name' ILIKE ${like}))`;
  return rows.map((row) => row.id);
}

/**
 * A page's orders are found by the page and its owner, not by the payment job: disconnecting the app removes the job, and the sales of the
 * page are still its sales when it takes payments again.
 */
async function rowsOf(ownerId: string, artifactId: string | null, test: boolean, ask: SalesAsk, ids: string[] | null) {
  const size = ask.all ? SALES_EXPORT : SALES_PAGE;
  const before = ask.before && (ask.before.kind === 'test') === test ? ask.before : undefined;
  const earlier: Prisma.AppPageOrderWhereInput[] = before
    ? [before.id ? { OR: [{ createdAt: { lt: before.time } }, { createdAt: before.time, id: { lt: before.id } }] } : { createdAt: { lt: before.time } }]
    : [];
  const rows = await prisma.appPageOrder.findMany({
    where: {
      ...(artifactId === null ? {} : { artifactId }),
      ownerId,
      ...(ids ? { id: { in: ids } } : {}),
      AND: [FILTERS[ask.filter ?? 'all'], test ? { mode: 'test' } : LIVE, ...earlier],
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: size + 1,
    include: { connection: true },
  });
  const shown = rows.slice(0, size);
  const last = shown.at(-1);
  return { shown, next: rows.length > size && last ? `${last.createdAt.toISOString()}_${last.id}` : null };
}

/** What was taken, less what was given back. A part refund the service names no amount for cannot be taken off: the sale says "part refunded". */
async function statsOf(ownerId: string, artifactId: string | null, today: Date, week: Date): Promise<SalesStats> {
  const kept: Prisma.AppPageOrderWhereInput = { ...(artifactId === null ? {} : { artifactId }), ownerId, status: 'paid', AND: [LIVE, NOT_ALL_BACK] };
  const since = async (from: Date): Promise<SalesTotal> => {
    const sums = await prisma.appPageOrder.groupBy({ by: ['currency'], where: { ...kept, paidAt: { gte: from } }, _count: { _all: true }, _sum: { amountMinor: true, refundedMinor: true } });
    return {
      count: sums.reduce((all, one) => all + one._count._all, 0),
      totals: sums.map((one) => ({ currency: one.currency, amount: minorToText((one._sum.amountMinor ?? 0) - (one._sum.refundedMinor ?? 0), one.currency) })),
    };
  };
  const [day, sevenDays, waiting] = await Promise.all([
    since(today),
    since(week),
    prisma.appPageOrder.aggregate({ where: { ...kept, sentAt: null }, _count: { _all: true }, _min: { paidAt: true } }),
  ]);
  return { today: day, week: sevenDays, toSend: { count: waiting._count._all, oldest: waiting._min.paidAt?.toISOString() ?? null } };
}

/**
 * Gives a number to each real paid sale of this seller that has none, in the order they were paid: a checkout that was never paid
 * and a test payment use none up, and a sale made while an older version was still answering gets one too. Under the lock every
 * order is written under, so two readings never take one number, and in one statement, so many at once are numbered in time.
 */
async function numberSales(ownerId: string): Promise<void> {
  const unnumbered: Prisma.AppPageOrderWhereInput = { ownerId, status: 'paid', number: null, AND: [LIVE] };
  if ((await prisma.appPageOrder.count({ where: unnumbered })) === 0) return;
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`page-orders:${ownerId}`}, 0))`;
    const last = await tx.appPageOrder.aggregate({ where: { ownerId }, _max: { number: true } });
    const before = last._max.number ?? FIRST_SALE_NUMBER - 1;
    await tx.$executeRaw`
      UPDATE "app_page_orders" AS o SET "number" = counted."number"
      FROM (SELECT "id", ${before}::int + row_number() OVER (ORDER BY "paid_at", "created_at", "id") AS "number" FROM "app_page_orders"
        WHERE "owner_id" = ${ownerId} AND "status" = 'paid' AND "number" IS NULL AND "mode" IS DISTINCT FROM 'test') AS counted
      WHERE o."id" = counted."id"`;
  });
}

/** One page's sales, for its owner alone; null when it is not theirs. */
export async function pageSales(ownerId: string, jobId: string, ask: SalesAsk = {}): Promise<Sales | null> {
  const page = (await listPageJobs(ownerId, undefined, undefined, undefined, jobId))?.pages[0];
  if (!page) return null;
  await numberSales(ownerId);
  const words = ask.q?.trim().slice(0, BUYER_NAME_CHARS);
  const ids = words ? await idsMatching(ownerId, page.artifactId, words) : null;
  const now = Date.now();
  const [live, test, job, stats] = await Promise.all([
    rowsOf(ownerId, page.artifactId, false, ask, ids),
    rowsOf(ownerId, page.artifactId, true, ask, ids),
    prisma.appPageJob.findUnique({ where: { id: jobId }, include: { connection: true } }),
    statsOf(ownerId, page.artifactId, ask.today ?? new Date(now - 24 * HOUR), ask.week ?? new Date(now - 7 * 24 * HOUR)),
  ]);
  const faces = await facesOf([...live.shown, ...test.shown]);
  const list = (part: { shown: SaleRow[]; next: string | null }): SalesList => ({ orders: part.shown.map((row) => saleView(row, faces)), next: part.next });
  return { page, live: list(live), test: list(test), refundsReported: !!job && reportsRefunds(job.connection), stats };
}

/** Whether what this app's payment record shows says that money was given back. */
function reportsRefunds(connection: Parameters<typeof definitionOf>[0] & { kind: string }): boolean {
  const lookup = connection.kind === 'direct' ? definitionOf(connection)?.payment?.lookup : undefined;
  return !!(lookup?.refundPath || lookup?.refundStates?.length);
}

export type AllSales = Omit<Sales, 'page'>;

/**
 * For the "Sales" row beside the seller's apps: whether they have it (a page that takes payments now, or any order ever made of them,
 * a checkout never paid left out), and how many paid orders are still to send.
 */
export async function salesSummary(ownerId: string): Promise<{ sells: boolean; toSend: number }> {
  const [taking, order, toSend] = await Promise.all([
    prisma.appPageJob.findFirst({ where: { ownerId, status: 'active' }, select: { id: true } }),
    prisma.appPageOrder.findFirst({ where: { ownerId, ...FILTERS.all }, select: { id: true } }),
    prisma.appPageOrder.count({ where: { ownerId, status: 'paid', sentAt: null, AND: [LIVE, NOT_ALL_BACK] } }),
  ]);
  return { sells: !!(taking || order), toSend };
}

/** Everything the seller sold, from all their pages (a page that no longer takes payments included), each sale with its page's name. */
export async function allSales(ownerId: string, ask: SalesAsk = {}): Promise<AllSales> {
  await numberSales(ownerId);
  const words = ask.q?.trim().slice(0, BUYER_NAME_CHARS);
  const ids = words ? await idsMatching(ownerId, null, words) : null;
  const now = Date.now();
  const [live, test, stats] = await Promise.all([
    rowsOf(ownerId, null, false, ask, ids),
    rowsOf(ownerId, null, true, ask, ids),
    statsOf(ownerId, null, ask.today ?? new Date(now - 24 * HOUR), ask.week ?? new Date(now - 7 * 24 * HOUR)),
  ]);
  const rows = [...live.shown, ...test.shown];
  const [faces, pages, jobs] = await Promise.all([
    facesOf(rows),
    prisma.artifact.findMany({ where: { id: { in: [...new Set(rows.map((row) => row.artifactId))] } }, select: { id: true, title: true } }),
    prisma.appPageJob.findMany({ where: { ownerId }, include: { connection: true } }),
  ]);
  const titles = new Map(pages.map((page) => [page.id, page.title]));
  // A sale whose app was disconnected is looked at through its page's app as it is now (`lookForRefund`)
  const reported = new Map(jobs.map((job) => [job.artifactId, reportsRefunds(job.connection)]));
  // An export holds many sales of few apps: each app's description is read once
  const byConnection = new Map<string, boolean>();
  const saysRefunds = (row: (typeof rows)[number]): boolean => {
    if (!row.connection) return reported.get(row.artifactId) ?? false;
    let says = byConnection.get(row.connection.id);
    if (says === undefined) byConnection.set(row.connection.id, (says = reportsRefunds(row.connection)));
    return says;
  };
  const list = (part: typeof live): SalesList => ({
    orders: part.shown.map((row) => ({ ...saleView(row, faces), page: titles.get(row.artifactId) ?? '', reported: saysRefunds(row) })),
    next: part.next,
  });
  return { live: list(live), test: list(test), refundsReported: [...reported.values()].includes(true), stats };
}

/** The seller marks a paid sale as sent (or takes the mark back). False when it is not a paid sale of theirs. */
export async function markSent(ownerId: string, orderId: string, sent: boolean): Promise<boolean> {
  const moved = await prisma.appPageOrder.updateMany({ where: { id: orderId, ownerId, status: 'paid' }, data: { sentAt: sent ? new Date() : null } });
  return moved.count === 1;
}

/**
 * A buyer tells the seller how to reach them, after paying: on their own newest paid order of this page, found by their own account or
 * recovery code (never by a receipt link). A field that is not sent keeps what the order already has; one sent empty is taken back from
 * every order of theirs on this page, earlier ones included, and from one still unconfirmed, so it does not show when that one is paid.
 * False when there is no paid order, or the page is gone.
 */
export async function leaveContact(input: { artifactId: string; buyerKeys: string[]; contact?: string; note?: string }): Promise<boolean> {
  if (input.buyerKeys.length === 0) return false;
  const theirs = { artifactId: input.artifactId, buyerKey: { in: input.buyerKeys } };
  const order = await prisma.appPageOrder.findFirst({
    where: { ...theirs, status: 'paid' },
    orderBy: { paidAt: 'desc' },
    select: { id: true },
  });
  if (!order) return false;
  const data = {
    ...(input.contact === undefined ? {} : { contact: cleanWords(input.contact, CONTACT_CHARS) }),
    ...(input.note === undefined ? {} : { note: cleanWords(input.note, NOTE_CHARS) }),
  };
  if (Object.keys(data).length === 0) return true;
  const takenBack = Object.fromEntries(Object.entries(data).filter(([, words]) => words === null));
  // The page's row is held, so words sent while the page is being deleted are never written back after they were erased
  return prisma.$transaction(async (tx) => {
    const page = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "artifacts" WHERE "id" = ${input.artifactId} FOR SHARE`;
    if (page.length === 0) return false;
    if (Object.keys(takenBack).length > 0) await tx.appPageOrder.updateMany({ where: theirs, data: takenBack });
    await tx.appPageOrder.update({ where: { id: order.id }, data });
    return true;
  });
}

/**
 * Whether this buyer has a contact or a note with a paid order of this page, so "Remove what I sent" is offered also after a reload.
 * Only yes or no: the words themselves are never sent back to a browser.
 */
export async function hasSentWords(artifactId: string, buyerKeys: string[]): Promise<boolean> {
  if (buyerKeys.length === 0) return false;
  const orders = await prisma.appPageOrder.count({ where: { artifactId, buyerKey: { in: buyerKeys }, status: 'paid', OR: [{ contact: { not: null } }, { note: { not: null } }] } });
  return orders > 0;
}

/** The seller says an item is sold out (or back). The row is held, so a price change at the same moment never loses the mark. False when not theirs. */
export async function setSoldOut(ownerId: string, jobId: string, itemId: string, soldOut: boolean): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "app_page_jobs" WHERE "id" = ${jobId} AND "owner_id" = ${ownerId} FOR UPDATE`;
    const job = await tx.appPageJob.findFirst({ where: { id: jobId, ownerId }, select: { items: true } });
    const items = itemsOf(job?.items);
    if (!items?.some((item) => item.id === itemId)) return false;
    await tx.appPageJob.update({ where: { id: jobId }, data: { items: items.map((item) => (item.id === itemId ? { ...item, soldOut } : item)) as unknown as Prisma.InputJsonValue } });
    return true;
  });
}

/** What the rows that count a refund look hold: a budget of their own, so these never use up the looks that confirm a buyer's payment. */
const REFUND_ROWS = 'page-refunds';
const HOUR = 3_600_000;

class NoRoom extends Error {}
/** Not looked at for a refund in the last `spacingSeconds`. */
const dueForRefundLook = (now: Date, spacingSeconds: number): Prisma.AppPageOrderWhereInput => ({ OR: [{ refundCheckedAt: null }, { refundCheckedAt: { lt: new Date(now.getTime() - spacingSeconds * 1000) } }] });

/**
 * Whether what was given back is only part of the payment: the record names an amount below the order's, or, where it names no amount,
 * a state that says "partial". Anything else that shows money given back is the whole of it. `back` is that part where the record
 * names it, for the totals.
 */
function givenBack(order: { amountMinor: number; currency: string }, shown: unknown, status: unknown): { partial: boolean; back: number | null } {
  const back = typeof shown === 'number' || typeof shown === 'string' ? amountToMinor(shown, order.currency) : null;
  if (back !== null) return back < order.amountMinor ? { partial: true, back } : { partial: false, back: null };
  return { partial: [status, shown].some((word) => typeof word === 'string' && /partial/i.test(word)), back: null };
}

/**
 * What one look for a refund came to. `changed`: what the sale holds about money given back is new. `unchanged`: asked and nothing new, or
 * there is nothing that could be asked. `unread`: the sale was just marked, or unmarked, as showing money given back that cannot be read.
 * `wait`: not asked (asked a moment ago, the hour's budget, no time left) or overtaken by a later look. `unanswered`: the service gave
 * nothing that could be read. The last two mean: look again later.
 */
export type RefundLook = 'changed' | 'unchanged' | 'unread' | 'wait' | 'unanswered';

/**
 * Asks the payment service whether a paid order has been refunded, in part or in whole. Only its own record, read with the key, for this
 * very order, marks it. One look at a time per order, spaced by `spacingSeconds`, within the same hourly numbers as payment looks.
 * `until` is when the pass this look is part of has to be over: the service is not waited on past it.
 */
export async function lookForRefund(orderId: string, spacingSeconds: number, deps: GuardDeps = {}, until?: number): Promise<RefundLook> {
  const order = await prisma.appPageOrder.findUnique({ where: { id: orderId }, include: { connection: true } });
  if (!order || order.status !== 'paid' || (order.refundedAt && !order.refundPartial)) return 'unchanged';
  // An app that was disconnected: the page's app as it is now is asked, and believed only for a record that names this very order
  const page = order.connection ? null : await prisma.appPageJob.findUnique({ where: { artifactId: order.artifactId }, include: { connection: true } });
  const connection = order.connection ?? (page && page.ownerId === order.ownerId ? page.connection : null);
  const definition = connection?.kind === 'direct' ? definitionOf(connection) : null;
  const lookup = definition?.payment?.lookup;
  let key: string | null = null;
  if (connection && lookup && (lookup.refundPath || lookup.refundStates?.length) && order.providerRef) {
    try {
      key = readKey(connection);
    } catch {
      key = null;
    }
  }
  if (!connection || !definition || !lookup || !order.providerRef || !key) {
    // Nothing can ask about this order now: it goes to the back of the line, so it never keeps others from being looked at
    await prisma.appPageOrder.updateMany({ where: { id: order.id }, data: { refundCheckedAt: new Date() } });
    return 'unchanged';
  }
  const limits = await getBrickLimits();
  const timeLeft = () => (until === undefined ? Number.POSITIVE_INFINITY : until - Date.now());
  if (timeLeft() <= 0) return 'wait';
  const now = new Date();
  const claimed = await prisma
    .$transaction(async (tx) => {
      const taken = await tx.appPageOrder.updateMany({
        where: { id: order.id, AND: [NOT_ALL_BACK, dueForRefundLook(now, spacingSeconds)] },
        data: { refundCheckedAt: now },
      });
      if (taken.count === 0) return false;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('key-calls:everyone', 0))`;
      const since = new Date(now.getTime() - HOUR);
      const [everyone, owners] = await Promise.all([
        tx.appKeyCall.count({ where: { ownerId: REFUND_ROWS, createdAt: { gte: since } } }),
        tx.appKeyCall.count({ where: { ownerId: REFUND_ROWS, callId: { startsWith: `refund:${order.ownerId}:` }, createdAt: { gte: since } } }),
      ]);
      if (everyone >= limits.keyCallsPlatform || owners >= limits.paymentLooksPerOwner) throw new NoRoom();
      await tx.appKeyCall.create({ data: { connectionId: connection.id, ownerId: REFUND_ROWS, botId: REFUND_ROWS, callId: `refund:${order.ownerId}:${order.id}:${now.getTime()}`, operation: lookup.operation.slice(0, 60), state: 'done', outcome: 'ok' } });
      return true;
    })
    .catch((error) => {
      if (error instanceof NoRoom) return false;
      throw error;
    });
  if (!claimed) return 'wait';
  // A look the pass had no time to finish gives its turn back, so the next pass asks about this order first
  const giveBack = async (): Promise<RefundLook> => {
    await prisma.appPageOrder.updateMany({ where: { id: order.id, refundCheckedAt: now }, data: { refundCheckedAt: order.refundCheckedAt } });
    return 'wait';
  };
  const whole = limits.keyCallSeconds * 1000;
  const left = timeLeft();
  if (left <= 0) return giveBack();
  let answer;
  try {
    const built = buildRequest(definition, lookup.operation, { [lookup.idParam]: order.providerRef }, key);
    answer = await guardedRequest({ ...built, timeoutMs: Math.min(whole, left), maxBytes: limits.keyAnswerKb * 1024 }, deps);
  } catch (error) {
    if (serviceDidNotAnswer(error)) {
      // A wait our own deadline cut short says nothing about the service, and one cut to less than half gives its turn back too. A service
      // that could not be reached says the same however long there was
      const cutShort = left < whole && (error as GuardError).code === 'timeout';
      // Past half the time and still nothing is the service's own slowness, and is noted
      if (cutShort && left < whole / 2) return giveBack();
      await reportKeyNoAnswer(connection.id, now);
    }
    if (error instanceof RequestError || error instanceof GuardError) return 'unanswered';
    throw error;
  }
  if (answer.status === 401 || answer.status === 403) {
    await reportConnectionSignIn(connection.id, { state: 'expired', status: answer.status }, now).catch(() => undefined);
    return 'unanswered';
  }
  if (answer.redirected || answer.truncated || answer.status < 200 || answer.status >= 300) return 'unanswered';
  await reportKeyWorked(connection.id, connection.keyVersion, now).catch(() => undefined);
  let record: unknown;
  try {
    record = pickFields(JSON.parse(answer.body), definition.operations.find((candidate) => candidate.id === lookup.operation)?.returns ?? []);
  } catch {
    return 'unanswered';
  }
  if (valueAt(record, lookup.orderPath) !== order.id) return 'unanswered';
  const states = lookup.refundStates ?? [];
  const status = valueAt(record, lookup.statusPath);
  const shown = lookup.refundPath ? valueAt(record, lookup.refundPath) : undefined;
  // What the service says in so many words, apart from any amount it names
  const stated = (typeof status === 'string' && states.includes(status)) || shown === true || (typeof shown === 'string' && states.includes(shown));
  const amount = typeof shown === 'number' || typeof shown === 'string' ? amountToMinor(shown, order.currency) : null;
  // An amount that is there and cannot be read exactly ("1e0", more decimals than the currency has, digits of another script) says
  // neither how much went back nor that all of it did, whatever the state says: no refund is saved from it, and the sale says to check
  // it at the service. A zero beside a state that says money went back cannot be read either
  const given = typeof shown === 'number' || (typeof shown === 'string' && /\p{Nd}/u.test(shown) && !states.includes(shown));
  const aboveZero = typeof shown === 'number' ? shown !== 0 : typeof shown === 'string' && /[^\P{Nd}0]/u.test(shown);
  if (amount === null && given && (stated || aboveZero)) {
    const marked = await prisma.appPageOrder.updateMany({ where: { id: order.id, refundedAt: null, refundCheckedAt: now, OR: [{ refundPartial: null }, { refundPartial: false }] }, data: { refundPartial: true } });
    return marked.count > 0 ? 'unread' : 'unanswered';
  }
  if (!stated && amount === null) {
    const cleared = await prisma.appPageOrder.updateMany({ where: { id: order.id, refundedAt: null, refundCheckedAt: now, refundPartial: true }, data: { refundPartial: null } });
    return cleared.count > 0 ? 'unread' : 'unchanged';
  }
  const { partial, back } = givenBack(order, shown, status);
  // Only the latest look writes a part, so an older one that answers late never replaces what a newer one read. All of it back is final
  const moved = await prisma.appPageOrder.updateMany({
    where: { id: order.id, ...NOT_ALL_BACK, ...(partial ? { refundCheckedAt: now } : {}) },
    data: { refundedAt: order.refundedAt ?? now, refundPartial: partial, refundedMinor: back },
  });
  if (moved.count === 0) return 'wait';
  return !order.refundedAt || order.refundPartial !== partial || order.refundedMinor !== back ? 'changed' : 'unchanged';
}

/**
 * When the seller opens a page's sales: paid orders are looked at for refunds, the ones waiting longest first, real payments before test
 * ones. One looked at within the last sixty payment-look spacings is not due yet. The whole pass stops after the time one call to a
 * service may take, so the screen is never held up by it; the next visit goes on with the rest.
 */
export async function checkRefunds(ownerId: string, jobId: string | null, deps: GuardDeps = {}): Promise<{ refunded: string[]; unread?: string[] } | null> {
  // No job named: the orders of all their pages, under the same pass limits
  const job = jobId === null ? null : await prisma.appPageJob.findFirst({ where: { id: jobId, ownerId }, select: { artifactId: true } });
  if (jobId !== null && !job) return null;
  const limits = await getBrickLimits();
  const spacing = limits.paymentCheckSeconds * 60;
  const due = (mode: Prisma.AppPageOrderWhereInput, take: number) =>
    prisma.appPageOrder.findMany({
      where: { ...(job ? { artifactId: job.artifactId } : {}), ownerId, status: 'paid', AND: [NOT_ALL_BACK, dueForRefundLook(new Date(), spacing), mode] },
      orderBy: [{ refundCheckedAt: { sort: 'asc', nulls: 'first' } }, { createdAt: 'desc' }],
      take,
      select: { id: true },
    });
  const live = await due({ OR: [{ mode: null }, { mode: { not: 'test' } }] }, SALES_PAGE);
  const test = live.length < SALES_PAGE ? await due({ mode: 'test' }, SALES_PAGE - live.length) : [];
  const until = Date.now() + limits.keyCallSeconds * 1000;
  const refunded: string[] = [];
  const unread: string[] = [];
  for (const [index, order] of [...live, ...test].entries()) {
    if (Date.now() >= until) break;
    // The first has all the time one call may take, so a service that never answers is found out and its order goes to the back of the line
    const look = await lookForRefund(order.id, spacing, deps, index === 0 ? undefined : until);
    if (look === 'changed') refunded.push(order.id);
    if (look === 'unread') unread.push(order.id);
  }
  return { refunded, ...(unread.length > 0 ? { unread } : {}) };
}
