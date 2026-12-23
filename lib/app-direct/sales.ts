import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { getBrickLimits } from '@/lib/bot-limits';
import { reportConnectionSignIn, reportKeyNoAnswer, reportKeyWorked } from '@/lib/tool-signin';
import { guardedRequest, GuardError, serviceDidNotAnswer, type GuardDeps } from '@/lib/app-direct/guard';
import { buildRequest, pickFields, RequestError } from '@/lib/app-direct/request';
import { readKey } from '@/lib/app-direct/connect';
import { definitionOf, listPageJobs, minorToText, valueAt, type JobSummary } from '@/lib/app-direct/pay';
import { cleanWords, CONTACT_CHARS, itemsOf, linesOf, NOTE_CHARS } from '@/lib/app-direct/items';

/**
 * The seller's side of a page's sales (item 46): what each page sold, test payments apart, refunds as the payment service shows them, what
 * the seller marked as sent, and how to reach a buyer who chose to say. Universe holds no buyer names, and nothing here moves money:
 * refunds are made in the seller's own payment service.
 */

/** How many sales are sent at a time; earlier ones are asked for with `before`. */
export const SALES_PAGE = 30;
export { CONTACT_CHARS, NOTE_CHARS };

export type SaleState = 'paid' | 'sent' | 'refunded' | 'checking' | 'cant_confirm';

export interface SaleView {
  id: string;
  state: SaleState;
  amount: string;
  currency: string;
  /** When it was paid (when Orbit learned of it), or started when it is not paid. */
  at: string;
  /** What the buyer chose to tell the seller. */
  note: string | null;
  contact: string | null;
  /** What was bought, on a page with items. */
  lines: { name: string; qty: number }[] | null;
}

export interface SalesList {
  orders: SaleView[];
  /** Ask with `before` set to this for the ones before these; null when there are none. */
  next: string | null;
}

export interface Sales {
  page: JobSummary;
  /** Payments made with a live key, or a key of no known kind. */
  live: SalesList;
  /** Payments made with a test key: no money moved. Always apart. */
  test: SalesList;
  /** Whether this page's payment service tells Universe about refunds. */
  refundsReported: boolean;
}

type SaleRow = { id: string; status: string; amountMinor: number; currency: string; createdAt: Date; paidAt: Date | null; sentAt: Date | null; refundedAt: Date | null; note: string | null; contact: string | null; items?: Prisma.JsonValue };

function stateOfSale(order: SaleRow): SaleState {
  if (order.status === 'pending') return 'checking';
  if (order.status !== 'paid') return 'cant_confirm';
  if (order.refundedAt) return 'refunded';
  return order.sentAt ? 'sent' : 'paid';
}

const saleView = (order: SaleRow): SaleView => ({
  id: order.id,
  state: stateOfSale(order),
  amount: minorToText(order.amountMinor, order.currency),
  currency: order.currency,
  at: (order.paidAt ?? order.createdAt).toISOString(),
  note: order.note,
  contact: order.contact,
  lines: linesOf(order.items)?.map(({ name, qty }) => ({ name, qty })) ?? null,
});

async function listOf(ownerId: string, jobId: string, test: boolean, before?: Date): Promise<SalesList> {
  const rows = await prisma.appPageOrder.findMany({
    where: {
      jobId,
      ownerId,
      // A checkout that was started and never paid is not a sale; one still open is being checked
      status: { in: ['paid', 'pending', 'cant_confirm'] },
      ...(test ? { mode: 'test' } : { OR: [{ mode: null }, { mode: { not: 'test' } }] }),
      ...(before ? { createdAt: { lt: before } } : {}),
    },
    orderBy: { createdAt: 'desc' },
    take: SALES_PAGE + 1,
  });
  const shown = rows.slice(0, SALES_PAGE);
  return { orders: shown.map(saleView), next: rows.length > SALES_PAGE ? shown[shown.length - 1].createdAt.toISOString() : null };
}

/** One page's sales, for its owner alone; null when it is not theirs. */
export async function pageSales(ownerId: string, jobId: string, before?: { kind: 'live' | 'test'; time: Date }): Promise<Sales | null> {
  const [page] = await listPageJobs(ownerId, undefined, undefined, jobId);
  if (!page) return null;
  const [live, test, job] = await Promise.all([
    listOf(ownerId, jobId, false, before?.kind === 'live' ? before.time : undefined),
    listOf(ownerId, jobId, true, before?.kind === 'test' ? before.time : undefined),
    prisma.appPageJob.findUnique({ where: { id: jobId }, include: { connection: true } }),
  ]);
  const lookup = job?.connection.kind === 'direct' ? definitionOf(job.connection)?.payment?.lookup : undefined;
  return { page, live, test, refundsReported: !!(lookup?.refundPath || lookup?.refundStates?.length) };
}

/** The seller marks a paid sale as sent (or takes the mark back). False when it is not a paid sale of theirs. */
export async function markSent(ownerId: string, orderId: string, sent: boolean): Promise<boolean> {
  const moved = await prisma.appPageOrder.updateMany({ where: { id: orderId, ownerId, status: 'paid' }, data: { sentAt: sent ? new Date() : null } });
  return moved.count === 1;
}

