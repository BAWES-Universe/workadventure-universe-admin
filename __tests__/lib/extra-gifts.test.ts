jest.mock('@/lib/db', () => ({ prisma: {} }));
jest.mock('@/lib/bot-limits', () => ({ getServerLimitsOrThrow: jest.fn() }));
jest.mock('@/lib/app-limits', () => ({ appState: jest.fn(), lockAppLimits: jest.fn() }));
jest.mock('@/lib/credit-rules', () => ({ createGiftIn: jest.fn() }));
jest.mock('@/lib/credit-store', () => ({ currentRules: jest.fn(), lockAll: jest.fn(), lockName: jest.fn() }));
jest.mock('@/lib/usage-waits', () => ({ endUsageWait: jest.fn() }));
jest.mock('@/lib/meter', () => ({ getMeterSettingsStrict: jest.fn(), getMeterSettings: jest.fn() }));

import { prisma } from '@/lib/db';
import { getServerLimitsOrThrow } from '@/lib/bot-limits';
import { appState } from '@/lib/app-limits';
import { createGiftIn } from '@/lib/credit-rules';
import { currentRules } from '@/lib/credit-store';
import { endUsageWait } from '@/lib/usage-waits';
import { getMeterSettings, getMeterSettingsStrict } from '@/lib/meter';
import { quickAllowance } from '@/lib/app-member-usage';
import { appUseHasRoom } from '@/lib/app-use-cap';
import { answerRaisedShared, decideExtra, ExtraGiftError, markGiftTold, pendingExtraRequests, pendingGiftAlerts, requestExtra } from '@/lib/extra-gifts';
import { extraRoom } from '@/lib/extra-room';

const now = new Date('2026-12-18T09:20:00.000Z');
const end = new Date('2027-01-01T00:00:00.000Z');
const input = { personId: 'person-a', product: 'apps', botId: 'brick' } as const;
const admin = { actorId: 'team', commandId: 'action', action: 'give', product: 'apps' } as const;
const meter = { appUseMemberCeilingMicros: 29, appUseCeilingMicros: 90 };
type Request = { id: string; personId: string; what: string; answeredAt: Date | null; askedByBrickId: string | null; createdAt: Date };
type RecordRow = { key: string; value: Record<string, unknown> };
const asks: Request[] = [];
const records = new Map<string, RecordRow>();
const write = (row: RecordRow) => {
  if (records.has(row.key)) throw new Error('Duplicate');
  records.set(row.key, row);
};
const db = {
  $queryRaw: jest.fn(),
  appSetting: {
    findFirst: () => null,
    findUnique: ({ where }: { where: { key: string } }) => records.get(where.key),
    findMany: ({ where }: { where: { key: { startsWith: string } } }) => [...records.values()].filter(row => row.key.startsWith(where.key.startsWith)),
    create: ({ data }: { data: RecordRow }) => write(data),
    createMany: ({ data }: { data: RecordRow[] }) => data.forEach(write),
    deleteMany: ({ where }: { where: { key: string } }) => records.delete(where.key),
  },
  meterRequest: {
    create: ({ data }: { data: Request }) => {
      const row = { ...data, id: String(asks.length), answeredAt: null };
      asks.push(row);
      return row;
    },
    findFirst: ({ where }: { where: { personId: string; what: string } }) => asks.find(row =>
      row.personId === where.personId && row.what === where.what && !row.answeredAt),
    findUnique: ({ where }: { where: { id: string } }) => asks.find(row => row.id === where.id),
    findMany: ({ where }: { where: { personId?: string; what: string | { in: string[] } } }) => asks.filter(row =>
      !row.answeredAt && (!where.personId || where.personId === row.personId) &&
      (typeof where.what === 'string' ? where.what === row.what : where.what.in.includes(row.what))),
    updateMany: ({ where, data }: { where: { id: { in: string[] } }; data: { answeredAt: Date } }) => {
      const selected = asks.filter(row => !row.answeredAt && where.id.in.includes(row.id));
      selected.forEach(row => Object.assign(row, data));
      return { count: selected.length };
    },
  },
  creditLot: { createMany: jest.fn() },
};
const alerts = () => [...records.values()].filter(row => row.key.startsWith('extra.alert.'));

beforeEach(() => {
  jest.useFakeTimers().setSystemTime(now);
  jest.clearAllMocks();
  asks.length = 0;
  records.clear();
  Object.assign(prisma, db, { $transaction: (work: (tx: typeof db) => unknown) => work(db) });
  db.$queryRaw.mockResolvedValue([{ id: input.personId }]);
  (getMeterSettingsStrict as jest.Mock).mockResolvedValue(meter);
  (getMeterSettings as jest.Mock).mockResolvedValue(meter);
  (getServerLimitsOrThrow as jest.Mock).mockResolvedValue({ bricks: { goalsShare: 40 }, fairUsage: { signedIn: 27 } });
  (appState as jest.Mock).mockResolvedValue({
    version: { active: { instantMonthlyMicros: 19, rolloutBudgetMicros: 100 } }, plan: { budget: 62 },
  });
  (createGiftIn as jest.Mock).mockResolvedValue({ programId: 'program' });
  (currentRules as jest.Mock).mockResolvedValue([{
    id: 'rule', programId: 'program', programKind: 'gift', schedule: 'once', share: 'each', version: 1, settlement: 'free',
    amount: 19, covers: ['instant_apps'], lotExpiresAt: end, fundingAccountId: 'funding-platform',
  }]);
});
afterEach(() => jest.useRealTimers());

