import { NextRequest, NextResponse } from 'next/server';
import { POST } from '@/app/api/bricks/work-cards/route';
import { GET, DELETE } from '@/app/api/bricks/work-cards/[id]/route';
import { brickOwner } from '@/lib/brick-api';
import { workCardCommand, readWorkRecord, deleteWorkRecord } from '@/lib/brick-work-cards';
import { workCommand } from '@/lib/brick-work-contract';
import * as Sentry from '@sentry/nextjs';

jest.mock('@sentry/nextjs', () => ({ captureMessage: jest.fn() }));
jest.mock('@/lib/brick-work-cards', () => ({ workCardCommand: jest.fn(), readWorkRecord: jest.fn(), deleteWorkRecord: jest.fn() }));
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