/**
 * A buyer tells the seller how to reach them, after paying: on their own newest paid order of this page, found by their own account or
 * recovery code (never by a receipt link). Empty words take it back. False when there is no such order.
 */
export async function leaveContact(input: { artifactId: string; buyerKeys: string[]; contact: string; note?: string }): Promise<boolean> {
  if (input.buyerKeys.length === 0) return false;
  const order = await prisma.appPageOrder.findFirst({
    where: { artifactId: input.artifactId, buyerKey: { in: input.buyerKeys }, status: 'paid' },
    orderBy: { paidAt: 'desc' },
    select: { id: true },
  });
  if (!order) return false;
  // A note left out keeps the one the order was made with
  await prisma.appPageOrder.update({ where: { id: order.id }, data: { contact: cleanWords(input.contact, CONTACT_CHARS), ...(input.note === undefined ? {} : { note: cleanWords(input.note, NOTE_CHARS) }) } });
  return true;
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

/**
 * Asks the payment service whether a paid order has been refunded. Only its own record, read with the key, for this very order, marks it.
 * One look at a time per order, spaced by `spacingSeconds`, within the same hourly numbers as payment looks. True when it was found refunded.
 */
export async function lookForRefund(orderId: string, spacingSeconds: number, deps: GuardDeps = {}): Promise<boolean> {
  const order = await prisma.appPageOrder.findUnique({ where: { id: orderId }, include: { connection: true } });
  if (!order || order.status !== 'paid' || order.refundedAt || !order.providerRef || order.connection?.kind !== 'direct') return false;
  const connection = order.connection;
  const definition = definitionOf(connection);
  const lookup = definition?.payment?.lookup;
  if (!definition || !lookup || !(lookup.refundPath || lookup.refundStates?.length)) return false;
  let key: string;
  try {
    key = readKey(connection);
  } catch {
    return false;
  }
  const limits = await getBrickLimits();
  const now = new Date();
  const claimed = await prisma
    .$transaction(async (tx) => {
      const taken = await tx.appPageOrder.updateMany({
        where: { id: order.id, refundedAt: null, OR: [{ refundCheckedAt: null }, { refundCheckedAt: { lt: new Date(now.getTime() - spacingSeconds * 1000) } }] },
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
  if (!claimed) return false;
  let answer;
  try {
    const built = buildRequest(definition, lookup.operation, { [lookup.idParam]: order.providerRef }, key);
    answer = await guardedRequest({ ...built, timeoutMs: limits.keyCallSeconds * 1000, maxBytes: limits.keyAnswerKb * 1024 }, deps);
  } catch (error) {
    if (serviceDidNotAnswer(error)) await reportKeyNoAnswer(connection.id, now);
    if (error instanceof RequestError || error instanceof GuardError) return false;
    throw error;
  }
  if (answer.status === 401 || answer.status === 403) {
    await reportConnectionSignIn(connection.id, { state: 'expired', status: answer.status }, now).catch(() => undefined);
    return false;
  }
  if (answer.redirected || answer.truncated || answer.status < 200 || answer.status >= 300) return false;
  await reportKeyWorked(connection.id, connection.keyVersion, now).catch(() => undefined);
  let record: unknown;
  try {
    record = pickFields(JSON.parse(answer.body), definition.operations.find((candidate) => candidate.id === lookup.operation)?.returns ?? []);
  } catch {
    return false;
  }
  if (valueAt(record, lookup.orderPath) !== order.id) return false;
  const states = lookup.refundStates ?? [];
  const status = valueAt(record, lookup.statusPath);
  const shown = lookup.refundPath ? valueAt(record, lookup.refundPath) : undefined;
  const refunded =
    (typeof status === 'string' && states.includes(status)) ||
    shown === true ||
    (typeof shown === 'number' && shown > 0) ||
    (typeof shown === 'string' && (states.includes(shown) || Number(shown) > 0));
  if (!refunded) return false;
  await prisma.appPageOrder.updateMany({ where: { id: order.id, refundedAt: null }, data: { refundedAt: now } });
  return true;
}

/**
 * When the seller opens a page's sales: the newest paid ones are looked at for refunds. Each is looked at again only after sixty of the
 * payment-look spacings, and the whole pass stops after the time one call to a service may take, so the screen is never held up by it.
 */
export async function checkRefunds(ownerId: string, jobId: string, deps: GuardDeps = {}): Promise<{ refunded: string[] } | null> {
  if (!(await prisma.appPageJob.findFirst({ where: { id: jobId, ownerId }, select: { id: true } }))) return null;
  const limits = await getBrickLimits();
  const orders = await prisma.appPageOrder.findMany({ where: { jobId, ownerId, status: 'paid', refundedAt: null }, orderBy: { createdAt: 'desc' }, take: SALES_PAGE, select: { id: true } });
  const until = Date.now() + limits.keyCallSeconds * 1000;
  const refunded: string[] = [];
  for (const order of orders) {
    if (Date.now() >= until) break;
    if (await lookForRefund(order.id, limits.paymentCheckSeconds * 60, deps)) refunded.push(order.id);
  }
  return { refunded };
}
