import { after, NextRequest } from 'next/server';
import { POST as make } from '@/app/api/artifacts/route';
import { POST as open } from '@/app/api/artifacts/[id]/open/route';
import { POST as read } from '@/app/api/artifacts/[id]/read/route';
import { POST as versions } from '@/app/api/artifacts/[id]/versions/route';
import { POST as change } from '@/app/api/artifacts/[id]/change/route';
import { PUT as share } from '@/app/api/artifacts/[id]/share/route';
import { POST as publish } from '@/app/api/artifacts/[id]/publish/route';
import { POST as unpublish } from '@/app/api/artifacts/[id]/unpublish/route';
import { POST as copy } from '@/app/api/artifacts/[id]/copy/route';
import { POST as restore } from '@/app/api/artifacts/[id]/restore/route';
import { POST as promote } from '@/app/api/workbench/outputs/[id]/artifact/route';
import { getSessionUser } from '@/lib/auth-session';
import { promoteResult } from '@/lib/owned-results';
import { artifactHash, personHash } from '@/lib/artifact-analytics/identity';
import { observeCommit } from '@/lib/artifact-analytics/observation';
import { measuredRoute } from '@/lib/artifact-analytics/routes';
import { publishSchema, shareSchema, viewerOnlySchema } from '@/lib/artifact-http';
import { recordFact } from '@/lib/artifact-analytics/facts';
import { addBot, addUser, db } from '../../helpers/artifacts-db';

jest.mock('next/server', () => ({ ...jest.requireActual('next/server'), after: jest.fn() }));
jest.mock('@/lib/db', () => ({ prisma: jest.requireActual('../../helpers/artifacts-db').fakePrisma }));
jest.mock('@/lib/artifact-storage', () => ({ artifactFiles: jest.requireActual('../../helpers/artifacts-db').fakeFiles }));
jest.mock('@/lib/bot-access', () => ({ checkBotAccess: async () => ({ allowed: true }) }));
jest.mock('@/lib/bot-privacy', () => ({ loadBotPrivacy: async () => ({ hidden: true }) }));
jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn() }));
jest.mock('@/lib/owned-results', () => ({ promoteResult: jest.fn() }));
jest.mock('@/lib/artifact-analytics/facts', () => ({ recordFact: jest.fn() }));

const owner = '3a57986c-6858-403a-a799-ca227ec6949d';
const reader = '695ffa63-28c4-45ae-ace1-47b99bfce49c';
const person = { signedIn: true, identifier: 'sample-owner@example.test', name: 'Sample Owner' };
const other = { signedIn: true, identifier: 'sample-reader@example.test', name: 'Sample Reader' };
const chat = { kind: 'nearby', ref: 'private-chat-reference' };
const viewer = { person, inChat: true, chat };
const bot = { person, botId: 'blue-brick', chat };
const secret = { title: 'Private Kite', content: '<p>coded words</p>', summary: 'https://hidden.example.test/app' };
const input = { ...bot, ...secret, kind: 'app' };
const env = process.env;
const originalFetch = global.fetch;
const network = jest.fn();
const payloads = () => network.mock.calls.map(([, init]) => JSON.parse(init.body));
const tick = () => new Promise<void>((done) => setImmediate(done));
const tasks: Array<() => Promise<void>> = [];
async function flush() {
  for (const task of tasks.splice(0)) await task();
  await tick();
}

beforeEach(() => {
  process.env = { ...env, ENCRYPTION_KEY: 'cc'.repeat(32), POSTHOG_HOST: 'https://analytics.example.test', POSTHOG_API_KEY: 'example', ADMIN_API_TOKEN: 'example-token' };
  db.reset();
  addUser(owner, { email: person.identifier });
  addUser(reader, { email: other.identifier });
  addBot('blue-brick');
  addBot('green-brick');
  (after as jest.Mock).mockReset().mockImplementation((task) => tasks.push(task));
  (getSessionUser as jest.Mock).mockResolvedValue({ id: owner });
  (promoteResult as jest.Mock).mockResolvedValue({ status: 'made', artifactId: 'new-result', kind: 'markdown' });
  network.mockReset().mockImplementation(async () => new Response());
  global.fetch = network;
});

