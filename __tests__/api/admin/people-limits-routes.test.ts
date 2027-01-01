import { NextRequest } from 'next/server';
import * as appUse from '@/app/api/admin/app-use/route';
import * as limits from '@/app/api/admin/limits/route';
import * as people from '@/app/api/admin/people/route';
import * as person from '@/app/api/admin/people/[id]/route';
import * as extra from '@/app/api/admin/people/[id]/extra/route';
import * as sayNoRoute from '@/app/api/admin/people/[id]/say-no/route';
import { getSessionUser } from '@/lib/auth-session';
import { getAppUseReport } from '@/lib/app-use-report';
import { getLimitsOverview } from '@/lib/limits-overview';
import { listPeople, personDetail, sayNo } from '@/lib/people-overview';
import { endPersonExtra, givePersonExtra } from '@/lib/people-extra';

jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn() }));
jest.mock('@/lib/app-use-report', () => ({ getAppUseReport: jest.fn() }));
jest.mock('@/lib/limits-overview', () => ({ getLimitsOverview: jest.fn() }));
jest.mock('@/lib/people-overview', () => ({ listPeople: jest.fn(), personDetail: jest.fn(), sayNo: jest.fn() }));
jest.mock('@/lib/people-extra', () => ({ ...jest.requireActual('@/lib/people-extra'), givePersonExtra: jest.fn(), endPersonExtra: jest.fn() }));

const url = 'http://localhost:3333/api/admin';
const params = { params: Promise.resolve({ id: 'person-1' }) };
const sent = (method: string, body: unknown) => new NextRequest(`${url}/people/person-1`, { method, body: JSON.stringify(body) });
const give = { grantKey: 'key-1', what: 'computer', amount: '5', endsAt: '2030-01-31' };

/** Every handler on the Limits and People pages, with what it would read or write if it let the caller through. */
const handlers = [
  { name: 'GET limits', call: () => limits.GET(new NextRequest(`${url}/limits`)), reaches: getLimitsOverview, status: 200 },
  { name: 'GET app-use', call: () => appUse.GET(new NextRequest(`${url}/app-use`)), reaches: getAppUseReport, status: 200 },
  { name: 'GET people', call: () => people.GET(new NextRequest(`${url}/people`)), reaches: listPeople, status: 200 },
  { name: 'GET a person', call: () => person.GET(new NextRequest(`${url}/people/person-1`), params), reaches: personDetail, status: 200 },
  { name: 'POST extra', call: () => extra.POST(sent('POST', give), params), reaches: givePersonExtra, status: 201 },
  { name: 'DELETE extra', call: () => extra.DELETE(sent('DELETE', { key: 'extra-1' }), params), reaches: endPersonExtra, status: 200 },
  { name: 'POST say-no', call: () => sayNoRoute.POST(sent('POST', { ask: 'ask-1' }), params), reaches: sayNo, status: 200 },
];

const as = (email: string | null) => (getSessionUser as jest.Mock).mockResolvedValue(email === null ? null : { id: 'u', email });

beforeAll(() => {
  process.env.SUPER_ADMINS = 'boss@example.com';
});
beforeEach(() => {
  jest.clearAllMocks();
  for (const { reaches } of handlers) (reaches as jest.Mock).mockResolvedValue({});
});

describe.each(handlers)('$name', ({ call, reaches, status }) => {
  it.each([
    ['nobody signed in', null],
    ['a person who is not a super admin', 'someone@example.com'],
  ])('refuses %s', async (_who, email) => {
    as(email);
    expect((await call()).status).toBe(403);
    expect(reaches).not.toHaveBeenCalled();
  });

  it('lets a super admin through', async () => {
    as('boss@example.com');
    expect((await call()).status).toBe(status);
    expect(reaches).toHaveBeenCalledTimes(1);
  });
});

describe('POST extra, what a super admin sends', () => {
  it.each([
    ['no grantKey', { ...give, grantKey: undefined }],
    ['an unknown what', { ...give, what: 'everything' }],
    ['an amount that is not text', { ...give, amount: 5 }],
  ])('refuses %s and gives nothing', async (_case, body) => {
    as('boss@example.com');
    expect((await extra.POST(sent('POST', body), params)).status).toBe(400);
    expect(givePersonExtra).not.toHaveBeenCalled();
  });
});
