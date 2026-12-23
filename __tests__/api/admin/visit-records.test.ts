/** /api/admin/visit-records: super admins only; reads, previews and saves how long visit records are kept. */
import { NextRequest } from 'next/server';

jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn() }));
jest.mock('@/lib/super-admin', () => ({ isSuperAdmin: (email: string) => email === 'super@example.test' }));
jest.mock('@/lib/visit-retention', () => ({
  ...jest.requireActual('@/lib/visit-retention'),
  getKeepDays: jest.fn(),
  countOlderThan: jest.fn(),
  saveKeepDays: jest.fn(),
}));
jest.mock('@/lib/db', () => ({ prisma: {} }));

import { GET, PUT } from '@/app/api/admin/visit-records/route';
import { getSessionUser } from '@/lib/auth-session';
import { countOlderThan, getKeepDays, saveKeepDays } from '@/lib/visit-retention';

const get = (query = '') => GET(new NextRequest(`http://orbit.test/api/admin/visit-records${query}`));
const put = (body: string) => PUT(new NextRequest('http://orbit.test/api/admin/visit-records', { method: 'PUT', body }));

beforeEach(() => {
  jest.clearAllMocks();
  (getSessionUser as jest.Mock).mockResolvedValue({ id: 'u1', email: 'super@example.test' });
  (getKeepDays as jest.Mock).mockResolvedValue(null);
  (countOlderThan as jest.Mock).mockResolvedValue(7);
});

it('refuses everyone but a super admin, signed in or not', async () => {
  for (const user of [null, { id: 'u2', email: 'owner@example.test' }]) {
    (getSessionUser as jest.Mock).mockResolvedValue(user);
    expect((await get()).status).toBe(403);
    expect((await put('{"keepDays":1}')).status).toBe(403);
  }
  expect(saveKeepDays).not.toHaveBeenCalled();
  expect(countOlderThan).not.toHaveBeenCalled();
});

it('reads the setting, and counts only when asked to preview', async () => {
  expect(await (await get()).json()).toEqual({ keepDays: null, range: { min: 1, max: 3650 } });
  expect(countOlderThan).not.toHaveBeenCalled();
  expect(await (await get('?preview=30')).json()).toEqual({ keepDays: null, range: { min: 1, max: 3650 }, wouldDelete: 7 });
  expect(countOlderThan).toHaveBeenCalledWith(30);
  expect((await get('?preview=0')).status).toBe(400);
  expect((await get('?preview=soon')).status).toBe(400);
});

it('saves a number of days, or none to keep everything', async () => {
  expect((await put('{"keepDays":90}')).status).toBe(200);
  expect(saveKeepDays).toHaveBeenLastCalledWith(90, 'u1');
  expect((await put('{"keepDays":null}')).status).toBe(200);
  expect(saveKeepDays).toHaveBeenLastCalledWith(null, 'u1');
});

it('saves nothing it cannot read', async () => {
  for (const body of ['{}', 'null', '{"keepDays":0}', '{"keepDays":"90"}', '{"keepDays":1.5}', '{"keepDays":3651}', 'not json']) {
    expect((await put(body)).status).toBe(400);
  }
  expect(saveKeepDays).not.toHaveBeenCalled();
});
