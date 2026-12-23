/**
 * A Brick's model and thinking level for each kind of work, against a real database: saved through the page's route, served
 * with the Brick's AI credentials, never carried to another key or payer, and Universe AI kept to what its super admin
 * offers. Runs only with ROLES_DB_TEST=yes and a DATABASE_URL to a migrated throwaway database:
 *
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest __tests__/api/brick-work-db.test.ts
 */
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';

jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn(async () => null) }));
jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
// The providers are never asked: the list is made up, and the live check of a picked model says it answers
jest.mock('@/lib/ai-key-model-list', () => ({
  ...jest.requireActual('@/lib/ai-key-model-list'),
  keyModels: jest.fn(async () => ({ ok: true, models: ['deepseek-v4-flash', 'deepseek-v4-pro'], facts: {}, listed: true })),
}));
jest.mock('@/lib/ai-key-models', () => ({ ...jest.requireActual('@/lib/ai-key-models'), probeChat: jest.fn(async () => ({ ok: true })) }));

import { prisma } from '@/lib/db';
import { getSessionUser } from '@/lib/auth-session';
import { createBrick } from '@/lib/brick-create';
import { credentialsForBot } from '@/lib/bot-ai-credentials';
import { getServerLimits, saveServerLimits } from '@/lib/bot-limits';
import { UNIVERSE_AI_REF } from '@/lib/universe-ai';
import { GET, PATCH } from '@/app/api/me/bot-ai/route';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;

const tag = randomUUID().slice(0, 8);
const keyId = `key-${tag}`;
const otherKeyId = `key-other-${tag}`;
const serverProviderId = `srv-${tag}`;
const session = getSessionUser as jest.Mock;

let sara = '';
let omar = '';
let brickId = '';
let defaultsBefore: string[] = [];
let limitsBefore: { value: unknown } | null = null;

const as = (id: string) => session.mockResolvedValue({ id, email: `${id}@example.test`, name: 'x', isSuperAdmin: false });
const options = async () => (await GET(new NextRequest(`http://localhost/api/me/bot-ai?botId=${brickId}`))).json();
const save = async (kind: string, level: string, model: string | null = null) => {
  const response = await PATCH(new NextRequest('http://localhost/api/me/bot-ai', { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ botId: brickId, kind, model, level }) }));
  return { status: response.status, body: await response.json() };
};
const served = async () => {
  const answer = await credentialsForBot(brickId, { asker: sara });
  if (answer.status !== 200) throw new Error(answer.error);
  return answer.body as unknown as { source: string; model: string; thinking?: unknown; work?: Record<string, { model: string; thinking: unknown }> };
};

