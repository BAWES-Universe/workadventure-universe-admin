import { NextRequest } from 'next/server';
import { GET } from '@/app/api/admin/decisions/route';
import { POST } from '@/app/api/admin/decisions/[slot]/route';
import { POST as CONNECT } from '@/app/api/admin/decisions/connections/route';
import { DecisionConfigError } from '@/lib/decisions/config';
import { ConnectionError, addConnection, listModels, removeConnection, targetOf, testKey } from '@/lib/decisions/connections';
import { decisionScreen } from '@/lib/decisions/screen';
import { decisionConfig } from '@/lib/decisions';
import { getSessionUser } from '@/lib/auth-session';
import { isSuperAdmin } from '@/lib/super-admin';

jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn(async () => ({ id: 'admin-1', email: 'admin@bawes.net' })) }));
jest.mock('@/lib/super-admin', () => ({ isSuperAdmin: jest.fn(() => true) }));
jest.mock('@/lib/decisions/screen', () => ({ decisionScreen: jest.fn() }));
jest.mock('@/lib/decisions/connections', () => ({
  ...jest.requireActual('@/lib/decisions/connections'),
  targetOf: jest.fn(), listModels: jest.fn(), testKey: jest.fn(), addConnection: jest.fn(), removeConnection: jest.fn(),
}));
jest.mock('@/lib/decisions', () => ({
  decisionConfig: { view: jest.fn(), save: jest.fn(), validate: jest.fn(), promote: jest.fn(), rollback: jest.fn(), setLimits: jest.fn(), stop: jest.fn(), watch: jest.fn(), setSure: jest.fn() },
}));

const config = decisionConfig as unknown as Record<'view' | 'save' | 'validate' | 'promote' | 'rollback' | 'setLimits' | 'stop' | 'watch' | 'setSure', jest.Mock>;
const request = (path: string, body: unknown, headers: Record<string, string> = { 'Content-Type': 'application/json' }) =>
  new NextRequest(`http://localhost:3333/api/admin/decisions/${path}`, { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) });
const post = (slot: string, body: unknown, headers?: Record<string, string>) => POST(request(slot, body, headers), { params: Promise.resolve({ slot }) });
const connect = (body: unknown, headers?: Record<string, string>) => CONNECT(request('connections', body, headers));
const read = () => GET(new NextRequest('http://localhost:3333/api/admin/decisions'));
const connection = { company: 'perplexity', key: 'pplx-made-up-key', model: 'pplx-decider-v1.3' };

