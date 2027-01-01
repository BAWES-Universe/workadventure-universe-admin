import Page, { generateMetadata } from '@/app/a/[id]/page';
import { openByLink } from '@/lib/artifact-service';
import { ArtifactError } from '@/lib/artifacts';
import { issuePublicRender } from '@/lib/artifact-analytics/render';
import { recordArtifact } from '@/lib/artifact-analytics/record';
import { onDiscoverNow } from '@/lib/artifact-analytics/facts';
import { getSessionData } from '@/lib/auth-token';
import { prisma } from '@/lib/db';
import { headers } from 'next/headers';
import { after } from 'next/server';

jest.mock('next/headers', () => ({ headers: jest.fn() }));
jest.mock('next/server', () => ({ ...jest.requireActual('next/server'), after: jest.fn() }));
jest.mock('@/lib/artifact-service', () => ({ openByLink: jest.fn() }));
jest.mock('@/lib/artifact-analytics/record', () => ({ ...jest.requireActual('@/lib/artifact-analytics/record'), recordArtifact: jest.fn() }));
jest.mock('@/lib/artifact-analytics/render', () => ({ issuePublicRender: jest.fn() }));
jest.mock('@/lib/auth-token', () => ({ getSessionData: jest.fn() }));
jest.mock('@/lib/db', () => ({ prisma: { user: { findUnique: jest.fn() }, artifact: { findUnique: jest.fn() } } }));
jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
// Whether the page is on Discover is asked of the database; there is none here
jest.mock('@/lib/artifact-analytics/facts', () => ({ recordFact: jest.fn(), onDiscoverNow: jest.fn() }));

