/**
 * @jest-environment node
 *
 * Universe AI accounting and home notices. Run in series against a migrated
 * throwaway PostgreSQL database with ROLES_DB_TEST=yes.
 */
import { randomUUID } from 'node:crypto';
import { prisma } from '@/lib/db';
import { NextRequest } from 'next/server';
import { GET } from '@/app/api/me/notices/route';
import { getSessionUser } from '@/lib/auth-session';
import { countOpenNotices, dismissNotice, openNotices } from '@/lib/notices';
import { UNIVERSE_AI_REF } from '@/lib/universe-ai';
import { tellUniverseAiMonth, universeAiMonth } from '@/lib/universe-ai-month';
import { LANGUAGE_KEY } from '@/lib/user-preferences';

jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn() }));
jest.mock('@/lib/tool-signin', () => ({ dropOrphanedToolSignInNotices: jest.fn() }));
jest.mock('@/lib/ai-key-model-marks', () => ({ refreshStoppedNotices: jest.fn() }));

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;

run('Universe AI monthly accounting', () => {
  const tag = randomUUID();
  const previous = process.env.SUPER_ADMINS;
  const person = (name: string, isGuest = false) => ({
    id: randomUUID(), uuid: randomUUID(), email: `${name}-${tag}@example.test`, isGuest,
  });
  const english = person('english');
  const arabic = person('arabic');
  const guest = person('guest', true);
  const member = person('member');
  const users = [english, arabic, guest, member];
  const ids = users.map(({ id }) => id);
  const start = new Date('2051-12-01T00:00:00.000Z');
  const now = new Date('2051-12-30T23:59:59.999Z');
  const tomorrow = new Date('2051-12-31T00:00:00.000Z');
  const nextMonth = new Date('2052-01-01T00:00:00.000Z');
  const notices = { kind: 'universe_ai_month', userId: { in: ids } };
  const open = () => prisma.userNotice.findMany({ where: { ...notices, dismissedAt: null } });
  const spend = (costMicros: number | null, extra: {
    occurredAt?: Date; kind?: string; pool?: string; payerKind?: string; personKey?: string; unit?: string;
  } = {}) => prisma.meterEvent.create({
    data: {
      eventId: `${tag}-${randomUUID()}`, kind: 'model_call', pool: 'chat', occurredAt: start,
      personKey: `person:${member.id}`, payerKind: 'universe', quantity: 1, unit: 'call',
      costMicros, basis: costMicros === null ? 'unknown' : 'estimated', ...extra,
    },
  });

  beforeAll(async () => {
    await prisma.user.createMany({ data: users });
    await prisma.userPreference.create({ data: { userId: arabic.id, key: LANGUAGE_KEY, value: 'ar-SA' } });
  });
  beforeEach(() => {
    process.env.SUPER_ADMINS = `${english.email.toUpperCase()}, ${arabic.email}, ${guest.email}, ${english.email}`;
  });
  afterEach(async () => {
    await prisma.meterEvent.deleteMany({ where: { eventId: { startsWith: tag } } });
    await prisma.userNotice.deleteMany({ where: notices });
  });
  afterAll(async () => {
    if (previous === undefined) delete process.env.SUPER_ADMINS;
    else process.env.SUPER_ADMINS = previous;
    await prisma.bot.deleteMany({ where: { ownerId: member.id } });
    await prisma.user.deleteMany({ where: { id: { in: ids } } });
    await prisma.$disconnect();
  });

  it('counts Universe-paid chat calls and speech in the UTC month across people and guests', async () => {
    await spend(2_000_000);
    await spend(500_000, {
      occurredAt: new Date(nextMonth.getTime() - 1), kind: 'speech', unit: 'second', personKey: `guest:${tag}`,
    });
    await spend(null);
    await spend(10, { occurredAt: new Date(start.getTime() - 1) });
    await spend(11, { occurredAt: nextMonth });
    await spend(12, { payerKind: 'person' });
    await spend(null, { payerKind: 'unknown' });
    await spend(13, { pool: 'computer' });
    await spend(14, { kind: 'app_use', unit: 'use' });
    expect(await universeAiMonth(new Date(nextMonth.getTime() - 1))).toMatchObject({
      spentMicros: 2_500_000, priced: 2, unpriced: 1,
    });
    expect(await universeAiMonth(nextMonth)).toMatchObject({ spentMicros: 11, priced: 1, unpriced: 0 });
  });

  it('distinguishes no activity, unknown costs and a real zero', async () => {
    await spend(null, { payerKind: 'person' });
    expect(await universeAiMonth(now)).toMatchObject({ spentMicros: 0, priced: 0, unpriced: 0 });
    await tellUniverseAiMonth(now);
    expect(await open()).toEqual([]);
    await spend(null, { kind: 'speech', unit: 'second' });
    expect(await universeAiMonth(now)).toMatchObject({ spentMicros: null, priced: 0, unpriced: 1 });
    await tellUniverseAiMonth(now);
    const notice = (await open()).find(({ userId }) => userId === english.id);
    expect(notice?.body).toContain('No known price');
    expect(notice?.body).not.toContain('$0');
    await spend(0);
    expect(await universeAiMonth(now)).toMatchObject({ spentMicros: 0, priced: 1, unpriced: 1 });
  });

  it('tells only signed-in super admins, in their language, once even when two checks overlap', async () => {
    await spend(2_500_000);
    await spend(null);
    await Promise.all([tellUniverseAiMonth(now), tellUniverseAiMonth(now)]);
    await tellUniverseAiMonth(now);
    const rows = await open();
    expect(rows.map(({ userId }) => userId).sort()).toEqual([english.id, arabic.id].sort());
    const en = rows.find(({ userId }) => userId === english.id)!;
    const ar = rows.find(({ userId }) => userId === arabic.id)!;
    expect(en.title).toContain('Universe AI');
    expect(en.body).toContain('$2.50');
    expect(en.body).toContain('1 unpriced event');
    expect(en.href).toBe('/admin/limits');
    expect(ar.title).toMatch(/[ء-ي]/);
    expect(ar.body).toMatch(/[ء-ي]/);
    await spend(1_000_000);
    await tellUniverseAiMonth(now);
    const refreshed = (await open()).find(({ userId }) => userId === english.id);
    expect(refreshed?.id).toBe(en.id);
    expect(refreshed?.body).toContain('$3.50');
    expect(refreshed?.body).toContain('1 unpriced event');
    expect(await dismissNotice(english.id, en.id)).toBe(true);
    await spend(1_000_000);
    await tellUniverseAiMonth(now);
    expect((await open()).map(({ userId }) => userId)).toEqual([arabic.id]);
    expect(await prisma.userNotice.count({ where: notices })).toBe(2);
  });

  it('uses the current monthly notice audience for the list, first page and count between sweeps', async () => {
    await spend(1_000_000);
    const other = await prisma.userNotice.create({
      data: { userId: english.id, kind: 'other', dedupeKey: tag, title: 'Another notice', body: 'Example', createdAt: new Date(0) },
    });
    try {
      await tellUniverseAiMonth(now);
      (getSessionUser as jest.Mock).mockResolvedValue({ ...english, isSuperAdmin: true });
      const list = async () => {
        const response = await GET(new NextRequest('http://localhost:3333/api/me/notices'));
        expect(response.status).toBe(200);
        return (await response.json()).notices.map((row: { kind: string }) => row.kind);
      };
      expect(await list()).toEqual([notices.kind, 'other']);
      expect(await countOpenNotices(english.id)).toBe(2);
      process.env.SUPER_ADMINS = arabic.email;
      expect(await list()).toEqual(['other']);
      expect((await openNotices(english.id, 1)).map(({ id }) => id)).toEqual([other.id]);
      expect(await countOpenNotices(english.id)).toBe(1);
      expect(await countOpenNotices(arabic.id)).toBe(1);
      delete process.env.SUPER_ADMINS;
      expect(await openNotices(arabic.id)).toEqual([]);
      expect(await open()).toHaveLength(2);
    } finally {
      await prisma.userNotice.delete({ where: { id: other.id } });
    }
  });

  it('retires yesterday’s notice at UTC midnight and clears notices after revocation and month rollover', async () => {
    await spend(1_000_000);
    await tellUniverseAiMonth(now);
    const yesterday = (await open()).map(({ id }) => id);
    expect(yesterday).toHaveLength(2);
    await tellUniverseAiMonth(tomorrow);
    const today = await open();
    expect(today).toHaveLength(2);
    for (const row of today) expect(yesterday).not.toContain(row.id);
    process.env.SUPER_ADMINS = english.email;
    await tellUniverseAiMonth(tomorrow);
    expect((await open()).map(({ userId }) => userId)).toEqual([english.id]);
    await tellUniverseAiMonth(nextMonth);
    expect(await open()).toEqual([]);
    await spend(1, { occurredAt: nextMonth });
    await tellUniverseAiMonth(nextMonth);
    expect((await open()).map(({ body }) => body)).toEqual(['$0.000001']);
    delete process.env.SUPER_ADMINS;
    await tellUniverseAiMonth(nextMonth);
    expect(await open()).toEqual([]);
  });

  it('leaves settings, usage, reservations and due work unchanged', async () => {
    const brick = await prisma.bot.create({
      data: { ownerId: member.id, createdById: member.id, name: 'Brick', aiProviderRef: UNIVERSE_AI_REF },
    });
    const watch = await prisma.brickItem.create({
      data: {
        ownerId: member.id, botId: brick.id, kind: 'watch', words: 'Check for news', condition: 'news arrives',
        cadence: { type: 'every', minutes: 60 }, timeZone: 'Asia/Kuwait', nextDueAt: start,
      },
    });
    await spend(500_000_000);
    const snapshot = () => Promise.all([
      prisma.appSetting.findMany({ orderBy: { key: 'asc' }, select: { key: true, updatedAt: true } }),
      prisma.meterEvent.findMany({ where: { occurredAt: { gte: start, lt: nextMonth } }, orderBy: { id: 'asc' } }),
      prisma.botsAiUsage.count(), prisma.meterReservation.count(), prisma.replyWindow.count(),
      prisma.brickItem.findUniqueOrThrow({ where: { id: watch.id } }),
      prisma.brickItemRun.count({ where: { itemId: watch.id } }),
    ]);
    const before = await snapshot();
    await universeAiMonth(now);
    await tellUniverseAiMonth(now);
    expect(await snapshot()).toEqual(before);
  });
});