beforeEach(() => {
  jest.clearAllMocks();
  (isSuperAdmin as jest.Mock).mockReturnValue(true);
  (getSessionUser as jest.Mock).mockResolvedValue({ id: 'admin-1', email: 'admin@bawes.net' });
  config.view.mockResolvedValue({ slot: 'discover-check' });
  config.save.mockResolvedValue({ id: 'rev-new' });
  (targetOf as jest.Mock).mockResolvedValue({ protocol: 'decision', model: 'pplx-decider-v1.3' });
  (testKey as jest.Mock).mockResolvedValue({ right: 2, total: 2, proof: 'p' });
  (addConnection as jest.Mock).mockResolvedValue('conn-1');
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
    expect((await connect({ action: 'test', ...connection })).status).toBe(403);
    expect(config.rollback).not.toHaveBeenCalled();
    expect(removeConnection).not.toHaveBeenCalled();
    expect(testKey).not.toHaveBeenCalled();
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
    expect(config.save).not.toHaveBeenCalled();
  });

  it('tries a connected model only within a positive amount that was typed', async () => {
    for (const spendingLimit of [undefined, null, '', 1, '0', '0.000000', '-1', '1e3', '0.0000001', '9999999999999999']) {
      expect((await post('discover-check', { action: 'try', connectionId: 'conn-1', spendingLimit })).status).toBe(400);
    }
    expect((await post('discover-check', { action: 'try', connectionId: 'conn-1', spendingLimit: '1', fixture: true })).status).toBe(400);
    expect(config.validate).not.toHaveBeenCalled();
    expect((await post('discover-check', { action: 'try', connectionId: 'conn-1', spendingLimit: '0.02' })).status).toBe(200);
    expect(config.save).toHaveBeenCalledWith('discover-check', { providerId: 'conn-1', protocol: 'decision', model: 'pplx-decider-v1.3', policyVersion: 'p1' }, 'admin-1');
    expect(config.validate).toHaveBeenCalledWith('discover-check', 'rev-new', 'admin-1', '0.02');
    (targetOf as jest.Mock).mockResolvedValue(null);
    const gone = await post('voice-check', { action: 'try', connectionId: 'conn-2', spendingLimit: '1' });
    expect(gone.status).toBe(400);
    expect((await gone.json()).code).toBe('provider_not_allowed');
    expect(config.save).toHaveBeenCalledTimes(1);
  });

  it('types the budget and the retries for real checks: exact dollars or empty, a whole number or empty, nothing else', async () => {
    for (const body of [
      { action: 'limits' }, { action: 'limits', budget: '1' }, { action: 'limits', paidRejectRetries: 1 },
      ...['', 1, '0', '0.000000', '-1', '1e3', '0.0000001', '9999999999999999'].map((budget) => ({ action: 'limits', budget, paidRejectRetries: null })),
      ...[-1, 1.5, '2', 2_147_483_648].map((paidRejectRetries) => ({ action: 'limits', budget: null, paidRejectRetries })),
      { action: 'limits', budget: null, paidRejectRetries: null, fixture: true },
    ]) {
      expect((await post('discover-check', body)).status).toBe(400);
    }
    expect(config.setLimits).not.toHaveBeenCalled();
    expect((await post('discover-check', { action: 'limits', budget: '0.5', paidRejectRetries: 2 })).status).toBe(200);
    expect(config.setLimits).toHaveBeenLastCalledWith('discover-check', { budget: '0.5', paidRejectRetries: 2 }, 'admin-1');
    expect((await post('picture-check', { action: 'limits', budget: null, paidRejectRetries: null })).status).toBe(200);
    expect(config.setLimits).toHaveBeenLastCalledWith('picture-check', { budget: null, paidRejectRetries: null }, 'admin-1');
  });

  it('rejects cross-origin and non-JSON requests before anything is paid for or saved', async () => {
    const paid = { action: 'try', connectionId: 'conn-1', spendingLimit: '1' };
    for (const [headers, status] of [[{ origin: 'https://alien.example.test', 'content-type': 'application/json' }, 403], [{ 'content-type': 'text/plain' }, 415]] as const) {
      expect((await post('discover-check', paid, headers)).status).toBe(status);
      expect((await connect({ action: 'test', ...connection }, headers)).status).toBe(status);
    }
    expect(config.validate).not.toHaveBeenCalled();
    expect(testKey).not.toHaveBeenCalled();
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
  it('lists models, tests a key, adds what was tested and takes it out', async () => {
    await connect({ action: 'models', company: 'openrouter' });
    expect(listModels).toHaveBeenCalledWith('openrouter', null);
    await connect({ action: 'test', ...connection });
    expect(testKey).toHaveBeenCalledWith(connection, 'admin-1');
    const added = await connect({ action: 'add', proof: 'p', ...connection });
    expect(await added.json()).toEqual({ id: 'conn-1' });
    expect(addConnection).toHaveBeenCalledWith(connection, 'p', 'admin-1');
    await connect({ action: 'remove', id: 'conn-1' });
    expect(removeConnection).toHaveBeenCalledWith('conn-1', 'admin-1');
  });

  it('refuses an unknown company, a short key and extra fields, and adds nothing without a test', async () => {
    for (const body of [
      { action: 'test', ...connection, company: 'openai' }, { action: 'test', ...connection, key: 'short' },
      { action: 'test', ...connection, line: 'a real line' }, { action: 'add', ...connection }, { action: 'models' },
    ]) {
      expect((await connect(body)).status).toBe(400);
    }
    expect(testKey).not.toHaveBeenCalled();
    expect(addConnection).not.toHaveBeenCalled();
  });

  it('answers with a code, and never lets the key into a reply or a log', async () => {
    const spy = jest.spyOn(console, 'error').mockImplementation();
    (testKey as jest.Mock).mockRejectedValueOnce(new ConnectionError('key_refused', 400));
    const refused = await connect({ action: 'test', ...connection });
    expect(refused.status).toBe(400);
    expect((await refused.json()).code).toBe('key_refused');
    (testKey as jest.Mock).mockRejectedValueOnce(new Error(`401 for Bearer ${connection.key}`));
    const broken = await connect({ action: 'test', ...connection });
    expect(broken.status).toBe(500);
    expect(await broken.text()).not.toContain(connection.key);
    expect(JSON.stringify(spy.mock.calls)).not.toContain(connection.key);
    spy.mockRestore();
  });
});