it('opens one request per person and product, only from the owner, ending an active wait once', async () => {
  db.$queryRaw.mockResolvedValueOnce([]);
  await expect(requestExtra(input)).rejects.toThrow(ExtraGiftError);
  expect(asks).toHaveLength(0);
  const opened = await requestExtra(input);
  expect(await requestExtra({ ...input, botId: 'another' })).toEqual({ id: opened.id, created: false });
  expect(endUsageWait).toHaveBeenCalledTimes(1);
  expect(endUsageWait).toHaveBeenCalledWith(db, input.personId, 'apps', 'asked', now);
  await requestExtra({ ...input, product: 'instant' });
  expect(await pendingExtraRequests()).toEqual([
    { ...input, id: opened.id, requestedAt: now.toISOString() },
    { ...input, id: asks[1].id, product: 'instant', requestedAt: now.toISOString() },
  ]);
  expect(asks[1].what).toBe('apps');
});

it('answers only the matched request, blocks stale or conflicting retries, and keeps the delivery separate', async () => {
  const { id: requestId } = await requestExtra(input);
  await expect(decideExtra({ ...admin, requestId, product: 'goals' })).rejects.toThrow(ExtraGiftError);
  await expect(decideExtra({ ...admin, requestId, personId: 'person-b' })).rejects.toThrow(ExtraGiftError);
  const give = { ...admin, requestId };
  expect(await decideExtra(give)).toEqual({ given: 1, duplicate: false, expiresAt: end.toISOString() });
  expect(await decideExtra(give)).toMatchObject({ given: 0, duplicate: true });
  expect(await decideExtra({ ...give, commandId: 'retry' })).toMatchObject({ given: 0, duplicate: true });
  await expect(decideExtra({ ...give, action: 'everyone' })).rejects.toThrow(ExtraGiftError);
  expect(alerts()).toHaveLength(1);
  db.$queryRaw.mockResolvedValueOnce(alerts());
  const [alert] = await pendingGiftAlerts(1, now);
  expect(alert).toEqual({ ...input, id: expect.any(String), at: now.toISOString() });
  expect(alert.id).not.toContain(input.personId);
  await markGiftTold(alert.id);
  await markGiftTold(alert.id);
  expect(alerts()).toHaveLength(0);
  expect(await extraRoom(prisma, input.personId, 'apps', now)).toBe(meter.appUseMemberCeilingMicros);
  expect(await pendingExtraRequests()).toEqual([]);
});

it('applies quick gifts to the member share only, including separate grants and exact renewal', async () => {
  const give = { ...admin, personId: input.personId };
  await decideExtra(give);
  db.$queryRaw.mockResolvedValueOnce([{ used: BigInt(31), unknown: false }]);
  expect(await quickAllowance(input.personId, now)).toMatchObject({ totalMicros: 58, availableMicros: 27, renewsAt: end.toISOString() });
  db.$queryRaw.mockResolvedValue([{ total: BigInt(55), member: BigInt(55) }]);
  expect(await appUseHasRoom(input.personId, 3, now)).toBe(true);
  expect(await appUseHasRoom(input.personId, 4, now)).toBe(false);
  expect(await appUseHasRoom('person-b', 3, now)).toBe(false);
  expect(await extraRoom(prisma, input.personId, 'apps', new Date(now.getTime() - 1))).toBe(0);
  expect(await extraRoom(prisma, input.personId, 'apps', end)).toBe(0);
  db.$queryRaw.mockResolvedValueOnce([{ id: input.personId }]);
  await decideExtra({ ...give, commandId: 'another' });
  expect(await appUseHasRoom(input.personId, 4, now)).toBe(true);
  db.$queryRaw.mockResolvedValueOnce([{ total: BigInt(90), member: BigInt(55) }]);
  expect(await appUseHasRoom(input.personId, 1, now)).toBe(false);
});

