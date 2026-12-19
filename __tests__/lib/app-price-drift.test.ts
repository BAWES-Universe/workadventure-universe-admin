import { NextRequest } from 'next/server';
import { GET } from '@/app/api/admin/app-price-drift/route';
import { POST } from '@/app/api/instant/sweep/route';
import { prisma } from '@/lib/db';
import { getSessionUser } from '@/lib/auth-session';
import { checkPublicHttpsUrl, safeGet } from '@/lib/ai-key-fetch';
import { reconcileMonth } from '@/lib/composio-billing';
import { comparePriceTerms, DRIFT_EVERY_MS } from '@/lib/app-price-terms';
import { appPriceStatus, checkAppPrices, runAppPriceCheck } from '@/lib/app-price-drift';

jest.mock('@/lib/db', () => ({ prisma: { appSetting: {
  findUnique: jest.fn(), createMany: jest.fn(), create: jest.fn(), findFirst: jest.fn(),
} } }));
jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn() }));
jest.mock('@/lib/super-admin', () => ({ isSuperAdmin: (email: string) => email === 'team@example.test' }));
jest.mock('@/lib/ai-key-fetch', () => ({ checkPublicHttpsUrl: jest.fn(), safeGet: jest.fn() }));
jest.mock('@/lib/service-tokens', () => ({ requireServiceToken: jest.fn() }));
jest.mock('@/lib/instant/sweep', () => ({ sweepInstant: jest.fn(async () => ({ looked: 0 })) }));
jest.mock('@/lib/composio-billing', () => ({
  readMonth: (key: string) => ({ key }),
  composioMonth: jest.fn(async () => ({})),
  reconcileMonth: jest.fn(),
}));

const groups = { premium: ['examplebooks', 'example_news'], listed: ['sample_drive'], instant: [{ tool: 'SAMPLE_SEARCH', listed: '$0.002 per search' }] };
const page = [
  '### Pro: $29 / month',
  '- $29 of included usage credit',
  '- $2 in credits included for Instant Apps',
  '| Item | Hobby | Pro | Enterprise |',
  '| Tool calls: Example | 100K / month | 100K / month then $0.0003 per call | Custom |',
  '| Tool calls (all managed together) | 20K / month | 20K / month | Custom |',
  '| Connected accounts: Example | 1K | 1K included, then $0.10 per account, once | Custom |',
  '| Direct execution: Example | 10K | 10K / month, then +$0.0001 per call | Custom |',
  '| Sandbox execution: Example | 10K | 10K / month, then +$0.0001 per call | Custom |',
  '| ZDR: Example | No | +$0.0001 per call | Custom |',
  '- $0.01 credits per tool call, after the 20K included: Example News, Example Books.',
  '- $0.002 credits per tool call, after the 20K included: Sample Drive.',
  '- $0.0005 credits per tool call, after the 20K included: all other managed Apps.',
  '- From $0.01 credits per tool call: Example Maps. Charged from the first call.',
  '- Example query (SAMPLE_SEARCH): $0.002 per search.',
].join('\n');
const when = new Date('2027-01-04T00:00:00Z');
const request = () => new NextRequest('https://example.test/api/admin/app-price-drift');
const records = async () => ({
  composio: { toolCalls: 12, groups: [{ key: 'sample-action', count: 12 }] },
  callGap: 0, biggestDifferences: [], invoice: { micros: 10, enteredAt: when.toISOString() }, invoiceGapMicros: 0,
});

beforeEach(() => {
  jest.clearAllMocks();
  (prisma.appSetting.findUnique as jest.Mock).mockResolvedValue(null);
  (prisma.appSetting.createMany as jest.Mock).mockResolvedValue({ count: 1 });
  (prisma.appSetting.findFirst as jest.Mock).mockResolvedValue(null);
  (getSessionUser as jest.Mock).mockResolvedValue({ email: 'team@example.test' });
});

