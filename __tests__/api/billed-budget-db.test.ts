/**
 * Credit to be billed is outside the free-credit budget (Khalid, 27 Dec 2026), against a real database:
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest __tests__/api/billed-budget-db.test.ts
 */
import { randomUUID } from 'node:crypto';
import { prisma } from '@/lib/db';
import { issuedInMonth, PLATFORM_ACCOUNT_ID } from '@/lib/credit-funding';
import { ensureIssued } from '@/lib/credit-issue';
import { createGiftFor, issuerFor } from '@/lib/grants-admin';
import { saveMeterSettings } from '@/lib/meter';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const MILLION = 1_000_000;

run('billed credit and a full free-credit budget', () => {
  const made: string[] = [];
  const person = async () => {
    const row = await prisma.user.create({ data: { uuid: randomUUID(), name: 'Omar', isGuest: false, email: `${randomUUID()}@example.test` } });
    made.push(row.id);
    return row;
  };
  const give = async (userId: string, adminId: string, settlement: 'gift' | 'to_bill') =>
    createGiftFor(
      { what: 'gift', audience: { kind: 'people', userIds: [userId] }, scope: 'apps', amountMicros: 5 * MILLION, shared: false, endsAt: new Date(Date.now() + 5 * 86_400_000).toISOString(), settlement, note: settlement === 'to_bill' ? 'Agreed' : null, grantKey: randomUUID() },
      issuerFor({ id: adminId } as never, true),
    );
  const lots = (personId: string) => prisma.creditLot.findMany({ where: { personId }, select: { settlement: true } });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('gives billed credit, takes no room for gifts, and still refuses a new gift', async () => {
    const admin = await person();
    const omar = await person();
    await saveMeterSettings({ rolloutBudgetMicros: 0 }, admin.id);
    const before = await issuedInMonth(prisma, PLATFORM_ACCOUNT_ID, new Date());
    await expect(give(omar.id, admin.id, 'gift')).rejects.toThrow(/more than the funding account has left/);
    await give(omar.id, admin.id, 'to_bill');
    await ensureIssued(omar.id);
    expect(await lots(omar.id)).toEqual([{ settlement: 'to_bill' }]);
    expect(await issuedInMonth(prisma, PLATFORM_ACCOUNT_ID, new Date())).toBe(before);
  });

  it('is not kept back by an old "left out" record from earlier in the month', async () => {
    const admin = await person();
    const omar = await person();
    await saveMeterSettings({ rolloutBudgetMicros: 0 }, admin.id);
    const program = await give(omar.id, admin.id, 'to_bill');
    await prisma.creditIssueSkip.create({ data: { personId: omar.id, programId: program.programId, monthKey: new Date().toISOString().slice(0, 7), reason: 'over_budget' } });
    await ensureIssued(omar.id);
    expect(await lots(omar.id)).toEqual([{ settlement: 'to_bill' }]);
    expect(await prisma.creditIssueSkip.count({ where: { personId: omar.id } })).toBe(0);
  });
});
