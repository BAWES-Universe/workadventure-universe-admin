/**
 * A Brick changing its own name, look or personality when its owner asks in chat: the route is for the bot server's token only,
 * and the library changes only that Brick, only for its owner, and answers what each part was before.
 */
import { NextRequest } from 'next/server';
import { GET, POST } from '@/app/api/bots/[id]/self/route';
import { INSTRUCTIONS_MAX } from '@/lib/brick';
import { changeItself } from '@/lib/brick-self';
import { ownerAskingThrough } from '@/lib/brick-make';
import { prisma } from '@/lib/db';

jest.mock('@/lib/db', () => ({ prisma: { $transaction: jest.fn(), bot: { findFirst: jest.fn() } } }));
jest.mock('@/lib/brick-make', () => ({ ...jest.requireActual('@/lib/brick-make'), ownerAskingThrough: jest.fn() }));
jest.mock('@sentry/nextjs', () => ({ captureMessage: jest.fn() }));

const owner = ownerAskingThrough as jest.Mock;
const transaction = prisma.$transaction as jest.Mock;
const queryRaw = jest.fn();
const update = jest.fn();

const BRICK_ID = '7b0f3c1e-52a4-4d0b-9a3e-6f1d2c3b4a5e';
const held = { name: 'Pixel', character_texture_id: 'brick-orange', chat_instructions: 'Keep it short.' };
const expected = { name: held.name, characterTextureId: held.character_texture_id, chatInstructions: held.chat_instructions };
const read = (userId = 'owner', token = 'bot-server-secret') =>
  GET(new NextRequest(`http://localhost:3333/api/bots/${BRICK_ID}/self?userId=${userId}`, {
    headers: { Authorization: `Bearer ${token}` },
  }), { params: Promise.resolve({ id: BRICK_ID }) });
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
  expect((await ask({ userId: 'u', expected, name: 'New' }, 'wrong')).status).toBe(401);
  expect(owner).not.toHaveBeenCalled();
});

it('changes the name and look and answers what they were', async () => {
  const response = await ask({ userId: ' uuid-sara ', expected, name: ' Chef ', characterTextureId: 'brick-teal' });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    changed: { name: { before: 'Pixel', after: 'Chef' }, characterTextureId: { before: 'brick-orange', after: 'brick-teal' } },
  });
  expect(owner).toHaveBeenCalledWith(BRICK_ID, 'uuid-sara');
  expect(update).toHaveBeenCalledWith({ where: { id: BRICK_ID }, data: { name: 'Chef', characterTextureId: 'brick-teal', updatedById: 'owner-1' } });
});

it('adds to the personality under what is there, and replaces it when asked to', async () => {
  const added = await changeItself(BRICK_ID, { userId: 'u', expected, personality: { mode: 'add', text: 'Be playful.' } });
  expect(added).toEqual({ ok: true, changed: { chatInstructions: { before: 'Keep it short.', after: 'Keep it short.\n\nBe playful.' } } });
  const replaced = await changeItself(BRICK_ID, { userId: 'u', expected, personality: { mode: 'replace', text: 'Be formal.' } });
  expect(replaced).toEqual({ ok: true, changed: { chatInstructions: { before: 'Keep it short.', after: 'Be formal.' } } });
});

it('writes nothing when nothing differs', async () => {
  const same = await changeItself(BRICK_ID, { userId: 'u', expected, name: 'Pixel', characterTextureId: 'brick-orange' });
  expect(same).toEqual({ ok: true, changed: {} });
  expect(update).not.toHaveBeenCalled();
});

it('does not add past the length a personality may have', async () => {
  const answer = await changeItself(BRICK_ID, { userId: 'u', expected, personality: { mode: 'add', text: 'x'.repeat(INSTRUCTIONS_MAX) } });
  expect(answer).toMatchObject({ ok: false, status: 400 });
  expect(update).not.toHaveBeenCalled();
});

it('is not found for anyone but its owner, and for a Brick gone meanwhile', async () => {
  owner.mockResolvedValue(null);
  expect((await ask({ userId: 'someone-else', expected, name: 'Mine' })).status).toBe(404);
  expect(transaction).not.toHaveBeenCalled();
  owner.mockResolvedValue('owner-1');
  queryRaw.mockResolvedValue([]);
  expect((await ask({ userId: 'u', expected, name: 'Mine' })).status).toBe(404);
  expect(update).not.toHaveBeenCalled();
});

