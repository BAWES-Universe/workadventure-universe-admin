import { NextRequest } from 'next/server';
import { GET, POST as CHANGE } from '@/app/api/admin/decisions/route';
import { POST } from '@/app/api/admin/decisions/[slot]/route';
import { POST as CONNECT } from '@/app/api/admin/decisions/connections/route';
import { DecisionConfigError } from '@/lib/decisions/config';
import { ConnectionError, listModels, removeConnection } from '@/lib/decisions/connections';
import { decisionScreen } from '@/lib/decisions/screen';
import { TestTooDear, addAndTry, tryConnection, promoteTried } from '@/lib/decisions/setup';
import { decisionConfig } from '@/lib/decisions';
import { getSessionUser } from '@/lib/auth-session';
import { isSuperAdmin } from '@/lib/super-admin';

jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn(async () => ({ id: 'admin-1', email: 'admin@bawes.net' })) }));
jest.mock('@/lib/super-admin', () => ({ isSuperAdmin: jest.fn(() => true) }));
jest.mock('@/lib/decisions/screen', () => ({ decisionScreen: jest.fn() }));
jest.mock('@/lib/decisions/connections', () => ({
  ...jest.requireActual('@/lib/decisions/connections'),
  listModels: jest.fn(), removeConnection: jest.fn(),
}));
jest.mock('@/lib/decisions/setup', () => ({
  ...jest.requireActual('@/lib/decisions/setup'),
  addAndTry: jest.fn(), tryConnection: jest.fn(), promoteTried: jest.fn(),
}));
jest.mock('@/lib/decisions', () => ({
  decisionConfig: { view: jest.fn(), promote: jest.fn(), rollback: jest.fn(), setLimits: jest.fn(), setMonth: jest.fn(), stop: jest.fn(), watch: jest.fn(), setSure: jest.fn() },
}));

const config = decisionConfig as unknown as Record<'view' | 'promote' | 'rollback' | 'setLimits' | 'setMonth' | 'stop' | 'watch' | 'setSure', jest.Mock>;
const request = (path: string, body: unknown, headers: Record<string, string> = { 'Content-Type': 'application/json' }) =>
  new NextRequest(`http://localhost:3333/api/admin/decisions/${path}`, { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) });
const post = (slot: string, body: unknown, headers?: Record<string, string>) => POST(request(slot, body, headers), { params: Promise.resolve({ slot }) });
const connect = (body: unknown, headers?: Record<string, string>) => CONNECT(request('connections', body, headers));
const change = (body: unknown, headers: Record<string, string> = { 'Content-Type': 'application/json' }) =>
  CHANGE(new NextRequest('http://localhost:3333/api/admin/decisions', { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) }));
const read = () => GET(new NextRequest('http://localhost:3333/api/admin/decisions'));
const connection = { company: 'perplexity', key: 'pplx-made-up-key', model: 'pplx-decider-v1.3' };

beforeEach(() => {
  jest.clearAllMocks();
  (isSuperAdmin as jest.Mock).mockReturnValue(true);
  (getSessionUser as jest.Mock).mockResolvedValue({ id: 'admin-1', email: 'admin@bawes.net' });
  config.view.mockResolvedValue({ slot: 'discover-check' });
  (addAndTry as jest.Mock).mockResolvedValue({ added: true, connectionId: 'conn-1', tests: [] });
  (tryConnection as jest.Mock).mockResolvedValue([]);
  (listModels as jest.Mock).mockResolvedValue([]);
});

