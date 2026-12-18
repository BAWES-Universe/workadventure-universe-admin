import { NextRequest } from 'next/server';
import { GET } from '@/app/api/admin/decisions/route';
import { POST } from '@/app/api/admin/decisions/[slot]/route';
import { DecisionConfigError } from '@/lib/decisions/config';
import { decisionConfig } from '@/lib/decisions';
import { getSessionUser } from '@/lib/auth-session';
import { isSuperAdmin } from '@/lib/super-admin';

jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn(async () => ({ id: 'admin-1', email: 'admin@bawes.net' })) }));
jest.mock('@/lib/super-admin', () => ({ isSuperAdmin: jest.fn(() => true) }));
jest.mock('@/lib/decisions', () => ({
  decisionConfig: { views: jest.fn(), view: jest.fn(), save: jest.fn(), validate: jest.fn(), promote: jest.fn(), rollback: jest.fn() },
}));

const config = decisionConfig as unknown as Record<'views' | 'view' | 'save' | 'validate' | 'promote' | 'rollback', jest.Mock>;
const post = (slot: string, body: unknown) =>
  POST(new NextRequest(`http://localhost:3333/api/admin/decisions/${slot}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body) }), { params: Promise.resolve({ slot }) });

describe('/api/admin/decisions', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (isSuperAdmin as jest.Mock).mockReturnValue(true);
    (getSessionUser as jest.Mock).mockResolvedValue({ id: 'admin-1', email: 'admin@bawes.net' });
    config.view.mockResolvedValue({ slot: 'discover-check', chooseProvider: true });
  });

  it('is for super admins only, for reading and for every change', async () => {
    (isSuperAdmin as jest.Mock).mockReturnValue(false);
    expect((await GET(new NextRequest('http://localhost:3333/api/admin/decisions'))).status).toBe(403);
    expect((await post('discover-check', { action: 'rollback' })).status).toBe(403);
    (getSessionUser as jest.Mock).mockResolvedValue(null);
    expect((await post('discover-check', { action: 'rollback' })).status).toBe(403);
    expect(config.rollback).not.toHaveBeenCalled();
  });

  it('lists all three slots', async () => {
    config.views.mockResolvedValue([{ slot: 'discover-check' }, { slot: 'picture-check' }, { slot: 'voice-check' }]);
    const response = await GET(new NextRequest('http://localhost:3333/api/admin/decisions'));
    expect(response.status).toBe(200);
    expect((await response.json()).slots).toHaveLength(3);
  });

  it('reading while the settings keep moving is a plain 409 with its code, not a server error', async () => {
    config.views.mockRejectedValue(new DecisionConfigError('view_unsteady', 409, 'The settings were changing while they were read.'));
    const response = await GET(new NextRequest('http://localhost:3333/api/admin/decisions'));
    expect(response.status).toBe(409);
    expect((await response.json()).code).toBe('view_unsteady');
  });

  it('refuses a slot it does not know, and a body it cannot read', async () => {
    expect((await post('chat-default', { action: 'rollback' })).status).toBe(404);
    expect((await post('discover-check', 'not json')).status).toBe(400);
    expect((await post('discover-check', { action: 'pause' })).status).toBe(400);
    expect((await post('discover-check', { action: 'switch-off' })).status).toBe(400);
    expect((await post('discover-check', { action: 'save', providerId: 'p', protocol: 'carrier-pigeon', model: 'm', policyVersion: 'p1' })).status).toBe(400);
    expect((await post('discover-check', { action: 'promote' })).status).toBe(400); // a promotion needs its evidence
    expect((await post('discover-check', { action: 'promote', evidence: '  ', revisionId: 'rev-1' })).status).toBe(400);
    expect((await post('discover-check', { action: 'promote', evidence: 'held-out report 12' })).status).toBe(400); // and the Candidate the evidence was written for
    expect((await post('discover-check', { action: 'promote', evidence: 'x', revisionId: '' })).status).toBe(400);
    expect(config.promote).not.toHaveBeenCalled();
  });

  it('accepts the measured voice revision and rejects invalid boundaries and extra fields', async () => {
    const voiceCalibration = { reportId: 'fake', clearAt: .1, sendAt: .9, deadlineMs: 400 };
    const setting = { providerId: 'server', protocol: 'decision', model: 'jev-1.16.0', policyVersion: 'test', voiceCalibration };
    expect((await post('voice-check', { action: 'save', ...setting })).status).toBe(200);
    expect(config.save).toHaveBeenCalledWith('voice-check', setting, 'admin-1');
    expect((await post('voice-check', { action: 'save', ...setting, voiceCalibration: { ...voiceCalibration, sendAt: .1 } })).status).toBe(400);
    expect((await post('voice-check', { action: 'save', ...setting, line: 'extra' })).status).toBe(400);
    expect(config.save).toHaveBeenCalledTimes(1);
  });

  it('saves, validates, promotes and rolls back as the signed-in super admin', async () => {
    expect((await post('discover-check', { action: 'save', providerId: 'prov-a', protocol: 'decision', model: 'm', policyVersion: 'p1', fallback: null })).status).toBe(200);
    expect(config.save).toHaveBeenCalledWith('discover-check', { providerId: 'prov-a', protocol: 'decision', model: 'm', policyVersion: 'p1', fallback: null }, 'admin-1');
    await post('discover-check', { action: 'validate', revisionId: 'rev-1' });
    expect(config.validate).toHaveBeenCalledWith('discover-check', 'rev-1', 'admin-1');
    await post('picture-check', { action: 'promote', evidence: 'held-out report 12', revisionId: 'rev-7' });
    expect(config.promote).toHaveBeenCalledWith('picture-check', 'held-out report 12', 'admin-1', 'rev-7');
    await post('discover-check', { action: 'rollback', note: 'misses the bar' });
    expect(config.rollback).toHaveBeenCalledWith('discover-check', 'misses the bar', 'admin-1');
    await post('discover-check', { action: 'rollback' });
    expect(config.rollback).toHaveBeenLastCalledWith('discover-check', null, 'admin-1');
  });

  it('says why a change was refused, and hides anything unexpected', async () => {
    config.promote.mockRejectedValueOnce(new DecisionConfigError('no_candidate', 409, 'There is no Candidate to promote.'));
    const refused = await post('discover-check', { action: 'promote', evidence: 'x', revisionId: 'rev-1' });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: 'There is no Candidate to promote.', code: 'no_candidate' });
    const spy = jest.spyOn(console, 'error').mockImplementation();
    config.rollback.mockRejectedValueOnce(new Error('secret connection string'));
    const broken = await post('discover-check', { action: 'rollback' });
    expect(broken.status).toBe(500);
    expect(JSON.stringify(await broken.json())).not.toContain('secret');
    expect(JSON.stringify(spy.mock.calls)).not.toContain('secret');
    spy.mockRestore();
  });
});
