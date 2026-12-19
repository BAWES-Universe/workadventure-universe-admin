import { z } from 'zod';
import { prisma } from '@/lib/db';
import { checkPublicHttpsUrl, safeGet } from '@/lib/ai-key-fetch';
import { composioMonth, readMonth, reconcileMonth, type Reconciliation } from '@/lib/composio-billing';
import { COMPOSIO_RATES_READ_ON, COMPOSIO_RATES_SOURCE } from '@/lib/composio-rates';
import { comparePriceTerms, DRIFT_EVERY_MS, unmodelled } from '@/lib/app-price-terms';

const PREFIX = 'apps.price-review.';
const reportSchema = z.object({
  checkedAt: z.string().datetime(), month: z.string(), table: z.string(), issues: z.array(z.string()),
});
type Month = NonNullable<ReturnType<typeof readMonth>>;
type CheckSources = {
  pricing: () => Promise<string>;
  records: (month: Month) => Promise<Pick<Reconciliation, 'composio' | 'callGap' | 'biggestDifferences' | 'invoice' | 'invoiceGapMicros'>>;
};

const sources: CheckSources = {
  async pricing() {
    // A public, size-limited GET. Never attach the project key or follow a redirect.
    const url = await checkPublicHttpsUrl('https://' + COMPOSIO_RATES_SOURCE);
    const result = await safeGet(url, { headers: { accept: 'text/markdown' } });
    if (!result.ok || result.status !== 200 || !result.body.trim()) throw new Error('Pricing unavailable');
    return result.body;
  },
  async records(month) {
    // Previous complete UTC month. The existing billing report reads usage through
    // the private adapter and the invoice total entered by a super admin.
    return reconcileMonth(month, await composioMonth(month));
  },
};

function closedMonth(now: Date): Month {
  const previous = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 0));
  return readMonth(previous.toISOString().slice(0, 7))!;
}

export async function checkAppPrices(now: Date, read: CheckSources = sources) {
  const month = closedMonth(now);
  const [prices, books] = await Promise.allSettled([read.pricing().then((page) => comparePriceTerms(page)), read.records(month)]);
  const issues = prices.status === 'fulfilled' ? prices.value : ['The published pricing page could not be read.'];
  if (books.status === 'rejected') {
    issues.push('Usage or invoice records could not be checked.');
  } else {
    const { composio, callGap, biggestDifferences, invoice, invoiceGapMicros } = books.value;
    if (!composio || callGap === null) issues.push('The usage report could not be read.');
    else {
      if (composio.partial || (composio.toolCalls > 0 && !composio.groups.length)) issues.push('The usage breakdown is incomplete.');
      if (callGap !== 0 || biggestDifferences.some((row) => row.ours !== row.composio)) {
        issues.push('Reported calls differ from the recorded App usage.');
      }
    }
    // Drift checks flag every difference, even below the billing report's alert thresholds.
    if (!invoice || invoiceGapMicros === null) issues.push('No invoice total is on file for this month.');
    else if (invoiceGapMicros !== 0) issues.push('The invoice differs from the estimated bill by $' + (invoiceGapMicros / 1_000_000).toFixed(6) + '.');
  }
  // Never persist raw page contents, tool names, account identifiers or error text.
  return { checkedAt: now.toISOString(), month: month.key, table: COMPOSIO_RATES_READ_ON, issues };
}

/** One claim per shared sweep period across all workers. A missing result remains visible if a worker stops. */
export async function runAppPriceCheck(now = new Date(), read: CheckSources = sources) {
  const slot = new Date(Math.floor(now.getTime() / DRIFT_EVERY_MS) * DRIFT_EVERY_MS).toISOString();
  const prefix = PREFIX + slot;
  const key = prefix + '.0';
  if (await prisma.appSetting.findUnique({ where: { key }, select: { key: true } })) return;
  const claimed = await prisma.appSetting.createMany({ data: [{ key, value: { startedAt: now.toISOString() } }], skipDuplicates: true });
  if (!claimed.count) return;
  const report = await checkAppPrices(now, read);
  await prisma.appSetting.create({ data: { key: prefix + '.1', value: report } });
}

export async function appPriceStatus(now = new Date()) {
  const latest = await prisma.appSetting.findFirst({ where: { key: { startsWith: PREFIX } }, orderBy: { key: 'desc' }, select: { value: true } });
  const checked = reportSchema.safeParse(latest?.value);
  if (!checked.success) {
    return { checkedAt: null, month: closedMonth(now).key, table: COMPOSIO_RATES_READ_ON,
      issues: [latest ? 'The latest scheduled price check has not finished.' : 'No scheduled price check has been recorded.'], unmodelled };
  }
  const report = checked.data;
  if (now.getTime() - Date.parse(report.checkedAt) > DRIFT_EVERY_MS || report.table !== COMPOSIO_RATES_READ_ON || report.month !== closedMonth(now).key) {
    report.issues.unshift('The scheduled check needs a current result.');
  }
  return { ...report, unmodelled };
}
