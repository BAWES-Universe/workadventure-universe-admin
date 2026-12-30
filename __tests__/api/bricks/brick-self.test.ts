/**
 * A Brick changing its own name, look or personality when its owner asks in chat: the route is for the bot server's token only,
 * and the library changes only that Brick, only for its owner, and answers what each part was before.
 */
import { NextRequest } from 'next/server';
import { POST } from '@/app/api/bots/[id]/self/route';
import { PERSONALITY_MAX, changeItself } from '@/lib/brick-self';
import { ownerAskingThrough } from '@/lib/brick-make';
import { prisma } from '@/lib/db';

jest.mock('@/lib/db', () => ({ prisma: { $transaction: jest.fn() } }));
jest.mock('@/lib/brick-make', () => ({ ...jest.requireActual('@/lib/brick-make'), ownerAskingThrough: jest.fn() }));
jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));

const owner = ownerAskingThrough as jest.Mock;
const transaction = prisma.$transaction as jest.Mock;
const queryRaw = jest.fn();
const update = jest.fn();

const BRICK_ID = '7b0f3c1e-52a4-4d0b-9a3e-6f1d2c3b4a5e';
const held = { name: 'Pixel', character_texture_id: 'brick-orange', chat_instructions: 'Keep it short.' };
const tokenBefore = process.env.BOT_SERVICE_TOKEN;

const ask = (body: unknown, token: string | null = 'bot-server-secret') =>
  POST(
    new NextRequest(`http://localhost:3333/api/bots/${BRICK_ID}/self`, {
      method: 'POST',
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id: BRICK_ID }) },
  );

beforeEach(() => {
  jest.clearAllMocks();
  process.env.BOT_SERVICE_TOKEN = 'bot-server-secret';
  owner.mockResolvedValue('owner-1');
  queryRaw.mockResolvedValue([held]);
  transaction.mockImplementation((run: (tx: unknown) => unknown) => run({ $queryRaw: queryRaw, bot: { update } }));
});
afterAll(() => {
  if (tokenBefore === undefined) delete process.env.BOT_SERVICE_TOKEN;
  else process.env.BOT_SERVICE_TOKEN = tokenBefore;
});

it('answers 401 without the bot server’s token, and nothing is asked', async () => {
  expect((await ask({ userId: 'u', name: 'New' }, 'wrong')).status).toBe(401);
  expect(owner).not.toHaveBeenCalled();
});

it('changes the name and look and answers what they were', async () => {
  const response = await ask({ userId: ' uuid-sara ', name: ' Chef ', characterTextureId: 'brick-teal' });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    changed: { name: { before: 'Pixel', after: 'Chef' }, characterTextureId: { before: 'brick-orange', after: 'brick-teal' } },
  });
  expect(owner).toHaveBeenCalledWith(BRICK_ID, 'uuid-sara');
  expect(update).toHaveBeenCalledWith({ where: { id: BRICK_ID }, data: { name: 'Chef', characterTextureId: 'brick-teal', updatedById: 'owner-1' } });
});

it('adds to the personality under what is there, and replaces it when asked to', async () => {
  const added = await changeItself(BRICK_ID, { userId: 'u', personality: { mode: 'add', text: 'Be playful.' } });
  expect(added).toEqual({ ok: true, changed: { chatInstructions: { before: 'Keep it short.', after: 'Keep it short.\n\nBe playful.' } } });
  const replaced = await changeItself(BRICK_ID, { userId: 'u', personality: { mode: 'replace', text: 'Be formal.' } });
  expect(replaced).toEqual({ ok: true, changed: { chatInstructions: { before: 'Keep it short.', after: 'Be formal.' } } });
});

it('writes nothing when nothing differs', async () => {
  const same = await changeItself(BRICK_ID, { userId: 'u', name: 'Pixel', characterTextureId: 'brick-orange' });
  expect(same).toEqual({ ok: true, changed: {} });
  expect(update).not.toHaveBeenCalled();
});

it('does not add past the length a personality may have', async () => {
  const answer = await changeItself(BRICK_ID, { userId: 'u', personality: { mode: 'add', text: 'x'.repeat(PERSONALITY_MAX) } });
  expect(answer).toMatchObject({ ok: false, status: 400 });
  expect(update).not.toHaveBeenCalled();
});

it('is not found for anyone but its owner, and for a Brick gone meanwhile', async () => {
  owner.mockResolvedValue(null);
  expect((await ask({ userId: 'someone-else', name: 'Mine' })).status).toBe(404);
  expect(transaction).not.toHaveBeenCalled();
  owner.mockResolvedValue('owner-1');
  queryRaw.mockResolvedValue([]);
  expect((await ask({ userId: 'u', name: 'Mine' })).status).toBe(404);
  expect(update).not.toHaveBeenCalled();
});

it.each([
  ['nothing to change', { userId: 'u' }],
  ['a look that is not a Brick look', { userId: 'u', characterTextureId: 'male1' }],
  ['anything else about the Brick', { userId: 'u', name: 'A', roomId: 'r' }],
  ['no person', { name: 'A' }],
])('refuses %s', async (_what, body) => {
  expect((await ask(body)).status).toBe(400);
  expect(transaction).not.toHaveBeenCalled();
});
