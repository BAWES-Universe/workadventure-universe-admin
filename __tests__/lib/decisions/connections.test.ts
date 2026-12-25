import { prisma } from '@/lib/db';
import { resolveHost } from '@/lib/name-lookup';
import { ADD_LINES, addConnection, addressOf, listConnections, listModels, removeConnection, testKey } from '@/lib/decisions/connections';

/** Adding a decision model, with no network: only the two made-up lines ever leave, and the key is never read back. */

jest.mock('@/lib/name-lookup', () => ({ resolveHost: jest.fn(async () => [{ address: '93.184.216.34', family: 4 }]) }));
jest.mock('@/lib/db', () => ({
  prisma: {
    decisionConnection: { findMany: jest.fn(), upsert: jest.fn(async () => ({ id: 'conn-1' })), deleteMany: jest.fn() },
    decisionSlot: { findMany: jest.fn(), findUnique: jest.fn(), update: jest.fn() },
    decisionRevision: { findMany: jest.fn(), updateMany: jest.fn() },
    decisionEvent: { create: jest.fn() },
    $transaction: jest.fn(),
  },
}));
jest.mock('@/lib/encryption', () => ({ encryptApiKey: jest.fn(() => 'sealed'), decryptApiKey: jest.fn(), derivedKey: jest.fn(() => Buffer.alloc(32, 7)) }));

const db = prisma as unknown as Record<string, Record<string, jest.Mock>> & { $transaction: jest.Mock };
const body = { company: 'perplexity' as const, key: 'pplx-made-up-key-9f3a', model: 'pplx-decider-v1.3' };
/** A company that answers the first line "yes" and the second "no", unless told otherwise. */
function company(scores: number[] = [0.97, 0.04]) {
  let call = 0;
  return jest.fn(async (_url: string, _init?: RequestInit) => Response.json({ model: body.model, answers: { addressed: { type: 'noul', noul: scores[call++] } }, usage: { input_tokens: 40 } }));
}
const asked = (request: jest.Mock) => request.mock.calls.map(([, init]) => JSON.parse(JSON.parse(init.body).state).line);

beforeEach(() => {
  jest.clearAllMocks();
  db.$transaction.mockImplementation(async (work: (tx: unknown) => unknown) => work(prisma));
});

it('tests a key with the two made-up lines and nothing else', async () => {
  const request = company();
  const result = await testKey(body, 'admin-1', request as unknown as typeof fetch);
  expect(result).toMatchObject({ works: true, right: 2, total: 2, problem: 'none', proof: expect.any(String) });
  expect(asked(request)).toEqual(ADD_LINES.map((item) => item.line));
  for (const [url, init] of request.mock.calls) {
    expect(url).toBe('https://api.perplexity.ai/v1/decisions');
    expect(init).toMatchObject({ redirect: 'error' });
  }
  expect(JSON.stringify(result)).not.toContain(body.key);
});

it('says wrong or no answer without repeating the company’s words', async () => {
  const wrong = await testKey(body, 'admin-1', company([0.9, 0.9]) as unknown as typeof fetch);
  expect(wrong).toEqual({ works: false, right: 1, total: 2, problem: 'wrong_answer', proof: null, costMicros: expect.any(Number) });
  const down = jest.fn(async () => new Response(`no access for ${body.key}`, { status: 401 }));
  const silent = await testKey(body, 'admin-1', down as unknown as typeof fetch);
  expect(silent).toEqual({ works: false, right: 0, total: 2, problem: 'no_answer', proof: null, costMicros: expect.any(Number) });
});

it('adds only what was just tested, by the same person, with the key sealed', async () => {
  const { proof } = await testKey(body, 'admin-1', company() as unknown as typeof fetch);
  for (const [changed, actor] of [[{ ...body, key: 'another-made-up-key' }, 'admin-1'], [{ ...body, model: 'pplx-decider-flash-v1.3' }, 'admin-1'], [body, 'admin-2']] as const) {
    await expect(addConnection(changed, proof!, actor)).rejects.toMatchObject({ code: 'test_again', status: 409 });
  }
  await expect(addConnection(body, '1.forged', 'admin-1')).rejects.toMatchObject({ code: 'test_again' });
  expect(db.decisionConnection.upsert).not.toHaveBeenCalled();
  expect(await addConnection(body, proof!, 'admin-1')).toBe('conn-1');
  const [{ create }] = db.decisionConnection.upsert.mock.calls[0];
  expect(create).toMatchObject({ company: 'perplexity', apiKeyEncrypted: 'sealed', keyLast4: '9f3a', priceIn: 0.02, termsSeen: '2026-12-23', createdById: 'admin-1' });
  expect(JSON.stringify(create)).not.toContain(body.key);
});

it('lets a proof run out', async () => {
  const { proof } = await testKey(body, 'admin-1', company() as unknown as typeof fetch);
  const now = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 11 * 60_000);
  await expect(addConnection(body, proof!, 'admin-1')).rejects.toMatchObject({ code: 'test_again' });
  now.mockRestore();
});

