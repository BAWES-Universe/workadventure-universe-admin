import { createHmac, hkdfSync, randomUUID } from 'node:crypto';
import { artifactEventSchema, captureArtifact, type ArtifactEvent } from '@/lib/artifact-analytics/events';
import { artifactHash, personHash } from '@/lib/artifact-analytics/identity';
import { enqueueExport } from '@/lib/artifact-analytics/transport';

const app = { artifactId: randomUUID(), version: 4 };
const userId = randomUUID();
const opening = { ...app, surface: 'game', viewer: 'person', openingId: randomUUID() } as const;
const sourceId = randomUUID();
const secret = 'ab'.repeat(32);
const hash = (id: string) => createHmac('sha256', Buffer.from(hkdfSync('sha256', Buffer.from(secret, 'hex'), '', 'artifact-analytics/v1', 32))).update(id).digest('hex');
const person = (id: string) => createHmac('sha256', Buffer.from(hkdfSync('sha256', Buffer.from(secret, 'hex'), '', 'artifact-analytics-user/v1', 32))).update(id).digest('hex');
const common = { artifact_hash: hash(app.artifactId), version: 4 };
const view = { ...common, surface: 'game', viewer: 'person', opening_id: opening.openingId };
const sharing = { from_scope: 'chat', to_scope: 'link', from_change: 'owner', to_change: 'openers', by_owner: true } as const;
const canaries = {
  title: 'Apricot lattice', chatId: 'room-saffron-943', url: 'https://violet.example/private',
  email: 'mika@cedar.example', prompt: 'compose blue', content: 'sample document', search: 'hazel puzzle',
  nameOfPerson: 'Pearl Canopy', ip: '192.0.2.65', $current_url: 'https://quartz.example/view',
  $ip: '192.0.2.66', $geoip_disable: false, $process_person_profile: true, artifact_hash: 'forged hash',
};

// Independent of the implementation. Even adding an OPTIONAL field to just one event must break this test.
const examples: [ArtifactEvent, object, string][] = [
  [{ name: 'discover_activity', ...app, kind: 'brick_template', action: 'made' }, { ...common, kind: 'brick_template', action: 'made' }, person(userId)],
  [{ name: 'artifact_made', ...app, kind: 'app', made_by: 'copy', scope: 'me' }, { ...common, kind: 'app', made_by: 'copy', scope: 'me' }, person(userId)],
  [{ name: 'artifact_version', ...app }, common, person(userId)],
  [{ name: 'artifact_opened', ...opening }, view, person(userId)],
  [{ name: 'artifact_rendered', ...opening }, view, person(userId)],
  [{ name: 'artifact_preview', ...app }, common, 'guest'],
  [{ name: 'artifact_open_refused', reason: 'kept_private' }, { reason: 'kept_private' }, 'guest'],
  [{ name: 'artifact_sharing_changed', ...app, ...sharing }, { ...common, ...sharing }, person(userId)],
  [{ name: 'artifact_published', ...app }, common, person(userId)],
  [{ name: 'artifact_unpublished', ...app }, common, person(userId)],
  [{ name: 'artifact_copy_completed', ...app, sourceId, source_version: 2 }, { ...common, source_hash: hash(sourceId), source_version: 2 }, person(userId)],
  [{ name: 'artifact_restored', ...app, from_version: 1 }, { ...common, from_version: 1 }, person(userId)],
];
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
const env = process.env;
const request = () => jest.spyOn(global, 'fetch').mockResolvedValue(new Response(null));
let fetchMock: ReturnType<typeof request>;

beforeEach(() => {
  process.env = { ...env, POSTHOG_API_KEY: 'made-up-key', POSTHOG_HOST: 'https://collector.example/', ENCRYPTION_KEY: secret };
  delete process.env.POSTHOG_URL;
  fetchMock = request();
});
afterEach(() => {
  process.env = env;
  jest.restoreAllMocks();
});

