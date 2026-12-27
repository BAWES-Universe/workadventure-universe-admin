/**
 * A bill said once (item 6), against a real database:
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest __tests__/api/bills-db.test.ts
 */
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { prisma } from '@/lib/db';
import { GET, POST, PUT } from '@/app/api/bots/[id]/bill/route';
import { billSaid, runningBills, takeBillToSay } from '@/lib/bills';
import { recordGrant } from '@/lib/meter-grants';
import { memberUsage } from '@/lib/meter-usage';

jest.mock('@/lib/service-tokens', () => ({ requireServiceToken: jest.fn() }));

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const DAY = 86_400_000;

run('a bill, said once', () => {
  const made: string[] = [];
  const person = async () => {
    const row = await prisma.user.create({ data: { uuid: randomUUID(), name: 'Sara', isGuest: false } });
    made.push(row.id);
    return row;
  };
  const extra = (personId: string, over: { priceCents?: number | null; settlement?: 'gift' | 'to_bill'; startsAt?: Date } = {}) =>
    recordGrant({ grantKey: randomUUID(), personId, settlement: 'to_bill', priceCents: 2000, multiplier: 5, startsAt: new Date(Date.now() - 1000), endsAt: new Date(Date.now() + 5 * DAY), givenById: personId, ...over });

  afterAll(async () => {
    await prisma.meterGrant.deleteMany({ where: { personId: { in: made } } });
    await prisma.user.deleteMany({ where: { id: { in: made } } });
    await prisma.$disconnect();
  });

  it('is taken by one caller only, and offered again only if the line never went', async () => {
    const sara = await person();
    const { grant } = await extra(sara.id);
    const now = new Date();
    const both = await Promise.all([takeBillToSay(sara.id, now), takeBillToSay(sara.id, now)]);
    const [bill] = both.filter(Boolean);
    expect(both.filter(Boolean)).toHaveLength(1);
    expect(bill).toMatchObject({ price: '$20', priceCents: 2000, until: grant.endsAt.toISOString() });
    const later = new Date(now.getTime() + 3 * 60_000);
    expect(await takeBillToSay(sara.id, later)).toMatchObject({ billKey: bill!.billKey });
    await billSaid(sara.id, bill!.billKey, 2000);
    expect(await takeBillToSay(sara.id, new Date(later.getTime() + 3 * 60_000))).toBeNull();
    // A corrected price is said once too
    await prisma.meterGrant.update({ where: { grantKey: grant.grantKey }, data: { priceCents: 2500 } });
    expect(await takeBillToSay(sara.id)).toMatchObject({ price: '$25' });
  });

  it('says nothing for a gift, a bill without a price, or one that has not started; the Usage page still lists the unpriced one', async () => {
    const sara = await person();
    await extra(sara.id, { settlement: 'gift', priceCents: null });
    await extra(sara.id, { startsAt: new Date(Date.now() + DAY) });
    await extra(sara.id, { priceCents: null });
    expect(await takeBillToSay(sara.id)).toBeNull();
    expect(await runningBills(sara.id)).toEqual([expect.objectContaining({ price: null })]);
    expect((await memberUsage(sara.id)).bills).toEqual([expect.objectContaining({ price: null })]);
  });

  it('tells only the Brick owner', async () => {
    const owner = await person();
    const other = await person();
    await extra(other.id);
    await extra(owner.id);
    const bot = await prisma.bot.create({ data: { name: 'Scout', ownerId: owner.id, createdById: owner.id } });
    const ask = async (userId: string) => (await (await POST(new NextRequest('http://x/api', { method: 'POST', body: JSON.stringify({ userId }) }), { params: Promise.resolve({ id: bot.id }) })).json()).bill;
    expect(await ask(other.uuid)).toBeNull();
    const list = async (userId: string) => (await (await GET(new NextRequest(`http://x/api?userId=${userId}`), { params: Promise.resolve({ id: bot.id }) })).json()).bills;
    expect(await list(other.uuid)).toEqual([]);
    expect(await list(owner.uuid)).toEqual([{ grantKey: expect.any(String), until: expect.any(String), price: '$20' }]);
    const bill = await ask(owner.uuid);
    expect(bill).toMatchObject({ price: '$20' });
    const told = await PUT(new NextRequest('http://x/api', { method: 'PUT', body: JSON.stringify({ userId: owner.uuid, billKey: bill.billKey, priceCents: 2000 }) }), { params: Promise.resolve({ id: bot.id }) });
    expect(told.status).toBe(200);
    expect(await prisma.billNotice.findFirst({ where: { personId: owner.id } })).toMatchObject({ toldAt: expect.any(Date) });
    await prisma.bot.delete({ where: { id: bot.id } });
  });
});