it('sends your own server’s key only to an https address that was typed', () => {
  expect(addressOf({ company: 'own', address: 'https://models.example.test' })).toBe('https://models.example.test/v1/decisions');
  expect(addressOf({ company: 'own', address: 'https://models.example.test/decide' })).toBe('https://models.example.test/decide');
  for (const address of ['', 'models.example.test', 'http://models.example.test', 'https://user:pass@models.example.test', 'https://models.example.test/?key=1']) {
    expect(() => addressOf({ company: 'own', address })).toThrow('bad_address');
  }
  // A typed address is ignored for a company: its key goes to the company only
  expect(addressOf({ company: 'typesafe', address: 'https://elsewhere.example.test' })).toBe('https://api.typesafe.ai/v1/systemone');
  expect(addressOf({ company: 'typesafe', us: true })).toBe('https://api.us.typesafe.ai/v1/systemone');
});

it('offers from OpenRouter only models whose maker’s terms are shown and whose price can bound a limit', async () => {
  const request = jest.fn(async (_url: string) => Response.json({ data: [
    { id: 'typesafe/jev-1', name: 'TypeSafe: Jev 1', pricing: { prompt: '0.000000042', completion: '0' } },
    { id: 'unknown-maker/model', pricing: { prompt: '0.000001' } },
    { id: 'typesafe/jev-1:free', pricing: { prompt: '0' } },
    { id: 'perplexity/decider', pricing: { prompt: '0.00000002', request: '0.001' } },
  ] }));
  expect((await listModels('openrouter', null, request as unknown as typeof fetch)).map((model) => model.id)).toEqual(['typesafe/jev-1']);
  expect(request.mock.calls[0][0]).toBe('https://openrouter.ai/api/v1/models?output_modalities=decisions');
});

it('lists what is connected without any key, and says which jobs use it', async () => {
  db.decisionConnection.findMany.mockResolvedValue([{ id: 'conn-1', company: 'perplexity', model: body.model, name: 'Decider v1.3', url: 'u', keyLast4: '9f3a', image: true, createdAt: new Date(0) }]);
  db.decisionSlot.findMany.mockResolvedValue([{ slot: 'voice-check', liveRevisionId: 'r1', candidateRevisionId: null }]);
  db.decisionRevision.findMany.mockResolvedValue([{ slot: 'voice-check', providerId: 'conn-1' }]);
  const [row] = await listConnections();
  expect(row).toMatchObject({ keyLast4: '9f3a', usedBy: ['voice-check'] });
  expect(db.decisionConnection.findMany.mock.calls[0][0].select).not.toHaveProperty('apiKeyEncrypted');
});

it('leaves a job with no model when its model is removed, and says so if it is already gone', async () => {
  db.decisionRevision.findMany.mockResolvedValue([{ id: 'r1' }]);
  db.decisionSlot.findUnique.mockImplementation(async ({ where }: { where: { slot: string } }) =>
    where.slot === 'voice-check' ? { liveRevisionId: 'r1', candidateRevisionId: null, previousLiveRevisionId: 'other' } : null);
  db.decisionConnection.deleteMany.mockResolvedValue({ count: 1 });
  await removeConnection('conn-1', 'admin-1');
  expect(db.decisionSlot.update).toHaveBeenCalledTimes(1);
  expect(db.decisionSlot.update.mock.calls[0][0].data).toMatchObject({ liveRevisionId: null, previousLiveRevisionId: null });
  expect(db.decisionEvent.create.mock.calls[0][0].data).toMatchObject({ slot: 'voice-check', action: 'removed', actorId: 'admin-1' });
  db.decisionRevision.findMany.mockResolvedValue([]);
  db.decisionConnection.deleteMany.mockResolvedValue({ count: 0 });
  await expect(removeConnection('conn-1', 'admin-1')).rejects.toMatchObject({ code: 'not_found', status: 404 });
});

describe('your own server', () => {
  const own = { company: 'own' as const, key: 'made-up-own-key', model: 'local', address: 'https://models.example.test' };

  it('must be a public name, never an address inside our network or a company in the list', () => {
    for (const address of ['https://169.254.169.254/latest', 'https://127.0.0.1:8443/x', 'https://localhost/x', 'https://10.0.0.5/', 'https://[::1]/x']) {
      expect(() => addressOf({ company: 'own', address })).toThrow('private_address');
    }
    for (const address of ['https://api.perplexity.ai/v1/decisions', 'https://api.eu.typesafe.ai./v1', 'https://openrouter.ai/api/v1/decisions']) {
      expect(() => addressOf({ company: 'own', address })).toThrow('listed_company');
    }
  });

  it('is not added without a price, and a name that only gives a private address is refused before anything is sent', async () => {
    const request = jest.fn();
    await expect(testKey(own, 'admin-1', request as unknown as typeof fetch)).rejects.toMatchObject({ code: 'price_required' });
    (resolveHost as jest.Mock).mockResolvedValueOnce([{ address: '10.1.2.3', family: 4 }]);
    await expect(testKey({ ...own, price: '0' }, 'admin-1', request as unknown as typeof fetch)).rejects.toMatchObject({ code: 'private_address' });
    expect(request).not.toHaveBeenCalled();
  });
});

it('carries a job on without its second model when that model is removed', async () => {
  db.decisionRevision.findMany.mockResolvedValue([]);
  db.decisionConnection.deleteMany.mockResolvedValue({ count: 1 });
  await removeConnection('conn-2', 'admin-1');
  expect(db.decisionRevision.updateMany).toHaveBeenCalledWith({ where: { fallback: { path: ['providerId'], equals: 'conn-2' } }, data: { fallback: expect.anything() } });
});