run('each kind of work, in a real database', () => {
  beforeAll(async () => {
    const person = async (name: string) => (await prisma.user.create({ data: { uuid: `${name}-${tag}`, email: `${name}-${tag}@example.test`, name } })).id;
    sara = await person('sara');
    omar = await person('omar');
    limitsBefore = await prisma.appSetting.findUnique({ where: { key: 'bot-limits' }, select: { value: true } });
    defaultsBefore = (await prisma.botsAiProvider.findMany({ where: { ownerId: null, isDefault: true }, select: { providerId: true } })).map((row) => row.providerId);
    await prisma.botsAiProvider.updateMany({ where: { providerId: { in: defaultsBefore } }, data: { isDefault: false } });
    await prisma.botsAiProvider.create({ data: { providerId: serverProviderId, name: `Server ${tag}`, type: 'openai', endpoint: 'https://api.deepseek.com', enabled: true, isDefault: true, model: 'deepseek-v4-flash' } });
    for (const providerId of [keyId, otherKeyId]) {
      await prisma.botsAiProvider.create({ data: { providerId, name: providerId, type: 'openai', endpoint: 'https://api.deepseek.com', enabled: true, ownerId: sara, model: 'deepseek-v4-flash', settings: { kind: 'deepseek' } } });
    }
    brickId = (await createBrick({ ownerId: sara, name: 'Nova' })).id;
  });

  afterAll(async () => {
    await prisma.botsAiProvider.deleteMany({ where: { providerId: { in: [serverProviderId, keyId, otherKeyId] } } });
    await prisma.botsAiProvider.updateMany({ where: { providerId: { in: defaultsBefore } }, data: { isDefault: true } });
    if (limitsBefore) await prisma.appSetting.update({ where: { key: 'bot-limits' }, data: { value: limitsBefore.value as object } });
    else await prisma.appSetting.deleteMany({ where: { key: 'bot-limits' } });
    await prisma.user.deleteMany({ where: { id: { in: [sara, omar] } } });
    await prisma.$disconnect();
  });

  beforeEach(async () => {
    await prisma.bot.update({ where: { id: brickId }, data: { aiProviderRef: keyId, aiModel: null, aiWork: undefined } });
    await prisma.$executeRaw`UPDATE "bots" SET "ai_work" = NULL WHERE "id" = ${brickId}`;
    await saveServerLimits({ universeAiThinking: 'own' }, sara);
    as(sara);
  });

  it('starts with nothing saved: every kind the same as chat, on the model’s own level, and nothing new served', async () => {
    const body = await options();
    expect(body.work.kinds).toEqual([
      { kind: 'chat', model: null, level: 'own', same: false },
      { kind: 'checks', model: null, level: 'own', same: true },
      { kind: 'files', model: null, level: 'own', same: true },
      { kind: 'computer', model: null, level: 'own', same: true },
    ]);
    expect(body.work.levels['deepseek-v4-pro']).toEqual(['own', 'quick', 'normal', 'deep']);
    const answer = await served();
    expect(answer.thinking).toBeNull();
    expect(answer.work).toBeUndefined();
  });

  it('saves a kind’s model and level and serves them beside chat’s; two kinds saved at once both stay', async () => {
    const [files, checks] = await Promise.all([save('files', 'deep', 'deepseek-v4-pro'), save('checks', 'quick')]);
    expect([files.status, checks.status]).toEqual([200, 200]);
    expect((await save('chat', 'normal')).status).toBe(200);
    const answer = await served();
    expect(answer).toMatchObject({
      source: 'own-key',
      model: 'deepseek-v4-flash',
      thinking: { effort: 'high', field: 'reasoning_effort' },
      work: {
        files: { model: 'deepseek-v4-pro', thinking: { effort: 'max', field: 'reasoning_effort' } },
        checks: { model: 'deepseek-v4-flash', thinking: { effort: 'low', field: 'reasoning_effort' } },
      },
    });
    expect(answer.work?.computer).toBeUndefined();
  });

  it('never carries a choice to another key or to Universe AI, and finds it again when the Brick comes back', async () => {
    await save('files', 'deep', 'deepseek-v4-pro');
    for (const ref of [otherKeyId, UNIVERSE_AI_REF]) {
      await prisma.bot.update({ where: { id: brickId }, data: { aiProviderRef: ref } });
      const answer = await served();
      expect(answer.work).toBeUndefined();
      expect((await options()).work.kinds[2]).toEqual({ kind: 'files', model: null, level: 'own', same: true });
    }
    await prisma.bot.update({ where: { id: brickId }, data: { aiProviderRef: keyId } });
    expect((await served()).work?.files?.model).toBe('deepseek-v4-pro');
  });

  it('keeps Universe AI to what its super admin offers, on the server too', async () => {
    await prisma.bot.update({ where: { id: brickId }, data: { aiProviderRef: UNIVERSE_AI_REF } });
    expect((await options()).work).toMatchObject({ pickModel: false, levels: { 'deepseek-v4-flash': ['own', 'quick'] } });
    expect((await save('chat', 'deep')).status).toBe(400);
    expect((await save('files', 'own', 'deepseek-v4-pro')).status).toBe(400);
    expect((await save('chat', 'quick')).status).toBe(200);

    await saveServerLimits({ universeAiThinking: 'deep' }, sara);
    expect((await getServerLimits()).universeAiThinking).toBe('deep');
    expect((await save('files', 'deep')).status).toBe(200);
    expect((await served()).work?.files?.thinking).toEqual({ effort: 'max', field: 'reasoning_effort' });

    // Lowered again: the saved Deep no longer runs as Deep
    await saveServerLimits({ universeAiThinking: 'own' }, sara);
    expect((await served()).work?.files?.thinking).toBeNull();
  });

  it('gives a Universe AI stand-in for a key that is down none of the owner’s levels', async () => {
    await save('chat', 'deep');
    await prisma.botsAiProvider.update({ where: { providerId: keyId }, data: { downSince: new Date(), healthCheckedAt: new Date(), ifDown: 'universe-ai' } });
    try {
      const answer = (await served()) as unknown as { source: string; standingInFor: string; thinking?: unknown; work?: unknown };
      expect(answer).toMatchObject({ source: 'universe-ai', standingInFor: keyId });
      expect(answer.thinking).toBeUndefined();
      expect(answer.work).toBeUndefined();
    } finally {
      await prisma.botsAiProvider.update({ where: { providerId: keyId }, data: { downSince: null } });
    }
  });

  it('is its owner’s alone', async () => {
    as(omar);
    expect((await save('files', 'deep')).status).toBe(404);
    expect(await prisma.bot.findUniqueOrThrow({ where: { id: brickId }, select: { aiWork: true } })).toEqual({ aiWork: null });
  });
});