const id = '74df9535-52ff-42ca-9031-e0887f84d409';
const userId = '914dc795-0dd3-41dd-9fd6-346b59c0823b';
const sessionId = 'orb_sess_v2_' + '8'.repeat(64);
const params = Promise.resolve({ id });
const view = { title: 'secret title', makerName: 'maker@example.test', byName: null, kind: 'app' as const, version: 3, content: null, url: 'https://hidden.example.test/index.html' };
const request = () => new Headers({ 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document', 'user-agent': 'Mozilla/5.0', referer: 'https://example.test/chat-secret' });
const pending: (() => Promise<void>)[] = [];
const flush = async () => { for (const task of pending.splice(0)) await task(); };
let incoming: Headers;
beforeEach(() => {
  jest.resetAllMocks();
  pending.length = 0;
  incoming = request();
  (headers as jest.Mock).mockResolvedValue(incoming);
  (after as jest.Mock).mockImplementation((task) => { pending.push(task); });
  jest.mocked(openByLink).mockResolvedValue(view);
  jest.mocked(issuePublicRender).mockReturnValue('signed-opening');
});

it('counts the public page once after the response, independently of metadata and without personal data', async () => {
  await generateMetadata({ params });
  expect(after).not.toHaveBeenCalled();
  const page = await Page({ params });
  expect(page.props.view).toEqual(view);
  expect(recordArtifact).not.toHaveBeenCalled();
  expect(page.props.opening).toEqual({ renderToken: 'signed-opening', signedIn: false });
  await flush();
  expect(recordArtifact).toHaveBeenCalledTimes(1);
  expect(recordArtifact).toHaveBeenCalledWith({
    name: 'artifact_opened', surface: 'public', artifactId: id, version: view.version, viewer: 'guest',
    openingId: expect.stringMatching(/^[a-f0-9-]{36}$/),
  }, null, expect.any(Number), false);
  const [event, , openedAt] = jest.mocked(recordArtifact).mock.calls[0];
  expect(issuePublicRender).toHaveBeenCalledWith({
    artifactId: id, version: view.version, openingId: 'openingId' in event ? event.openingId : null, sessionId: null, openedAt,
  });
  expect(getSessionData).not.toHaveBeenCalled();
});

it('asks whether the page is on Discover as it is opened, and writes that down afterwards', async () => {
  jest.mocked(onDiscoverNow).mockResolvedValue(false);
  await Page({ params });
  expect(onDiscoverNow).not.toHaveBeenCalled();
  await flush();
  jest.mocked(recordArtifact).mockClear();
  incoming.set('authorization', 'Bearer ' + sessionId);
  await Page({ params });
  expect(onDiscoverNow).toHaveBeenCalledWith(id);
  expect(recordArtifact).not.toHaveBeenCalled();
  await flush();
  expect(recordArtifact).toHaveBeenCalledWith(expect.objectContaining({ name: 'artifact_opened' }), null, expect.any(Number), false, false, false);
});

it.each(['Slackbot-LinkExpanding 1.0', 'Twitterbot', 'Discordbot/2.0', 'TelegramBot (like TwitterBot)', 'WhatsApp/1.0', 'facebookexternalhit/1.1', 'meta-externalagent/1.1', 'Embedly/0.2', 'Site Crawler'])('separates %s previews from openings', async (agent) => {
  incoming.set('user-agent', agent);
  incoming.set('authorization', 'Bearer ' + sessionId);
  await Page({ params });
  await flush();
  expect(recordArtifact).toHaveBeenCalledTimes(1);
  expect(issuePublicRender).not.toHaveBeenCalled();
  expect(recordArtifact).toHaveBeenCalledWith({ name: 'artifact_preview', artifactId: id, version: view.version }, null, expect.any(Number), false);
  expect(getSessionData).not.toHaveBeenCalled();
});

it.each([
  ['next-router-prefetch', '1'], ['next-router-segment-prefetch', '/'], ['rsc', '1'],
  ['purpose', 'prefetch'], ['sec-purpose', 'prefetch;prerender'], ['x-purpose', 'preload'], ['x-moz', 'prefetch'],
  ['sec-fetch-mode', 'cors'], ['sec-fetch-dest', 'iframe'],
])('ignores speculative requests and background fetches (%s)', async (key, value) => {
  incoming.set(key, value);
  const page = await Page({ params });
  expect(page.props.view).toEqual(view);
  expect(after).not.toHaveBeenCalled();
  expect(issuePublicRender).not.toHaveBeenCalled();
});

it.each([
  ['owner', true, false, false], ['person', false, false, false], ['guest', false, true, false], ['brick', false, false, true],
] as const)('resolves a valid session to %s after the response', async (viewer, owner, guest, brick) => {
  incoming.set('authorization', 'Bearer ' + sessionId);
  (getSessionData as jest.Mock).mockResolvedValue({ userId });
  (prisma.user.findUnique as jest.Mock).mockResolvedValue({ id: userId, uuid: brick ? 'bot-' + userId : 'person@example.test', isGuest: guest });
  (prisma.artifact.findUnique as jest.Mock).mockResolvedValue({ ownerId: owner ? userId : null });
  await Page({ params });
  expect(getSessionData).not.toHaveBeenCalled();
  await flush();
  expect(getSessionData).toHaveBeenCalledWith(sessionId);
  expect(issuePublicRender).toHaveBeenCalledWith(expect.objectContaining({ sessionId }));
  expect(recordArtifact).toHaveBeenCalledWith(expect.objectContaining({ name: 'artifact_opened', viewer }), guest || brick ? null : userId, expect.any(Number), false);
});

it.each([['dnt', '1'], ['sec-gpc', '1']])('passes the visitor\'s %s opt-out on, and ignores a 0', async (key, value) => {
  incoming.set(key, value);
  await Page({ params });
  incoming.set(key, '0');
  await Page({ params });
  await flush();
  expect(jest.mocked(recordArtifact).mock.calls.map((call) => call[3])).toEqual([true, false]);
});

it('does not treat a cookie or malformed authorization header as a session', async () => {
  incoming.set('cookie', 'session=' + sessionId);
  incoming.set('authorization', 'Bearer person@example.test');
  await Page({ params });
  await flush();
  expect(getSessionData).not.toHaveBeenCalled();
  expect(recordArtifact).toHaveBeenCalledWith(expect.objectContaining({ viewer: 'guest' }), null, expect.any(Number), false);
});

it.each(['not_found', 'other'])('reports only %s on an unavailable public link', async (reason) => {
  const spy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    jest.mocked(openByLink).mockRejectedValue(reason === 'not_found' ? new ArtifactError('not_found', 404, 'gone') : new Error('private reason'));
    const page = await Page({ params });
    expect(page.props.view).toBeUndefined();
    expect(issuePublicRender).not.toHaveBeenCalled();
    await flush();
    expect(recordArtifact).toHaveBeenCalledTimes(1);
    expect(recordArtifact).toHaveBeenCalledWith({ name: 'artifact_open_refused', reason }, null, expect.any(Number), false);
  } finally {
    spy.mockRestore();
  }
});

it('the page still opens when measurement cannot be scheduled or recorded', async () => {
  (after as jest.Mock).mockImplementationOnce(() => { throw new Error('no scheduler'); });
  expect((await Page({ params })).props.view).toEqual(view);
  jest.mocked(recordArtifact).mockRejectedValueOnce(new Error('no storage'));
  expect((await Page({ params })).props.view).toEqual(view);
  await flush();
  expect(recordArtifact).toHaveBeenCalledTimes(1);
});

it.each(['sec-fetch-dest', 'sec-fetch-mode'])('records an ordinary visit without %s but issues no receipt', async (key) => {
  incoming.delete(key);
  expect((await Page({ params })).props.opening).toBeUndefined();
  await flush();
  expect(recordArtifact).toHaveBeenCalledWith(expect.objectContaining({ name: 'artifact_opened' }), null, expect.any(Number), false);
  expect(issuePublicRender).not.toHaveBeenCalled();
});

it('keeps the same page and open event if issuing the receipt fails', async () => {
  jest.mocked(issuePublicRender).mockImplementationOnce(() => { throw new Error('unavailable'); });
  const page = await Page({ params });
  expect(page.props.view).toEqual(view);
  expect(page.props.opening).toBeUndefined();
  await flush();
  expect(recordArtifact).toHaveBeenCalledTimes(1);
});