afterEach(async () => {
  tasks.length = 0;
  await tick();
  global.fetch = originalFetch;
  process.env = env;
});

async function call(route: typeof make | typeof promote, body: object, id = '', intent = 'window', status = 200, extra: Record<string, string> = {}) {
  const request = new NextRequest('https://orbit.example.test/api/artifacts', {
    method: route === share ? 'PUT' : 'POST',
    body: JSON.stringify(body),
    headers: { authorization: 'Bearer example-token', 'content-type': 'application/json', 'x-artifact-privacy': 'allowed', ...(intent && { 'x-artifact-intent': intent }), ...extra },
  });
  const response = await route(request, { params: Promise.resolve({ id }) });
  const result = await response.json();
  expect(response.status).toBe(status);
  return result;
}

it.each(['no key', 'offline', 'slow', '500', 'ok'])('real handlers keep their answers with PostHog %s', async (condition) => {
  let resume: () => void = () => {};
  if (condition === 'no key') delete process.env.POSTHOG_API_KEY;
  if (condition === 'offline') network.mockRejectedValue(new Error('offline'));
  if (condition === '500') network.mockImplementation(async () => new Response('error', { status: 500 }));
  if (condition === 'slow') network.mockReturnValue(new Promise<Response>((resolve) => { resume = () => resolve(new Response()); }));

  try {
    const first = await call(make, input);
    expect(first).toMatchObject({ hidden: true, artifact: { title: secret.title, openScope: 'chat' }, version: { number: 1 } });
    const id = first.artifact.id;
    const hash = artifactHash(id);
    expect(network).not.toHaveBeenCalled();
    await flush();
    // Leave the first fetch pending during all the following actions.
    expect((await call(open, { viewer: { ...viewer, person: other } }, id)).you.owner).toBe(false);
    expect((await call(read, bot, id)).content).toBe(secret.content);
    expect((await call(change, { ...bot, content: '<h1>Updated</h1>' }, id)).version.number).toBe(2);
    expect((await call(share, { viewer, openScope: 'public' }, id)).artifact.openScope).toBe('public');
    expect((await call(publish, { viewer, version: 1 }, id)).artifact.published.version).toBe(1);
    const visitor = { person: other, inChat: false };
    const copied = await call(copy, { viewer: visitor }, id);
    expect(copied.artifact.copiedFromId).toBe(id);
    expect((await call(unpublish, { viewer }, id)).artifact.published).toBeNull();
    const refused = await call(open, { viewer: visitor }, id, 'window', 404);
    expect(refused.error).toBe('not_found');
    expect((await call(restore, { viewer, number: 1 }, id)).version.number).toBe(3);
    expect((await call(promote, { title: secret.title }, 'output', '', 201)).openScope).toBe('me');
    await flush();
    if (condition === 'slow') expect(network).toHaveBeenCalledTimes(1);
    resume();
    await tick();
    if (condition === 'no key') {
      expect(network).not.toHaveBeenCalled();
      return;
    }
    const sent = payloads();
    expect(sent.map((event) => event.event)).toEqual([
      'artifact_made', 'artifact_opened', 'artifact_opened', 'artifact_version', 'artifact_sharing_changed',
      'artifact_published', 'artifact_made', 'artifact_copy_completed', 'artifact_unpublished', 'artifact_open_refused',
      'artifact_version', 'artifact_restored', 'artifact_made',
    ]);
    expect(sent.map((event) => event.distinct_id)).toEqual([
      owner, reader, 'guest', owner, owner, owner, reader, reader, owner, 'guest', owner, owner, owner,
    ].map((id) => (id === 'guest' ? id : personHash(id))));
    expect(JSON.stringify(network.mock.calls)).not.toContain(owner);
    expect(JSON.stringify(network.mock.calls)).not.toContain(reader);
    expect(sent[0].properties).toMatchObject({ kind: 'app', made_by: 'brick', scope: 'chat', artifact_hash: hash, version: 1 });
    expect(sent[1].properties).toMatchObject({ viewer: 'person', surface: 'game', version: 1, artifact_hash: hash });
    expect(sent[2].properties.viewer).toBe('brick');
    expect(sent[3].properties.version).toBe(2);
    expect(sent[4].properties).toMatchObject({ from_scope: 'chat', to_scope: 'public', from_change: 'owner', to_change: 'owner', by_owner: true, version: 2 });
    expect(sent[5].properties.version).toBe(1);
    expect(sent[6].properties.made_by).toBe('copy');
    expect(sent[7].properties).toMatchObject({ source_hash: hash, source_version: 1, artifact_hash: artifactHash(copied.artifact.id), version: 1 });
    expect(sent[8].properties.version).toBe(1);
    expect(sent[9].properties).toEqual({ reason: 'not_found', $geoip_disable: true, $process_person_profile: false });
    expect(sent[10].properties.version).toBe(3);
    expect(sent[11].properties).toMatchObject({ from_version: 1, version: 3 });
    expect(sent[12].properties).toMatchObject({ made_by: 'person', scope: 'me', kind: 'markdown', version: 1 });
    for (const forbidden of [id, copied.artifact.id, chat.ref, person.name, person.identifier, other.identifier, bot.botId, ...Object.values(secret)]) {
      expect(JSON.stringify(network.mock.calls)).not.toContain(forbidden);
    }
  } finally {
    resume();
    await tick();
  }
});