it('compares named rows, exact groups and allowances without guessing when the page changes', () => {
  expect(comparePriceTerms(page, groups)).toEqual([]);
  for (const changed of [
    page.replace('10K / month', '5K / month'), page.replace('Example News, ', ''),
    page.replace('$0.0003', '$0.00031'), page.replace('1K included', '2K included'),
    page.replace('ZDR:', 'Unknown:'), page.replace('Pro |', 'Unknown |'),
    page.replace('| ZDR:', '| Optional charge | No | $1 per call | Custom |\n| ZDR:'),
    page.replace('Sample Drive', 'Example Books'), page.replace('From $0.01', 'From $0.03'),
    page.replace('per search.', 'per search (discounted)'), page + '\n### Pro: $29 / month',
    page.replace('$29 of', '$30 of'), page.replace('per call | Custom', 'per minute | Custom'),
  ]) expect(comparePriceTerms(changed, groups).length).toBeGreaterThan(0);
});

it('checks a closed UTC month, even at year rollover, and reports differences below the billing thresholds', async () => {
  const report = await checkAppPrices(when, { pricing: async () => page, records: async () => ({
    ...await records(), callGap: 1, invoiceGapMicros: 1,
  }) });
  expect(report.month).toBe('2026-12');
  expect(report.issues).toContain('Reported calls differ from the recorded App usage.');
  expect(report.issues.join(' ')).toContain('$0.000001');
});

it('shows a missing invoice and unreadable sources without storing the response, exception or identifiers', async () => {
  const result = await checkAppPrices(when, { pricing: async () => { throw new Error('private error text'); },
    records: async () => ({ ...await records(), composio: null, invoice: null, invoiceGapMicros: null }) });
  expect(result.issues).toHaveLength(3);
  expect(JSON.stringify(result)).not.toContain('private');
  const missing = await checkAppPrices(when, { pricing: async () => page, records: async () => { throw new Error('secret'); } });
  expect(missing.issues).toContain('Usage or invoice records could not be checked.');
  expect(JSON.stringify(missing)).not.toContain('secret');
});

it('runs through the scheduled sweep, fetches the public page without credentials and appends a private report only once', async () => {
  (checkPublicHttpsUrl as jest.Mock).mockResolvedValue({ checked: true });
  (safeGet as jest.Mock).mockResolvedValue({ ok: true, status: 200, body: page });
  (reconcileMonth as jest.Mock).mockResolvedValue(await records());
  expect(await (await POST(request())).json()).toEqual({ looked: 0 });
  expect(safeGet).toHaveBeenCalledWith({ checked: true }, { headers: { accept: 'text/markdown' } });
  expect(prisma.appSetting.create).toHaveBeenCalledTimes(1);
  const saved = (prisma.appSetting.create as jest.Mock).mock.calls[0][0].data;
  expect(JSON.stringify(saved)).not.toMatch(/sample-action|Example News/);
  (prisma.appSetting.createMany as jest.Mock).mockResolvedValue({ count: 0 });
  await runAppPriceCheck();
  expect(safeGet).toHaveBeenCalledTimes(1);
  (prisma.appSetting.findFirst as jest.Mock).mockResolvedValue(saved);
  const response = await GET(request());
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect((await response.json()).issues.length).toBeGreaterThan(0);
  (getSessionUser as jest.Mock).mockResolvedValue({ email: 'member@example.test' });
  expect((await GET(request())).status).toBe(403);
});

it('keeps a missed check or an interrupted job visible', async () => {
  expect((await appPriceStatus(when)).issues[0]).toMatch(/No scheduled/);
  (prisma.appSetting.findFirst as jest.Mock).mockResolvedValue({ value: { startedAt: when.toISOString() } });
  expect((await appPriceStatus(when)).issues[0]).toMatch(/not finished/);
  const report = await checkAppPrices(when, { pricing: async () => page, records });
  (prisma.appSetting.findFirst as jest.Mock).mockResolvedValue({ value: report });
  expect((await appPriceStatus(new Date(when.getTime() + DRIFT_EVERY_MS + 1))).issues[0]).toMatch(/current result/);
});