it.each([
  ['nothing to change', { userId: 'u', expected }],
  ['a look that is not a Brick look', { userId: 'u', expected, characterTextureId: 'male1' }],
  ['anything else about the Brick', { userId: 'u', expected, name: 'A', roomId: 'r' }],
  ['no person', { expected, name: 'A' }],
  ['no prior value', { userId: 'u', name: 'A' }],
  ['incomplete prior values', { userId: 'u', name: 'A', personality: { mode: 'replace', text: 'Be brief.' }, expected: { name: 'Pixel' } }],
  ['an overlong replacement', { userId: 'u', expected, personality: { mode: 'replace', text: 'x'.repeat(INSTRUCTIONS_MAX + 1) } }],
])('refuses %s', async (_what, body) => {
  expect((await ask(body)).status).toBe(400);
  expect(transaction).not.toHaveBeenCalled();
});

it('previews only the three fields of a personal Brick for its owner, without caching', async () => {
  expect((await read('owner', 'wrong')).status).toBe(401);
  expect((await read('')).status).toBe(400);
  expect(owner).not.toHaveBeenCalled();
  owner.mockResolvedValueOnce(null);
  expect((await read('someone-else')).status).toBe(404);
  expect(prisma.bot.findFirst).not.toHaveBeenCalled();
  (prisma.bot.findFirst as jest.Mock).mockResolvedValueOnce(null).mockResolvedValueOnce(expected);
  expect((await read()).status).toBe(404);
  const response = await read();
  expect(response.headers.get('cache-control')).toContain('no-store');
  expect(await response.json()).toEqual(expected);
  expect(prisma.bot.findFirst).toHaveBeenCalledWith({
    where: { id: BRICK_ID, ownerId: 'owner-1', roomId: null, deletedAt: null },
    select: { name: true, characterTextureId: true, chatInstructions: true },
  });
});

it('marks instruction changes for existing notices and counts the separator in the existing limit', async () => {
  const text = 'x'.repeat(INSTRUCTIONS_MAX - held.chat_instructions.length - 2);
  const personality = { mode: 'add', text };
  const result = await ask({ userId: 'u', expected, personality });
  expect(result.status).toBe(200);
  expect((await result.json()).changed.chatInstructions.after).toHaveLength(INSTRUCTIONS_MAX);
  expect(update).toHaveBeenCalledWith({
    where: { id: BRICK_ID },
    data: { chatInstructions: held.chat_instructions + '\n\n' + text, instructionsChangedById: 'owner-1', instructionsChangedAt: expect.any(Date), updatedById: 'owner-1' },
  });
  const refused = await ask({ userId: 'u', expected, name: 'New', personality: { mode: 'add', text: text + 'x' } });
  expect(refused.status).toBe(400);
  expect(update).toHaveBeenCalledTimes(1);
});

it.each([{ name: 'New' }, { character_texture_id: 'brick-blue' }, { chat_instructions: 'Different' }])(
  'leaves the entire edit alone when the held record differs from the preview (%j)', async (newer) => {
    queryRaw.mockResolvedValueOnce([{ ...held, ...newer }]);
    const result = await ask({ userId: 'u', expected, name: 'Chef', characterTextureId: 'brick-teal', personality: { mode: 'replace', text: 'Be brief.' } });
    expect(result.status).toBe(409);
    expect(update).not.toHaveBeenCalled();
  },
);

it('treats an unset look and no instructions as the defaults without writing a false change', async () => {
  queryRaw.mockResolvedValueOnce([{ ...held, character_texture_id: null, chat_instructions: null }]);
  const result = await ask({ userId: 'u', expected: { characterTextureId: 'brick-orange', chatInstructions: '' }, characterTextureId: 'brick-orange' });
  expect(await result.json()).toEqual({ changed: {} });
  expect(update).not.toHaveBeenCalled();
});

it.each([' x ', 'x'.repeat(INSTRUCTIONS_MAX + 1)])('leaves legacy words alone if Undo could not restore them', async (words) => {
  queryRaw.mockResolvedValueOnce([{ ...held, chat_instructions: words }]);
  const result = await ask({ userId: 'u', expected: { chatInstructions: words }, personality: { mode: 'replace', text: 'Be brief.' } });
  expect(result.status).toBe(400);
  expect(update).not.toHaveBeenCalled();
});