it('pins every event and every input field, including optional ones', () => {
  const allowed = examples.map(([input]) => [input.name, Object.keys(input).sort()]);
  expect(artifactEventSchema.options.map(({ shape }) => [shape.name.value, Object.keys(shape).sort()])).toEqual(allowed);
});

it('checks every outgoing byte against the event contract even when every input carries private data', async () => {
  for (const [input] of examples) captureArtifact({ ...input, ...canaries }, userId, 946684800000);
  expect(fetchMock).not.toHaveBeenCalled();
  await turn();
  expect(fetchMock).toHaveBeenCalledTimes(examples.length);
  examples.forEach(([input, expected, id], index) => {
    const [url, options] = fetchMock.mock.calls[index];
    expect(url).toEqual('https://collector.example/i/v0/e/');
    expect(options).toEqual({
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: expect.any(String), signal: expect.any(AbortSignal), cache: 'no-store', redirect: 'error',
    });
    expect(JSON.parse(String(options?.body))).toEqual({
      api_key: 'made-up-key', event: input.name, distinct_id: id, timestamp: '2000-01-01T00:00:00.000Z',
      properties: { ...expected, $geoip_disable: true, $process_person_profile: false },
    });
    const sent = JSON.stringify([url, options]);
    for (const value of [app.artifactId, sourceId, secret, ...Object.values(canaries)]) {
      if (typeof value === 'string') expect(sent).not.toContain(value);
    }
  });
});

it('rejects unknown events, wrong types and private values hidden in allowed fields', async () => {
  for (const bad of [
    { ...app, name: canaries.title }, { ...app, name: 'artifact_version', version: canaries.chatId },
    { ...app, name: 'artifact_version', version: 0 }, { ...app, name: 'artifact_version', version: 1.5 },
    { name: 'artifact_open_refused', reason: canaries.email }, { ...opening, name: 'artifact_opened', surface: canaries.url },
    { ...opening, name: 'artifact_rendered', viewer: canaries.title }, { ...opening, name: 'artifact_opened', openingId: canaries.chatId },
    { ...opening, name: 'artifact_opened', openingId: app.artifactId }, { ...app, name: 'artifact_copy_completed', sourceId: userId },
    { ...app, name: 'artifact_made', scope: 'link', made_by: 'brick', kind: canaries.content },
    { ...app, name: 'artifact_sharing_changed', ...sharing, by_owner: 'false' },
  ]) captureArtifact(bad as ArtifactEvent, userId);
  for (const id of [canaries.email, canaries.title, canaries.chatId, canaries.url, app.artifactId]) {
    captureArtifact({ name: 'artifact_version', ...app }, id);
  }
  await turn();
  expect(fetchMock).not.toHaveBeenCalled();
});

it('never identifies guests or Bricks, even when passed a signed-in id', async () => {
  for (const viewer of ['guest', 'brick'] as const) captureArtifact({ ...opening, name: 'artifact_opened', viewer }, userId);
  captureArtifact({ ...app, name: 'artifact_version' }, null);
  await turn();
  expect(fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).distinct_id)).toEqual(['guest', 'guest', 'guest']);
});

it('sends a keyed digest of the person, never the Orbit user id, and honours Do Not Track', async () => {
  captureArtifact({ ...app, name: 'artifact_version' }, userId, 946684800000);
  captureArtifact({ ...app, name: 'artifact_version' }, userId, 946684800000, true);
  await turn();
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [url, options] = fetchMock.mock.calls[0];
  const sent = JSON.parse(String(options?.body));
  expect(sent.distinct_id).toBe(person(userId));
  expect(sent.distinct_id).toMatch(/^[0-9a-f]{64}$/);
  expect(JSON.stringify([url, options])).not.toContain(userId);
  expect(personHash(userId)).toBe(person(userId));
  // Its own key: never the same value as the App hash for the same string, and it changes when Orbit's key does.
  expect(personHash(userId)).not.toBe(artifactHash(userId));
  process.env.ENCRYPTION_KEY = 'cd'.repeat(32);
  expect(personHash(userId)).not.toBe(person(userId));
});