it('only counts real changes, including a change of editing rights and a copy made by another Brick', async () => {
  const { artifact: { id } } = await call(make, input);
  await call(share, { viewer, openScope: 'chat' }, id);
  await call(share, { viewer, changeScope: 'openers' }, id);
  await call(share, { viewer, openScope: 'link' }, id);
  await call(unpublish, { viewer }, id);
  await call(change, { ...bot, botId: 'green-brick', content: 'copy' }, id);
  (promoteResult as jest.Mock).mockResolvedValue({ status: 'already', artifactId: id });
  await call(promote, {}, 'output');
  await flush();
  const sent = payloads();
  expect(sent.map((event) => event.event)).toEqual(['artifact_made', 'artifact_sharing_changed', 'artifact_sharing_changed', 'artifact_made', 'artifact_copy_completed']);
  expect(sent[1].properties).toMatchObject({ from_scope: 'chat', to_scope: 'chat', from_change: 'owner', to_change: 'openers' });
  expect(sent[2].properties).toMatchObject({ from_scope: 'chat', to_scope: 'link' });
  expect(sent[4].properties).toMatchObject({ source_hash: artifactHash(id), source_version: 1 });
});

it('separates parallel viewers, including guests, and skips lookups, retries, lists and rejected changes', async () => {
  const { artifact: { id } } = await call(make, input);
  await Promise.all([person, other, { signedIn: false, identifier: 'private-guest' }].map((p) => call(open, { viewer: { ...viewer, person: p } }, id)));
  for (const intent of ['lookup', 'preload', 'retry', '']) await call(open, { viewer }, id, intent);
  await call(versions, { viewer }, id);
  await call(share, { viewer: { ...viewer, person: other }, openScope: 'public' }, id, '', 403);
  await call(copy, { viewer: { ...viewer, person: { signedIn: false } } }, id, '', 403);
  await flush();
  const opens = payloads().slice(1);
  expect(opens.map(({ distinct_id, properties }) => [distinct_id, properties.viewer])).toEqual(
    expect.arrayContaining([[personHash(owner), 'owner'], [personHash(reader), 'person'], ['guest', 'guest']]));
  expect(opens).toHaveLength(3);
  expect(new Set(opens.map((event) => event.properties.opening_id)).size).toBe(3);
  expect(JSON.stringify(opens)).not.toContain('private-guest');
});