describe('/api/admin/decisions', () => {
  it('is for super admins only, for reading and for every change', async () => {
    (isSuperAdmin as jest.Mock).mockReturnValue(false);
    expect((await read()).status).toBe(403);
    expect((await post('discover-check', { action: 'rollback', revisionId: 'r' })).status).toBe(403);
    expect((await connect({ action: 'remove', id: 'conn-1' })).status).toBe(403);
    (getSessionUser as jest.Mock).mockResolvedValue(null);
    expect((await post('discover-check', { action: 'rollback', revisionId: 'r' })).status).toBe(403);
    expect((await change({ action: 'add', ...connection, spendingLimit: '1', termsSeen: '2026-12-23' })).status).toBe(403);
    expect(config.rollback).not.toHaveBeenCalled();
    expect(removeConnection).not.toHaveBeenCalled();
    expect(addAndTry).not.toHaveBeenCalled();
    expect(decisionScreen).not.toHaveBeenCalled();
  });

  it('reads the whole screen, never stored by the browser', async () => {
    (decisionScreen as jest.Mock).mockResolvedValue({ slots: [], connections: [] });
    const response = await read();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ slots: [], connections: [] });
    expect(response.headers.get('Cache-Control')).toContain('no-store');
    (decisionScreen as jest.Mock).mockRejectedValue(new DecisionConfigError('view_unsteady', 409, 'The settings were changing while they were read.'));
    const unsteady = await read();
    expect(unsteady.status).toBe(409);
    expect((await unsteady.json()).code).toBe('view_unsteady');
  });

  it('refuses a slot it does not know, and a body it cannot read', async () => {
    expect((await post('chat-default', { action: 'rollback', revisionId: 'r' })).status).toBe(404);
    expect((await post('discover-check', 'not json')).status).toBe(400);
    for (const body of [
      { action: 'pause' }, { action: 'save', providerId: 'p', protocol: 'decision', model: 'm', policyVersion: 'p1' },
      { action: 'validate', revisionId: 'r', spendingLimit: '1' }, { action: 'promote' }, { action: 'promote', revisionId: '' },
      { action: 'stop' }, { action: 'watch' }, { action: 'rollback' },
    ]) {
      expect((await post('discover-check', body)).status).toBe(400);
    }
    expect(config.promote).not.toHaveBeenCalled();
    expect((await change('not json')).status).toBe(400);
    for (const body of [
      { action: 'pause' }, { action: 'add', ...connection }, { action: 'add', ...connection, company: 'openai', spendingLimit: '1' },
      { action: 'add', ...connection, key: 'short', spendingLimit: '1' }, { action: 'add', ...connection, spendingLimit: '1', line: 'a real line' },
      { action: 'try', connectionId: 'conn-1', jobs: [], spendingLimit: '1' }, { action: 'try', connectionId: 'conn-1', jobs: ['chat'], spendingLimit: '1' },
      { action: 'use', revisions: [] }, { action: 'use', revisions: [{ slot: 'chat-default', revisionId: 'r' }] }, { action: 'month' }, { action: 'month', amount: 5 },
    ]) {
      expect((await change(body)).status).toBe(400);
    }
    for (const call of [addAndTry, tryConnection, promoteTried, config.setMonth]) expect(call).not.toHaveBeenCalled();
  });

  it('adds and tests, tries, uses and saves the monthly amount as the signed-in super admin', async () => {
    const added = await change({ action: 'add', ...connection, spendingLimit: '0.02', termsSeen: '2026-12-23' });
    expect(await added.json()).toEqual({ added: true, connectionId: 'conn-1', tests: [] });
    expect(addAndTry).toHaveBeenCalledWith(connection, '0.02', 'admin-1');
    expect(added.headers.get('Cache-Control')).toContain('no-store');
    expect((await change({ action: 'try', connectionId: 'conn-1', jobs: ['voice'], spendingLimit: '0.02' })).status).toBe(200);
    expect(tryConnection).toHaveBeenCalledWith({ connectionId: 'conn-1', jobs: ['voice'], spendingLimit: '0.02' }, 'admin-1');
    await change({ action: 'use', revisions: [{ slot: 'voice-check', revisionId: 'rev-7' }] });
    expect(promoteTried).toHaveBeenCalledWith({ revisions: [{ slot: 'voice-check', revisionId: 'rev-7' }] }, 'admin-1');
    for (const amount of ['5', null]) {
      expect((await change({ action: 'month', amount })).status).toBe(200);
      expect(config.setMonth).toHaveBeenLastCalledWith(amount, 'admin-1');
    }
  });

  it('adds nothing when the terms were read again after the sheet showed them', async () => {
    const stale = await change({ action: 'add', ...connection, spendingLimit: '1', termsSeen: '2026-10-01' });
    expect(stale.status).toBe(409);
    expect(addAndTry).not.toHaveBeenCalled();
  });

  it('says what a test can cost when the typed amount is too little', async () => {
    (tryConnection as jest.Mock).mockRejectedValueOnce(new TestTooDear(4200));
    const refused = await change({ action: 'try', connectionId: 'conn-1', jobs: ['voice'], spendingLimit: '0.000001' });
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ code: 'limit', atMostMicros: 4200 });
  });

  it('never lets a key into a reply or a log when something unexpected happens', async () => {
    const spy = jest.spyOn(console, 'error').mockImplementation();
    (addAndTry as jest.Mock).mockRejectedValueOnce(new ConnectionError('key_refused', 400));
    const refused = await change({ action: 'add', ...connection, spendingLimit: '1', termsSeen: '2026-12-23' });
    expect(refused.status).toBe(400);
    expect((await refused.json()).code).toBe('key_refused');
    (addAndTry as jest.Mock).mockRejectedValueOnce(new Error(`401 for Bearer ${connection.key}`));
    const broken = await change({ action: 'add', ...connection, spendingLimit: '1', termsSeen: '2026-12-23' });
    expect(broken.status).toBe(500);
    expect(await broken.text()).not.toContain(connection.key);
    expect(JSON.stringify(spy.mock.calls)).not.toContain(connection.key);
    spy.mockRestore();
  });

  it('types the retries for real checks: a whole number or empty, nothing else', async () => {
    for (const body of [
      { action: 'limits' }, { action: 'limits', budget: '1', paidRejectRetries: null },
      ...[-1, 1.5, '2', 2_147_483_648].map((paidRejectRetries) => ({ action: 'limits', paidRejectRetries })),
      { action: 'limits', paidRejectRetries: null, fixture: true },
    ]) {
      expect((await post('discover-check', body)).status).toBe(400);
    }
    expect(config.setLimits).not.toHaveBeenCalled();
    for (const paidRejectRetries of [2, null]) {
      expect((await post('discover-check', { action: 'limits', paidRejectRetries })).status).toBe(200);
      expect(config.setLimits).toHaveBeenLastCalledWith('discover-check', { paidRejectRetries }, 'admin-1');
    }
  });

  it('rejects cross-origin and non-JSON requests before anything is paid for or saved', async () => {
    const paid = { action: 'try', connectionId: 'conn-1', jobs: ['voice'], spendingLimit: '1' };
    for (const [headers, status] of [[{ origin: 'https://alien.example.test', 'content-type': 'application/json' }, 403], [{ 'content-type': 'text/plain' }, 415]] as const) {
      expect((await change(paid, headers)).status).toBe(status);
      expect((await connect({ action: 'remove', id: 'conn-1' }, headers)).status).toBe(status);
    }
    expect(tryConnection).not.toHaveBeenCalled();
    expect(removeConnection).not.toHaveBeenCalled();
  });

  it('uses, stops, watches, changes how sure and goes back, as the signed-in super admin', async () => {
    await post('picture-check', { action: 'promote', revisionId: 'rev-7' });
    expect(config.promote).toHaveBeenCalledWith('picture-check', '', 'admin-1', 'rev-7');
    await post('discover-check', { action: 'stop', revisionId: 'rev-2' });
    expect(config.stop).toHaveBeenCalledWith('discover-check', 'rev-2', 'admin-1');
    await post('discover-check', { action: 'watch', revisionId: 'rev-2' });
    expect(config.watch).toHaveBeenCalledWith('discover-check', 'rev-2', 'admin-1');
    await post('voice-check', { action: 'sure', revisionId: 'rev-4', sure: 0.8 });
    expect(config.setSure).toHaveBeenCalledWith('voice-check', 'rev-4', 0.8, 'admin-1');
    for (const sure of [0.5, 1, '0.8']) expect((await post('voice-check', { action: 'sure', revisionId: 'rev-4', sure })).status).toBe(400);
    await post('discover-check', { action: 'rollback', revisionId: 'rev-3' });
    expect(config.rollback).toHaveBeenLastCalledWith('discover-check', null, 'admin-1', 'rev-3');
  });

  it('says why a change was refused, and hides anything unexpected', async () => {
    config.promote.mockRejectedValueOnce(new DecisionConfigError('no_candidate', 409, 'There is no Candidate to promote.'));
    const refused = await post('discover-check', { action: 'promote', revisionId: 'rev-1' });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: 'There is no Candidate to promote.', code: 'no_candidate' });
    const spy = jest.spyOn(console, 'error').mockImplementation();
    config.rollback.mockRejectedValueOnce(new Error('secret connection string'));
    const broken = await post('discover-check', { action: 'rollback', revisionId: 'rev-3' });
    expect(broken.status).toBe(500);
    expect(JSON.stringify(await broken.json())).not.toContain('secret');
    expect(JSON.stringify(spy.mock.calls)).not.toContain('secret');
    spy.mockRestore();
  });
});

describe('/api/admin/decisions/connections', () => {
  it('lists a company’s models and takes a connected one out, and does nothing else', async () => {
    await connect({ action: 'models', company: 'openrouter' });
    expect(listModels).toHaveBeenCalledWith('openrouter', null);
    await connect({ action: 'remove', id: 'conn-1' });
    expect(removeConnection).toHaveBeenCalledWith('conn-1', 'admin-1');
    for (const body of [{ action: 'test', ...connection }, { action: 'add', ...connection }, { action: 'models' }]) {
      expect((await connect(body)).status).toBe(400);
    }
  });
});