it('snapshots one ordinary goals share for each member and leaves other products alone', async () => {
  const { id: requestId } = await requestExtra({ ...input, product: 'goals' });
  await requestExtra(input);
  db.$queryRaw.mockResolvedValueOnce([{ id: input.personId }, { id: 'person-b' }]);
  const give = { ...admin, action: 'everyone', product: 'goals', requestId } as const;
  expect(await decideExtra(give)).toMatchObject({ given: 2 });
  expect(await decideExtra(give)).toMatchObject({ duplicate: true });
  expect(await extraRoom(prisma, input.personId, 'goals', now)).toBe(10);
  expect(await extraRoom(prisma, 'person-b', 'goals', now)).toBe(10);
  expect(await extraRoom(prisma, input.personId, 'apps', now)).toBe(0);
  expect(await pendingExtraRequests()).toEqual([expect.objectContaining({ product: 'apps' })]);
  expect(endUsageWait).toHaveBeenLastCalledWith(db, [input.personId, 'person-b'], 'goals', 'gift', now);
  expect(alerts()).toHaveLength(2);
  expect(db.creditLot.createMany).not.toHaveBeenCalled();
});

it('issues actual Instant credit lots for the people present, with no later duplicate', async () => {
  const { id: requestId } = await requestExtra({ ...input, product: 'instant' });
  db.$queryRaw.mockResolvedValueOnce([{ id: input.personId }, { id: 'person-b' }]);
  const gift = { ...admin, action: 'everyone', product: 'instant' } as const;
  expect(await decideExtra(gift)).toMatchObject({ given: 2 });
  expect(await decideExtra({ ...gift, requestId, commandId: 'late-answer' })).toMatchObject({ duplicate: true });
  expect(createGiftIn).toHaveBeenCalledWith(db, expect.objectContaining({
    categoryId: 'instant_apps', schedule: 'once', amount: 19, lotExpiresAt: end,
    recipients: { kind: 'people', userIds: [input.personId, 'person-b'] },
  }), { userId: 'team', superAdmin: true }, now);
  expect(db.creditLot.createMany).toHaveBeenCalledTimes(1);
  expect(db.creditLot.createMany).toHaveBeenCalledWith({ data: [input.personId, 'person-b'].map(personId =>
    expect.objectContaining({ source: 'gift', personId, periodKey: 'gift', slotKey: 'gift:program', subjectKey: 'person:' + personId,
      amountMicros: BigInt(19), startsAt: now, expiresAt: end, covers: ['instant_apps'], settlement: 'free' })) });
  expect(alerts()).toHaveLength(2);
});

it('leaves requests waiting when Instant issuance would use the budget for another person', async () => {
  const { id: requestId } = await requestExtra({ ...input, product: 'instant' });
  db.$queryRaw.mockResolvedValueOnce([{ id: input.personId }, { id: 'person-b' }, { id: 'person-c' }]);
  await expect(decideExtra({ ...admin, action: 'everyone', product: 'instant', requestId })).rejects.toThrow(ExtraGiftError);
  expect(createGiftIn).not.toHaveBeenCalled();
  expect(await pendingExtraRequests()).toHaveLength(1);
  expect(alerts()).toHaveLength(0);
});

it('declines without issuing and rejects a missing recipient or unset month', async () => {
  const { id: requestId } = await requestExtra(input);
  expect(await decideExtra({ ...admin, requestId, action: 'later' })).toEqual({ given: 0, duplicate: false, expiresAt: null });
  expect(await pendingExtraRequests()).toHaveLength(0);
  db.$queryRaw.mockResolvedValueOnce([]);
  const give = { ...admin, personId: input.personId, commandId: 'give' };
  await expect(decideExtra(give)).rejects.toThrow(ExtraGiftError);
  (getMeterSettingsStrict as jest.Mock).mockResolvedValueOnce({ appUseMemberCeilingMicros: null });
  await expect(decideExtra(give)).rejects.toThrow(ExtraGiftError);
  expect(alerts()).toHaveLength(0);
  expect(await extraRoom(prisma, input.personId, 'apps', now)).toBe(0);
});

it('answers the others when one request cannot be answered after the shared limit is raised', async () => {
  await requestExtra(input);
  await requestExtra({ ...input, personId: 'person-b' });
  const log = jest.spyOn(console, 'error').mockImplementation(() => {});
  let turn = 0;
  Object.assign(prisma, {
    meterRequest: {
      ...db.meterRequest,
      updateMany: ({ where }: { where: { id: string } }) => {
        const row = asks.find(ask => ask.id === where.id)!;
        row.answeredAt = now;
        return { count: 1 };
      },
    },
    $transaction: (work: (tx: unknown) => unknown) => {
      if (turn++ === 0) throw new Error('lost the connection');
      return work(prisma);
    },
  });
  db.$queryRaw
    .mockResolvedValueOnce(asks.map(ask => ({ id: ask.id, person_id: ask.personId, bot_id: ask.askedByBrickId, need: BigInt(1) })))
    .mockResolvedValueOnce([]);
  await answerRaisedShared(now);
  expect(alerts().map(row => row.value.personId)).toEqual(['person-b']);
  expect(asks.map(ask => ask.answeredAt)).toEqual([null, now]);
  expect(log).toHaveBeenCalledWith('[Apps] Could not answer a request after the shared limit was raised:', 'lost the connection');
  log.mockRestore();
});