it('returns the decided response even when no background work can be scheduled', async () => {
  (after as jest.Mock).mockImplementation(() => { throw new Error('unavailable'); });
  const { artifact: { id } } = await call(make, input);
  await call(open, { viewer }, id);
  await call(share, { viewer, openScope: 'public' }, id);
  await call(publish, { viewer }, id);
  await call(open, { viewer }, 'missing', 'window', 404);
  expect(after).toHaveBeenCalledTimes(5);
  expect(network).not.toHaveBeenCalled();
});

it('ties the returned window receipt to the exact open fact, even with no PostHog key', async () => {
  delete process.env.POSTHOG_API_KEY;
  const { recordFact } = jest.requireMock('@/lib/artifact-analytics/facts');
  recordFact.mockClear();
  const { artifact: { id } } = await call(make, input);
  const readerView = { viewer: { ...viewer, person: other } };
  const result = await call(open, readerView, id);
  expect(result.renderToken).toEqual(expect.any(String));
  expect(result.renderToken).not.toContain(other.identifier);
  const [openingId, version, when] = result.renderToken.split('.');
  for (const intent of ['lookup', 'retry', 'preload', '']) {
    expect(await call(open, readerView, id, intent)).not.toHaveProperty('renderToken');
  }
  expect(await call(open, { viewer }, id)).not.toHaveProperty('renderToken');
  expect(await call(read, bot, id)).not.toHaveProperty('renderToken');
  await call(share, { viewer, openScope: 'public' }, id);
  await call(publish, { viewer }, id);
  await call(copy, readerView, id);
  await call(unpublish, { viewer }, id);
  await call(unpublish, { viewer }, id); // Repeat request has no transition to record.
  expect(recordFact).not.toHaveBeenCalled();
  await flush();
  expect(recordFact).toHaveBeenCalledWith({
    name: 'artifact_opened', surface: 'game', viewer: 'person', artifactId: id, version: Number(version), openingId,
  // This window was opened from a chat, so the fact says so: it never adds to a public number
  }, reader, Number(when), undefined, true);
  expect(recordFact.mock.calls.map(([event]: [{ name: string }]) => event.name)).toEqual([
    'artifact_made', 'artifact_opened', 'artifact_opened', 'artifact_opened', 'artifact_sharing_changed',
    'artifact_published', 'artifact_made', 'artifact_copy_completed', 'artifact_unpublished',
  ]);
  expect(network).not.toHaveBeenCalled();
});

it('never waits for a stuck fact writer or reports failure on a broken one', async () => {
  const { recordFact } = jest.requireMock('@/lib/artifact-analytics/facts');
  recordFact.mockClear();
  const { artifact: { id } } = await call(make, input);
  await flush();
  let resume: () => void = () => {};
  recordFact.mockImplementationOnce(() => new Promise<void>((done) => { resume = done; }));
  await call(open, { viewer }, id);
  const stuck = tasks.shift()!();
  recordFact.mockRejectedValueOnce(new Error('database unavailable'));
  await call(share, { viewer, openScope: 'public' }, id);
  await call(publish, { viewer }, id);
  await flush();
  expect(payloads().map((event) => event.event)).toEqual(['artifact_made', 'artifact_opened', 'artifact_sharing_changed', 'artifact_published']);
  resume();
  await stuck;
});

it('keeps the original version on an unpinned copy even when the new App starts at version one', async () => {
  const { artifact: { id } } = await call(make, input);
  await call(change, { ...bot, content: 'revised' }, id);
  const result = await call(copy, { viewer }, id);
  await flush();
  expect(payloads().at(-1).properties).toMatchObject({
    artifact_hash: artifactHash(result.artifact.id), version: 1, source_hash: artifactHash(id), source_version: 2,
  });
});

