/**
 * The limits on writing to people you don't know: only a super admin reads or changes them, and only the ones named change.
 */
import { NextRequest } from 'next/server';

jest.mock('@/lib/db', () => {
  const appSetting = { findUnique: jest.fn(), upsert: jest.fn() };
  return { prisma: { appSetting, $transaction: (work: (tx: unknown) => unknown) => work({ appSetting }) } };
});
jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn() }));
jest.mock('@/lib/super-admin', () => ({ isSuperAdmin: (email: string | null) => email === 'admin@x.test' }));

import { GET, PATCH } from '@/app/api/admin/contact-limits/route';
import { getSessionUser } from '@/lib/auth-session';
import { CONTACT_LIMITS_START } from '@/lib/contact-limit-values';
import { prisma } from '@/lib/db';

const db = prisma as unknown as { appSetting: { findUnique: jest.Mock; upsert: jest.Mock } };
const request = (body?: unknown) =>
  new NextRequest('http://localhost/api/admin/contact-limits', body === undefined ? undefined : { method: 'PATCH', body: JSON.stringify(body) });

beforeEach(() => {
  jest.clearAllMocks();
  (getSessionUser as jest.Mock).mockResolvedValue({ id: 'me', email: 'admin@x.test' });
  db.appSetting.findUnique.mockResolvedValue(null);
});

it('is closed to everyone else', async () => {
  for (const user of [null, { id: 'you', email: 'you@x.test' }]) {
    (getSessionUser as jest.Mock).mockResolvedValue(user);
    expect((await GET(request())).status).toBe(403);
    expect((await PATCH(request({ asksPerPerson: 1 }))).status).toBe(403);
  }
  expect(db.appSetting.upsert).not.toHaveBeenCalled();
});

it('changes only what is named, and answers with all of them', async () => {
  const answer = await PATCH(request({ bigUniverse: 40 }));
  expect(await answer.json()).toEqual({ limits: { ...CONTACT_LIMITS_START, bigUniverse: 40 } });
  expect(db.appSetting.upsert).toHaveBeenCalledTimes(1);
});

it('says what is wrong with a value, and saves nothing', async () => {
  const answer = await PATCH(request({ asksPerPerson: 0.5 }));
  expect(answer.status).toBe(400);
  expect(typeof (await answer.json()).error).toBe('string');
  expect(db.appSetting.upsert).not.toHaveBeenCalled();
});
