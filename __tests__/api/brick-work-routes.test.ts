import { NextRequest, NextResponse } from 'next/server';
import { POST } from '@/app/api/bricks/work-cards/route';
import { GET, DELETE } from '@/app/api/bricks/work-cards/[id]/route';
import { brickOwner } from '@/lib/brick-api';
import { POST as STOP } from '@/app/api/bricks/work-cards/[id]/stop/route';
import { GET as LIST } from '@/app/api/bricks/work-cards/route';
import { POST as MORE } from '@/app/api/bricks/work-cards/[id]/more/route';
import { workCardCommand, readWorkRecord, deleteWorkRecord, listOpenWork, stopWork, askMoreForWork } from '@/lib/brick-work-cards';
import { BrickAskDenied } from '@/lib/meter-requests';
import { workCommand } from '@/lib/brick-work-contract';
import * as Sentry from '@sentry/nextjs';

jest.mock('@sentry/nextjs', () => ({ captureMessage: jest.fn() }));
jest.mock('@/lib/brick-work-cards', () => ({
  workCardCommand: jest.fn(), readWorkRecord: jest.fn(), deleteWorkRecord: jest.fn(), listOpenWork: jest.fn(), stopWork: jest.fn(), askMoreForWork: jest.fn(),
}));
jest.mock('@/lib/meter-requests', () => ({ BrickAskDenied: class extends Error {} }));
jest.mock('@/lib/brick-api', () => ({
  brickOwner: jest.fn(), brickJson: (_r: unknown, body: unknown, status: number) => NextResponse.json(body, { status }),
}));
const address = 'https://orbit.test/api/bricks/work-cards';
const old = process.env.BOT_SERVICE_TOKEN;
const token = 'synthetic-only';
const post = (body: unknown, bearer = token) => POST(new NextRequest(address, {
  method: 'POST', headers: { Authorization: 'Bearer ' + bearer }, body: JSON.stringify(body),
}));
const id = '4d3782ef-bb9a-4a99-89ba-c4efabca901a';
const proof = { id, toId: 'a05bbe3f-b2be-423b-875d-c25a752a71af', claim: '25557286-a930-4048-b193-67a0e523f3b5' };
const route = { provider: 'paper', account: 'fig', model: 'clay', source: 'own-key' };
const file = { id: 'brief', name: 'brief.txt', text: 'Sample' };
const ask = { op: 'ask', fromId: id, userId: 'fig', roomId: '!origin:test', toName: 'Build', eventId: '$event', route, files: [file], ask: 'Check the page' };
const context = { params: Promise.resolve({ id }) };
beforeEach(() => {
  jest.clearAllMocks();
  process.env.BOT_SERVICE_TOKEN = token;
});
afterAll(() => {
  if (old === undefined) delete process.env.BOT_SERVICE_TOKEN;
  else process.env.BOT_SERVICE_TOKEN = old;
});
it('keeps the command path service-only, including claims', async () => {
  expect((await post({ op: 'claim' }, 'session')).status).toBe(401);
  expect(workCardCommand).not.toHaveBeenCalled();
});
it.each([
  { ...ask, route: { ...route, key: 'never' } }, { ...ask, files: [file, file] }, { ...ask, hop: 1 },
  { ...ask, roomId: '' }, { ...ask, eventId: 'generated' }, { ...ask, userId: '' },
  { op: 'check', ...proof, action: 'file' }, { op: 'check', ...proof, action: 'model' },
  { op: 'check', ...proof, action: 'app', fileId: 'brief' }, { op: 'check', ...proof, action: 'answer', route },
  { op: 'end', ...proof, reason: 'generated text' }, { op: 'claim', userId: 'fig' },
  { op: 'cleared', fromId: id }, { op: 'cleared', fromId: id, roomId: 'elsewhere' }, { op: 'cleared', fromId: id, roomId: '!origin:test', userId: 'fig' },
])('declines malformed or extended claims %# before dispatch', async body => {
  expect((await post(body)).status).toBe(400);
  expect(workCardCommand).not.toHaveBeenCalled();
});
it('binds the request and returns an explicit refusal separately from a service outage', async () => {
  (workCardCommand as jest.Mock).mockResolvedValueOnce({ ok: true, id, status: 'queued' }).mockResolvedValueOnce({ ok: false });
  const reply = await post(ask);
  expect(workCardCommand).toHaveBeenCalledWith(ask);
  expect(reply.status).toBe(200);
  expect(reply.headers.get('cache-control')).toContain('no-store');
  expect((await post({ op: 'check', ...proof, action: 'model', route })).status).toBe(409);
  expect(workCommand.safeParse({ op: 'check', ...proof, action: 'file', fileId: 'brief' }).success).toBe(true);
});
it('keeps the ask and exception out of telemetry', async () => {
  (workCardCommand as jest.Mock).mockRejectedValueOnce(new Error(ask.ask));
  const log = jest.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const response = await post(ask);
    expect(response.status).toBe(503);
    expect(Sentry.captureMessage).toHaveBeenCalled();
    expect(JSON.stringify([log.mock.calls, (Sentry.captureMessage as jest.Mock).mock.calls, await response.json()])).not.toContain(ask.ask);
  } finally { log.mockRestore(); }
});
it.each([GET, DELETE])('rejects service, unsigned and guest reads or deletion %#', async fn => {
  (brickOwner as jest.Mock).mockResolvedValueOnce({ response: NextResponse.json({}, { status: 403 }) });
  expect((await fn(new NextRequest(address), context)).status).toBe(403);
  expect(readWorkRecord).not.toHaveBeenCalled();
  expect(deleteWorkRecord).not.toHaveBeenCalled();
});
it('takes the owner from the session for both operations and does not distinguish a foreign id', async () => {
  const req = new NextRequest(address + '/' + id + '?userId=other');
  (brickOwner as jest.Mock).mockResolvedValue({ userId: 'signed' });
  (readWorkRecord as jest.Mock).mockResolvedValueOnce({ id }).mockResolvedValueOnce(null);
  (deleteWorkRecord as jest.Mock).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  const got = await GET(req, context);
  expect(readWorkRecord).toHaveBeenCalledWith('signed', id);
  expect(got.headers.get('cache-control')).toContain('no-store');
  expect(await got.json()).toEqual({ record: { id } });
  expect((await DELETE(req, context)).status).toBe(200);
  expect(deleteWorkRecord).toHaveBeenCalledWith('signed', id);
  expect((await GET(req, context)).status).toBe(404);
  expect((await DELETE(req, context)).status).toBe(404);
});
it.each([LIST, (req: NextRequest) => STOP(req, context)])('gives the list and Stop to a signed-in owner only %#', async fn => {
  (brickOwner as jest.Mock).mockResolvedValueOnce({ response: NextResponse.json({}, { status: 401 }) });
  expect((await fn(new NextRequest(address))).status).toBe(401);
  expect(listOpenWork).not.toHaveBeenCalled();
  expect(stopWork).not.toHaveBeenCalled();
});
it('lists and stops the session owner\'s own jobs, whatever the request names', async () => {
  (brickOwner as jest.Mock).mockResolvedValue({ userId: 'signed' });
  (listOpenWork as jest.Mock).mockResolvedValueOnce([{ id }]);
  (stopWork as jest.Mock).mockResolvedValueOnce('stopped').mockResolvedValueOnce(null);
  const listed = await LIST(new NextRequest(address + '?userId=other'));
  expect(listOpenWork).toHaveBeenCalledWith('signed');
  expect(listed.headers.get('cache-control')).toContain('no-store');
  expect(await listed.json()).toEqual({ cards: [{ id }] });
  const stopped = await STOP(new NextRequest(address + '/' + id + '/stop?userId=other', { method: 'POST' }), context);
  expect(stopWork).toHaveBeenCalledWith('signed', id);
  expect(await stopped.json()).toEqual({ status: 'stopped' });
  expect((await STOP(new NextRequest(address, { method: 'POST' }), context)).status).toBe(404);
});
it('says nothing of the failure when the list or Stop breaks', async () => {
  (brickOwner as jest.Mock).mockResolvedValue({ userId: 'signed' });
  (listOpenWork as jest.Mock).mockRejectedValueOnce(new Error(ask.ask));
  (stopWork as jest.Mock).mockRejectedValueOnce(new Error(ask.ask));
  for (const response of [await LIST(new NextRequest(address)), await STOP(new NextRequest(address, { method: 'POST' }), context)]) {
    expect(response.status).toBe(500);
    expect(JSON.stringify(await response.json())).not.toContain(ask.ask);
  }
  expect(JSON.stringify((Sentry.captureMessage as jest.Mock).mock.calls)).not.toContain(ask.ask);
});
it('refuses to delete a job that is still open', async () => {
  (brickOwner as jest.Mock).mockResolvedValue({ userId: 'signed' });
  (deleteWorkRecord as jest.Mock).mockResolvedValueOnce('open');
  const response = await DELETE(new NextRequest(address + '/' + id, { method: 'DELETE' }), { params: Promise.resolve({ id }) });
  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({ error: 'Stop this job before deleting it' });
});
it('asks for more only for the signed-in owner, and says when there is nothing to ask for', async () => {
  const req = () => new NextRequest(address + '/' + id + '/more', { method: 'POST' });
  (brickOwner as jest.Mock).mockResolvedValueOnce({ response: NextResponse.json({}, { status: 403 }) });
  expect((await MORE(req(), context)).status).toBe(403);
  expect(askMoreForWork).not.toHaveBeenCalled();
  (brickOwner as jest.Mock).mockResolvedValue({ userId: 'signed' });
  (askMoreForWork as jest.Mock).mockResolvedValueOnce(true).mockResolvedValueOnce(false).mockResolvedValueOnce(null)
    .mockRejectedValueOnce(new BrickAskDenied()).mockRejectedValueOnce(new Error('private words'));
  const made = await MORE(req(), context);
  expect(askMoreForWork).toHaveBeenCalledWith('signed', id);
  expect([made.status, await made.json()]).toEqual([200, { asked: true }]);
  expect(made.headers.get('cache-control')).toContain('no-store');
  expect((await MORE(req(), context)).status).toBe(409);
  expect((await MORE(req(), context)).status).toBe(404);
  expect((await MORE(req(), context)).status).toBe(404);
  const failed = await MORE(req(), context);
  expect(failed.status).toBe(500);
  expect(JSON.stringify([await failed.json(), (Sentry.captureMessage as jest.Mock).mock.calls])).not.toContain('private words');
});