it.each([['dnt', '1'], ['sec-gpc', '1']])('sends nothing for a request that carries %s: %s, and still answers it', async (key, value) => {
  const { artifact: { id } } = await call(make, input, '', 'window', 200, { [key]: value });
  await call(open, { viewer }, id, 'window', 200, { [key]: value });
  await call(open, { viewer }, 'missing', 'window', 404, { [key]: value });
  (promoteResult as jest.Mock).mockResolvedValue({ status: 'made', artifactId: 'new-result', kind: 'markdown' });
  await call(promote, {}, 'output', '', 201, { [key]: value });
  await flush();
  expect(network).not.toHaveBeenCalled();
  // The same actions without the header are measured, so the silence above is the header's doing.
  await call(open, { viewer }, id);
  await flush();
  expect(network).toHaveBeenCalledTimes(1);
});

it('exports nothing for a server call that does not say it checked the browser\'s choice, and keeps Orbit\'s own facts', async () => {
  const unchecked = { 'x-artifact-privacy': '' };
  const run = async (route: Parameters<typeof call>[0], body: object, id = '', status = 200) => call(route, body, id, 'window', status, unchecked);
  const { artifact: { id } } = await run(make, input);
  await run(read, bot, id);
  await run(change, { ...bot, content: '<h1>Updated</h1>' }, id);
  await run(open, { viewer: { ...viewer, person: other } }, id);
  await run(share, { viewer, openScope: 'public' }, id);
  await run(publish, { viewer, version: 1 }, id);
  await run(copy, { viewer: { person: other, inChat: false } }, id);
  await run(unpublish, { viewer }, id);
  await run(restore, { viewer, number: 1 }, id);
  await run(open, { viewer: { person: other, inChat: false } }, id, 404);
  (recordFact as jest.Mock).mockClear();
  await flush();
  expect(network).not.toHaveBeenCalled();
  expect((recordFact as jest.Mock).mock.calls.length).toBeGreaterThan(0);
});

// What a request records is what it wrote, even when the App is read again after another request changed it.
describe('describes the transition this request committed, not the reloaded App', () => {
  const shown = (published: number | null, openScope = 'link') => ({
    artifact: { id: 'racing-app', kind: 'app', openScope, changeScope: 'owner', version: 3, published: published ? { version: published } : null, copiedFromId: null },
  });
  const fire = async (route: ReturnType<typeof measuredRoute>, body: object) => {
    const response = await route(new NextRequest('https://orbit.example.test/api/artifacts/racing-app/x', {
      method: 'POST', body: JSON.stringify(body),
      headers: { authorization: 'Bearer example-token', 'content-type': 'application/json', 'x-artifact-privacy': 'allowed' },
    }), { params: Promise.resolve({ id: 'racing-app' }) });
    expect(response.status).toBe(200);
    await flush();
  };

  it('publish records the version this request published even if another publish landed before the reload', async () => {
    await fire(measuredRoute('publish', 'test', 'game', publishSchema, async (_, params) => {
      observeCommit(params.id, { kind: 'publish', version: 2 });
      return shown(3) as never;
    }), { viewer, version: 2 });
    expect(payloads().map((event) => [event.event, event.properties.version])).toEqual([['artifact_published', 2]]);
  });

  it('records a withdrawal even if the page was published again before the reload, and nothing when nothing was written', async () => {
    const unpublish = (commit: boolean) => measuredRoute('unpublish', 'test', 'game', viewerOnlySchema, async (_, params) => {
      if (commit) observeCommit(params.id, { kind: 'unpublish', version: 2 });
      return shown(commit ? 3 : null) as never;
    });
    await fire(unpublish(true), { viewer });
    await fire(unpublish(false), { viewer });
    expect(payloads().map((event) => [event.event, event.properties.version])).toEqual([['artifact_unpublished', 2]]);
  });

  it('records the sharing change this request made even if it was reversed before the reload', async () => {
    await fire(measuredRoute('share', 'test', 'game', shareSchema, async (_, params) => {
      observeCommit(params.id, { kind: 'share', version: 3, fromScope: 'chat', toScope: 'link', fromChange: 'owner', toChange: 'owner' });
      return shown(null, 'chat') as never;
    }), { viewer, openScope: 'link' });
    expect(payloads()).toHaveLength(1);
    expect(payloads()[0].properties).toMatchObject({ from_scope: 'chat', to_scope: 'link', by_owner: true, version: 3 });
  });
});