it('uses a stable, purpose-specific HMAC with no collisions in the test set', () => {
  const ids = Array.from({ length: 128 }, () => randomUUID());
  expect(new Set(ids.map(artifactHash)).size).toBe(ids.length);
  for (const id of ids) expect(artifactHash(id)).toBe(hash(id));
  expect(artifactHash(app.artifactId)).toBe(artifactHash(app.artifactId));
  process.env.ENCRYPTION_KEY = 'cd'.repeat(32);
  expect(artifactHash(app.artifactId)).not.toBe(common.artifact_hash);
});

it('never falls back to a raw id when the encryption key is missing, and sends nothing without the PostHog key', async () => {
  delete process.env.ENCRYPTION_KEY;
  captureArtifact({ ...app, name: 'artifact_version' }, userId);
  process.env.ENCRYPTION_KEY = secret;
  delete process.env.POSTHOG_API_KEY;
  for (const [input] of examples) captureArtifact(input, userId);
  await turn();
  expect(fetchMock).not.toHaveBeenCalled();
});

it('honors host before legacy URL and uses the regional ingest host by default', async () => {
  process.env.POSTHOG_URL = 'https://old.example/path///';
  const send = () => captureArtifact({ ...app, name: 'artifact_published' }, userId);
  send();
  delete process.env.POSTHOG_HOST;
  send();
  delete process.env.POSTHOG_URL;
  send();
  process.env.POSTHOG_HOST = 'https://us.posthog.com/';
  send();
  await turn();
  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
    'https://collector.example/i/v0/e/', 'https://old.example/path/i/v0/e/', 'https://eu.i.posthog.com/i/v0/e/', 'https://us.i.posthog.com/i/v0/e/',
  ]);
});

it.each(['http://collector.example', 'ftp://collector.example', 'collector.example', '//collector.example', 'javascript:alert(1)'])(
  'sends the key and the person digest nowhere but over https: %s sends nothing', async (host) => {
    process.env.POSTHOG_HOST = host;
    captureArtifact({ ...app, name: 'artifact_published' }, userId);
    delete process.env.POSTHOG_HOST;
    process.env.POSTHOG_URL = host;
    captureArtifact({ ...app, name: 'artifact_published' }, userId);
    await turn();
    expect(fetchMock).not.toHaveBeenCalled();
  },
);

it('never retries a timeout, unreachable host or 500 and sends the next event after the deadline', async () => {
  const controller = new AbortController();
  const timeout = jest.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(controller.signal);
  fetchMock.mockImplementationOnce((_, init) => new Promise((_, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new Error('timed out')));
  })).mockRejectedValueOnce(new Error('unreachable')).mockResolvedValueOnce(new Response('failed', { status: 500 }));
  for (const version of [1, 2, 3, 4]) captureArtifact({ ...app, name: 'artifact_version', version }, userId);
  await turn();
  expect(timeout).toHaveBeenCalledWith(3000);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  controller.abort();
  await turn();
  await turn();
  expect(fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).properties.version)).toEqual([1, 2, 3, 4]);
});

it('bounds the queue, drops the next sample while full and frees space on completion', async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  enqueueExport(() => held);
  await turn();
  const accepted = jest.fn(async () => {});
  const dropped = jest.fn(async () => {});
  for (let i = 1; i < 2048; i++) enqueueExport(accepted);
  enqueueExport(dropped);
  release();
  await turn();
  expect(accepted).toHaveBeenCalledTimes(2047);
  expect(dropped).not.toHaveBeenCalled();
  enqueueExport(accepted);
  await turn();
  expect(accepted).toHaveBeenCalledTimes(2048);
});
