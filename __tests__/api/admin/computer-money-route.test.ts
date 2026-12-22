import { NextRequest } from 'next/server';
import * as route from '@/app/api/admin/computer-money/route';
import { getSessionUser } from '@/lib/auth-session';
import { readComputerMoney } from '@/lib/computer-money';

jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn() }));
jest.mock('@/lib/computer-money', () => ({ readComputerMoney: jest.fn() }));

const get = () => route.GET(new NextRequest('http://localhost:3333/api/admin/computer-money'));
afterEach(() => jest.clearAllMocks());

describe('GET /api/admin/computer-money', () => {
  it('exports only what a route file may export', () => {
    expect(Object.keys(route).sort()).toEqual(['GET', 'dynamic', 'runtime']);
  });

  it('is for super admins only', async () => {
    (getSessionUser as jest.Mock).mockResolvedValue({ id: 'u', email: 'someone@example.com' });
    expect((await get()).status).toBe(403);
    expect(readComputerMoney).not.toHaveBeenCalled();
  });

  it('answers with the look, uncached, to a super admin', async () => {
    process.env.SUPER_ADMINS = 'boss@example.com';
    (getSessionUser as jest.Mock).mockResolvedValue({ id: 'u', email: 'boss@example.com' });
    (readComputerMoney as jest.Mock).mockResolvedValue({ checkedAt: 'now' });
    const response = await get();
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ checkedAt: 'now' });
  });

  it('can only read: there is no way to change anything through it', () => {
    expect(Object.keys(route).filter((name) => ['POST', 'PATCH', 'PUT', 'DELETE'].includes(name))).toEqual([]);
  });
});
