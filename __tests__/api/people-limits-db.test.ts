import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';

jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn() }));
jest.mock('@/lib/super-admin', () => ({ isSuperAdmin: (email: string) => email === 'operator@example.test' }));

import { getSessionUser } from '@/lib/auth-session';
import { prisma } from '@/lib/db';
import { createBrick } from '@/lib/brick-create';
import { memberUsage } from '@/lib/meter-usage';
import { saveException } from '@/lib/credit-rules';
import { askForMore } from '@/lib/meter-requests';
import { readMeterEvent } from '@/lib/meter-values';
import { recordMeterEvent, saveMeterSettings } from '@/lib/meter';
import { POST } from '@/app/api/admin/people-limits/route';

const read = (payload: unknown) => POST(new NextRequest('https://example.test/api/admin/people-limits', { method: 'POST', body: JSON.stringify(payload) }));
const session = getSessionUser as jest.Mock;
const tag = randomUUID().slice(0, 8);
const now = new Date();
const yesterday = new Date(now.getTime() - 86_400_000);
const tomorrow = new Date(now.getTime() + 86_400_000);

(process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip)('People and limits reads', () => {
  let id: string;
  let guest: string;
  let brick: string;
  let previous: number | null = null;
  beforeAll(async () => {
    const { getMeterSettingsStrict } = await import('@/lib/meter');
    previous = (await getMeterSettingsStrict()).memberAllowanceMicros;
    await saveMeterSettings({ memberAllowanceMicros: 2_000_000 }, 'admin');
    id = (await prisma.user.create({ data: { uuid: tag, name: `Lime-${tag}` } })).id;
    guest = (await prisma.user.create({ data: { uuid: `guest-${tag}`, name: `Guest-${tag}`, isGuest: true } })).id;
    brick = (await createBrick({ ownerId: id, name: 'Ocean' })).id;
    await prisma.botsAiProvider.create({ data: { providerId: tag, name: tag, type: 'openai', enabled: true } });
  });
  beforeEach(() => { session.mockResolvedValue({ email: 'operator@example.test' }); });
  afterAll(async () => {
    await prisma.grantProgram.deleteMany({ where: { createdById: id } });
    await prisma.botsAiUsage.deleteMany({ where: { providerId: tag } });
    await prisma.botsAiProvider.deleteMany({ where: { providerId: tag } });
    await prisma.replyWindow.deleteMany({ where: { key: `ua:person:${id}` } });
    await prisma.meterRequest.deleteMany({ where: { personId: id } });
    await prisma.meterEvent.deleteMany({ where: { personId: id } });
    await prisma.meterGrant.deleteMany({ where: { personId: id } });
    await prisma.meterReservation.deleteMany({ where: { personId: id } });
    await prisma.user.deleteMany({ where: { id: { in: [id, guest] } } });
    await saveMeterSettings({ memberAllowanceMicros: previous }, 'admin');
    await prisma.$disconnect();
  });

  it('denies both list and direct access to anyone without super-admin access', async () => {
    session.mockResolvedValue({ email: 'member@example.test' });
    expect((await read({ id })).status).toBe(403);
    expect((await read({ tab: 'everyone', search: tag, offset: 0 })).status).toBe(403);
    session.mockResolvedValue(null);
    expect((await read({ id })).status).toBe(403);
  });

  it('filters before paging, omits guests and rejects any attempted change', async () => {
    expect(await (await read({ tab: 'everyone', search: tag, offset: 0 })).json()).toEqual({ people: [{ id, name: `Lime-${tag}` }], more: false });
    expect((await read({ id: guest })).status).toBe(404);
    expect((await read({ id, multiplier: 2 })).status).toBe(400);
  });

  it('opens only the selected account, without issuing credit or exposing task text', async () => {
    const item = await prisma.brickItem.create({ data: { ownerId: id, botId: brick, kind: 'schedule', words: 'private-marker', cadence: {}, timeZone: 'UTC', heldSince: now, nextDueAt: tomorrow } });
    await askForMore(id, now, 'apps');
    const query = async (tab: string) => (await read({ tab, search: tag, offset: 0 })).json();
    for (const tab of ['requests', 'waiting']) expect((await query(tab)).people.map((p: { id: string }) => p.id)).toEqual([id]);
    expect((await query('exceptions')).people).toEqual([]);
    const lots = await prisma.creditLot.count({ where: { personId: id } });
    const response = await read({ id });
    expect(response.headers.get('Cache-Control')).toContain('no-store');
    const details = await response.json();
    expect(details).toMatchObject({ id, requests: [{ category: 'apps' }], waiting: [{ kind: 'schedule', name: 'Ocean' }] });
    expect(JSON.stringify(details)).not.toContain('private-marker');
    expect(await prisma.creditLot.count({ where: { personId: id } })).toBe(lots);
    expect(await prisma.replyWindow.findUnique({ where: { key: `ua:person:${id}` } })).toBeNull();
    await prisma.brickItem.update({ where: { id: item.id }, data: { state: 'paused', heldSince: null, nextDueAt: null, pausedBy: 'owner' } });
    expect((await query('waiting')).people).toEqual([]);
  });

  it('agrees with Usage on replies, held funds, spending and availability even after a hold lapses', async () => {
    await prisma.replyWindow.upsert({ where: { key: `ua:person:${id}` }, create: { key: `ua:person:${id}`, startedAt: now }, update: { startedAt: now } });
    const base = { botId: brick, providerId: tag, talkedPersonId: id, timestamp: now };
    await prisma.botsAiUsage.createMany({ data: [{ ...base, channel: 'task' }, { ...base, channel: 'dm' }, { ...base, keyOwnerId: id }, { ...base, error: true }] });
    const event = readMeterEvent({ eventId: tag, kind: 'computer_time', personId: id, personKey: `person:${id}`, botId: brick, brick: true, payerKind: 'universe', basis: 'measured', quantity: 1, unit: 'minute', costMicros: 10_000, occurredAt: now });
    if (!event.ok) throw new Error(event.error);
    await recordMeterEvent(event.value);
    await prisma.meterReservation.create({ data: { reservationKey: tag, personId: id, personKey: `person:${id}`, state: 'held', amountMicros: BigInt(240_000), createdAt: now, expiresAt: now } });
    const usage = await memberUsage(id);
    const detail = await (await read({ id })).json();
    expect(detail.chat).toEqual(usage.chat);
    expect(detail.bricks).toEqual([{ name: 'Ocean', steps: 1, chat: 1, ownKey: false }]);
    expect(detail.computer).toEqual(usage.computer);
    expect(detail.computer).toMatchObject({ heldMicros: 240_000, availableMicros: 1_750_000, spentMicros: 10_000, inProgressMicros: 0 });
  });

  it('counts a claimed step as held until a successful Universe task call accounts for that claim', async () => {
    const item = await prisma.brickItem.create({ data: { ownerId: id, botId: brick, kind: 'schedule', words: 'private-marker', cadence: {}, timeZone: 'UTC', nextDueAt: tomorrow } });
    await prisma.replyWindow.upsert({ where: { key: `ua:person:${id}` }, create: { key: `ua:person:${id}`, startedAt: now }, update: { startedAt: now } });
    const run = await prisma.brickItemRun.create({ data: { itemId: item.id, dueAt: now, revision: item.revision, leaseUntil: tomorrow } });
    const usage = { botId: brick, providerId: tag, talkedPersonId: id, timestamp: now, brickRunId: run.id, channel: 'task' };
    await prisma.botsAiUsage.create({ data: { ...usage, error: true } });
    const before = await (await read({ id })).json();
    expect(before.heldSteps).toBe(1);
    await prisma.botsAiUsage.create({ data: usage });
    const after = await (await read({ id })).json();
    expect(after.heldSteps).toBe(0);
    expect(after.countedSteps).toBe(before.countedSteps + 1);
  });

  it('uses the same reply exception as Usage and applies it to the current task share', async () => {
    const { programId } = await saveException({
      categoryId: 'universe_ai', amount: 5, schedule: 'once', recipients: { kind: 'people', userIds: [id] },
    }, { userId: id, superAdmin: true }, now);
    try {
      const list = await (await read({ tab: 'exceptions', search: tag, offset: 0 })).json();
      expect(list.people.map((p: { id: string }) => p.id)).toEqual([id]);
      const detail = await (await read({ id })).json();
      expect(detail.sources.chat).toBe('personal');
      expect(detail.chat).toEqual((await memberUsage(id)).chat);
      expect(detail.chat.replies.total).toBe(5);
      expect(detail.usualWithExtra).toBe(5);
      expect(detail.shareSteps).toBe(Math.max(1, Math.floor(detail.usualWithExtra * detail.goalsShare / 100)));
    } finally {
      await prisma.grantProgram.delete({ where: { id: programId } });
    }
  });

  it('shows zero rather than a made-up step and includes explicit replies on both views', async () => {
    const { programId } = await saveException({
      categoryId: 'universe_ai', amount: 0, schedule: 'none', recipients: { kind: 'people', userIds: [id] },
    }, { userId: id, superAdmin: true }, now);
    try {
      const none = await (await read({ id })).json();
      expect(none.shareSteps).toBe(0);
      expect(none.checkAgain).toBeNull();
      expect(none.chat).toEqual((await memberUsage(id)).chat);
      await prisma.limitExtra.create({ data: { grantKey: tag, personId: id, what: 'replies', amount: 10, givenById: id, startsAt: yesterday, endsAt: tomorrow } });
      const more = await (await read({ id })).json();
      expect(more.chat).toEqual((await memberUsage(id)).chat);
      expect(more.usualWithExtra).toBe(10);
      expect(more.shareSteps).toBe(Math.max(1, Math.floor(10 * more.goalsShare / 100)));
    } finally {
      await prisma.limitExtra.deleteMany({ where: { grantKey: tag } });
      await prisma.grantProgram.delete({ where: { id: programId } });
    }
  });

  it('includes a running exception in the list and reads the raised basis on both views', async () => {
    await prisma.meterGrant.create({ data: { personId: id, grantKey: tag, startsAt: yesterday, endsAt: tomorrow, givenById: id, settlement: 'gift', multiplier: 2 } });
    const list = await (await read({ tab: 'exceptions', search: tag, offset: 0 })).json();
    expect(list.people.map((p: { id: string }) => p.id)).toEqual([id]);
    const detail = await (await read({ id })).json();
    expect(detail.chat).toEqual((await memberUsage(id)).chat);
    expect(detail.usualWithExtra).toBe(detail.chat.replies.total);
  });
});
