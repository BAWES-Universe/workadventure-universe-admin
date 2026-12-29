import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { POST } from '@/app/api/artifacts/[id]/render/route';
import { captureArtifact } from '@/lib/artifact-analytics/events';
import { acceptRender } from '@/lib/artifact-analytics/facts';
import { issueGameRender, issuePublicRender } from '@/lib/artifact-analytics/render';
import { prisma } from '@/lib/db';
import { sessionStore } from '@/lib/session-store';

jest.mock('@/lib/artifact-analytics/events', () => ({ captureArtifact: jest.fn() }));
jest.mock('@/lib/artifact-analytics/facts', () => ({ acceptRender: jest.fn() }));
jest.mock('@/lib/db', () => ({ prisma: { user: { findFirst: jest.fn(), findUnique: jest.fn() } } }));
const env = { ...process.env };
const base = 'https://orbit.example.test';
// The game says it checked the browser's choice; without that nothing is exported
const service = { authorization: 'made-up-game', 'x-artifact-privacy': 'allowed' };
const browser = { origin: base };
const viewer = { person: { signedIn: true, identifier: 'friend@example.test' }, inChat: false };
const brick = 'bot-89680e67-fc61-4acf-ac5d-cce509669bcd';
const user = { id: randomUUID(), uuid: randomUUID(), email: viewer.person.identifier, isGuest: false };
const accepted = jest.mocked(acceptRender);
const captured = jest.mocked(captureArtifact);
const account = prisma.user.findFirst as jest.Mock;
const current = prisma.user.findUnique as jest.Mock;
const opening = () => ({ artifactId: randomUUID(), version: 3, openingId: randomUUID(), openedAt: Date.now() });
type Open = ReturnType<typeof opening>;

function game(open: Open, userId: string | null = user.id) {
  return { viewer, renderToken: issueGameRender({ ...open, person: viewer.person, owner: false, userId }) };
}
function page(open: Open, sessionId: string | null = null) {
  return { renderToken: issuePublicRender({ ...open, sessionId }) };
}
async function send(id: string, body: unknown, headers: Record<string, string> = service) {
  const request = new NextRequest(`${base}/api/artifacts/${id}/render`, {
    method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body),
    headers: { 'content-type': 'application/json', ...headers },
  });
  const response = await POST(request, { params: Promise.resolve({ id }) });
  expect(response.status).toBe(204);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(await response.text()).toBe('');
}

beforeEach(() => {
  process.env.ENCRYPTION_KEY = 'ed'.repeat(32);
  process.env.ADMIN_API_TOKEN = 'made-up-game';
  process.env.NEXT_PUBLIC_API_URL = base;
  process.env.SUPER_ADMINS = 'review@example.test';
  delete process.env.REDIS_URL;
  jest.resetAllMocks();
  accepted.mockResolvedValue(true);
  account.mockResolvedValue(user);
  current.mockResolvedValue(user);
});
afterEach(() => {
  jest.restoreAllMocks();
  process.env = { ...env };
});

it('binds a real account, App, version and opening to a game report and sends only the Orbit id', async () => {
  const open = opening();
  const body = game(open);
  expect(body.renderToken).toMatch(/^[\w.-]+$/);
  for (const value of [open.artifactId, viewer.person.identifier, user.id, user.uuid]) expect(body.renderToken).not.toContain(value);
  await send(open.artifactId, body);
  expect(accepted).toHaveBeenCalledWith({ ...open, surface: 'game', viewer: 'person', userId: user.id });
  expect(captured).toHaveBeenCalledWith({
    name: 'artifact_rendered', artifactId: open.artifactId, version: open.version,
    openingId: open.openingId, surface: 'game', viewer: 'person',
  }, user.id, expect.any(Number), false);
});

it('does not issue a receipt to the owner', () => {
  expect(issueGameRender({ ...opening(), person: viewer.person, owner: true, userId: user.id })).toBeUndefined();
});

it('does not issue a receipt to a Brick', () => {
  expect(issueGameRender({ ...opening(), person: { signedIn: true, identifier: brick }, owner: false, userId: null })).toBeUndefined();
});

it('drops a Brick resolved via an alias', async () => {
  account.mockResolvedValue({ ...user, uuid: brick });
  const open = opening();
  await send(open.artifactId, game(open));
  expect(accepted).not.toHaveBeenCalled();
});

it('keeps a reviewer out even when using an ordinary window', async () => {
  account.mockResolvedValue({ ...user, email: 'Review@example.test' });
  const open = opening();
  await send(open.artifactId, game(open));
  expect(accepted).not.toHaveBeenCalled();
  expect(captured).not.toHaveBeenCalled();
});

it('drops a missing signed-in viewer', async () => {
  account.mockResolvedValue(null);
  const open = opening();
  await send(open.artifactId, game(open));
  expect(accepted).not.toHaveBeenCalled();
});

it('keeps an Orbit guest account anonymous despite the signed-in claim', async () => {
  account.mockResolvedValue({ ...user, isGuest: true });
  const open = opening();
  await send(open.artifactId, game(open, null));
  expect(accepted).toHaveBeenCalledWith({ ...open, surface: 'game', viewer: 'guest', userId: null });
});

it('binds an anonymous game viewer without looking up or recording their identifier', async () => {
  const open = opening();
  const person = { signedIn: false, identifier: randomUUID() };
  const renderToken = issueGameRender({ ...open, person, owner: false, userId: null });
  await send(open.artifactId, { renderToken, viewer: { ...viewer, person: { ...person, identifier: randomUUID() } } });
  expect(accepted).not.toHaveBeenCalled();
  await send(open.artifactId, { renderToken, viewer: { ...viewer, person } });
  expect(account).not.toHaveBeenCalled();
  expect(accepted).toHaveBeenCalledWith({ ...open, surface: 'game', viewer: 'guest', userId: null });
  expect(captured).toHaveBeenCalledWith(expect.objectContaining({ viewer: 'guest' }), null, expect.any(Number), false);
});

it('never uses guest credentials to verify a signed-in receipt or vice versa', async () => {
  const open = opening();
  const body = game(open);
  await send(open.artifactId, { ...body, viewer: { ...viewer, person: { ...viewer.person, signedIn: false } } });
  expect(accepted).not.toHaveBeenCalled();
  // A mismatched host must not consume the legitimate account's rate allowance.
  await send(open.artifactId, body);
  expect(accepted).toHaveBeenCalledTimes(1);
});

it('refuses the same identifier after reassignment to a different Orbit account', async () => {
  const open = opening();
  const body = game(open);
  account.mockResolvedValue({ ...user, id: randomUUID() });
  await send(open.artifactId, body);
  expect(accepted).not.toHaveBeenCalled();
});

it('refuses a stripped account proof', async () => {
  const open = opening();
  const body = game(open);
  await send(open.artifactId, { ...body, renderToken: body.renderToken!.split('.').slice(0, 4).join('.') });
  expect(account).not.toHaveBeenCalled();
  expect(accepted).not.toHaveBeenCalled();
});

it('refuses another signed-in viewer before account lookup', async () => {
  const open = opening();
  await send(open.artifactId, { ...game(open), viewer: { ...viewer, person: { signedIn: true, identifier: 'else@example.test' } } });
  expect(account).not.toHaveBeenCalled();
  expect(accepted).not.toHaveBeenCalled();
});

it('requires the pusher credential even when the holder has an authentic game receipt', async () => {
  const open = opening();
  const attempts: Record<string, string>[] = [{}, { authorization: 'Bearer made-up-bots' }, browser];
  for (const headers of attempts) await send(open.artifactId, game(open), headers);
  expect(accepted).not.toHaveBeenCalled();
});

it('refuses a different App, a changed opening, version, time or signature', async () => {
  const open = opening();
  const body = game(open);
  await send(randomUUID(), body);
  const parts = body.renderToken!.split('.');
  for (const [index, value] of [randomUUID(), open.version + 1, open.openedAt - 1, 'C'.repeat(43)].entries()) {
    const changed = [...parts];
    changed[index] = String(value);
    await send(open.artifactId, { ...body, renderToken: changed.join('.') });
  }
  expect(accepted).not.toHaveBeenCalled();
});

it.each(['preload', 'retry', 'failed'])('rejects extra %s instructions in an otherwise valid report', async (field) => {
  const open = opening();
  await send(open.artifactId, { ...game(open), [field]: true });
  expect(accepted).not.toHaveBeenCalled();
});

it('uses no fallback key, including when the Orbit key changes', async () => {
  const open = opening();
  const body = game(open);
  process.env.ENCRYPTION_KEY = 'ae'.repeat(32);
  await send(open.artifactId, body);
  delete process.env.ENCRYPTION_KEY;
  expect(game(open).renderToken).toBeUndefined();
  expect(page(open).renderToken).toBeUndefined();
  await send(open.artifactId, body);
  expect(accepted).not.toHaveBeenCalled();
});

it('rejects future and expired reports', async () => {
  const open = opening();
  const now = jest.spyOn(Date, 'now').mockReturnValue(open.openedAt - 1);
  const body = game(open);
  await send(open.artifactId, body);
  now.mockReturnValue(open.openedAt + 600_000);
  await send(open.artifactId, body);
  expect(accepted).not.toHaveBeenCalled();
});

it('admits only one concurrent report and lets a database replay refusal suppress capture after the interval', async () => {
  const open = opening();
  const clock = jest.spyOn(Date, 'now').mockReturnValue(open.openedAt);
  const body = game(open);
  await Promise.all([send(open.artifactId, body), send(open.artifactId, body)]);
  expect(account).toHaveBeenCalledTimes(1);
  expect(accepted).toHaveBeenCalledTimes(1);
  accepted.mockResolvedValue(false);
  clock.mockReturnValue(open.openedAt + 5000);
  await send(open.artifactId, body);
  expect(accepted).toHaveBeenCalledTimes(2);
  expect(captured).toHaveBeenCalledTimes(1);
});

it('rate limits even new receipts for the same viewer and version, without hiding another version', async () => {
  const open = opening();
  await send(open.artifactId, game(open));
  await send(open.artifactId, game({ ...open, openingId: randomUUID() }));
  expect(accepted).toHaveBeenCalledTimes(1);
  await send(open.artifactId, game({ ...open, openingId: randomUUID(), version: open.version + 1 }));
  expect(accepted).toHaveBeenCalledTimes(2);
});

it('keeps guest public reports anonymous and refuses a cross-surface substitution', async () => {
  const open = opening();
  const body = page(open);
  await send(open.artifactId, { ...body, viewer });
  await send(open.artifactId, { renderToken: body.renderToken!.replace(open.openingId, randomUUID()) }, browser);
  expect(accepted).not.toHaveBeenCalled();
  await send(open.artifactId, body, { origin: 'null', 'sec-fetch-site': 'same-origin' });
  expect(accepted).toHaveBeenCalledWith({ ...open, surface: 'public', viewer: 'guest', userId: null });
  expect(current).not.toHaveBeenCalled();
  expect(captured).toHaveBeenCalledWith(expect.objectContaining({ surface: 'public', viewer: 'guest' }), null, expect.any(Number), false);
});

it('refuses foreign, opaque or unproven origins, incorrect credentials, and client-supplied public viewers', async () => {
  const open = opening();
  const body = page(open);
  await send(open.artifactId, { ...body, viewer }, browser);
  await send(open.artifactId, body, {});
  await send(open.artifactId, body, { origin: 'null' });
  await send(open.artifactId, body, { origin: 'https://other.example.test' });
  await send(open.artifactId, body, { ...browser, 'sec-fetch-site': 'cross-site' });
  await send(open.artifactId, body, { ...browser, authorization: 'Bearer invalid' });
  expect(accepted).not.toHaveBeenCalled();
});

it('binds a signed public opening to the same live session and invalidates it on revocation', async () => {
  const { sessionId } = await sessionStore.createSession({ userId: user.id, uuid: user.uuid, email: user.email, name: null, tags: [] });
  const auth = { ...browser, authorization: `Bearer ${sessionId}` };
  const open = opening();
  const body = page(open, sessionId);
  expect(body.renderToken).not.toContain(sessionId);
  await send(open.artifactId, body, browser);
  await send(open.artifactId, body, { ...browser, authorization: `Bearer orb_sess_v2_${'ac'.repeat(32)}` });
  await send(open.artifactId, page(open), auth);
  expect(accepted).not.toHaveBeenCalled();
  await send(open.artifactId, body, auth);
  expect(current).toHaveBeenCalledWith(expect.objectContaining({ where: { id: user.id } }));
  expect(accepted).toHaveBeenCalledWith({ ...open, surface: 'public', viewer: 'person', userId: user.id });
  const next = opening();
  const another = page(next, sessionId);
  await sessionStore.deleteSession(sessionId);
  await send(next.artifactId, another, auth);
  expect(accepted).toHaveBeenCalledTimes(1);
  expect(captured).toHaveBeenCalledTimes(1);
});

it('refuses malformed bodies, an oversized streamed payload and a non-JSON request', async () => {
  const open = opening();
  await send(open.artifactId, 'not JSON');
  await send(open.artifactId, game(open), { ...service, 'content-type': 'text/plain' });
  await send(open.artifactId, ' '.repeat(65_536) + JSON.stringify(game(open)));
  expect(accepted).not.toHaveBeenCalled();
});

it('keeps a database outage indistinguishable and does not export an unrecorded report', async () => {
  accepted.mockRejectedValue(new Error('unavailable'));
  const open = opening();
  await send(open.artifactId, game(open));
  expect(accepted).toHaveBeenCalledTimes(1);
  expect(captured).not.toHaveBeenCalled();
});

it('bounds the anonymous stream too and recovers space after an interval', async () => {
  const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 20_000);
  for (let i = 0; i <= 256; i++) {
    const open = opening();
    await send(open.artifactId, page(open), browser);
  }
  expect(accepted).toHaveBeenCalledTimes(256);
  clock.mockReturnValue(Date.now() + 5000);
  const next = opening();
  await send(next.artifactId, page(next), browser);
  expect(accepted).toHaveBeenCalledTimes(257);
});

it('keeps self-issued public receipts, with or without an invented session, from using up the room of game receipts or of other Apps', async () => {
  const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000);
  // One App's public receipts: at most 32 in an interval, however many tokens a script mints, and a session id it made up changes nothing.
  const flooded = opening();
  for (let i = 0; i < 100; i++) {
    const invented = i % 2 ? `orb_sess_v2_${i.toString(16).padStart(2, '0').repeat(32)}` : null;
    await send(flooded.artifactId, page({ ...flooded, openingId: randomUUID() }, invented), { ...browser, ...(invented && { authorization: `Bearer ${invented}` }) });
  }
  expect(account.mock.calls.length + current.mock.calls.length).toBeLessThanOrEqual(32);
  const forgedAccepted = accepted.mock.calls.length;
  expect(forgedAccepted).toBeLessThanOrEqual(32);
  accepted.mockClear();
  // Public receipts of other Apps fill the rest of the public share (256 in all) and no more.
  for (let i = 0; i < 300; i++) {
    const other = opening();
    await send(other.artifactId, page(other), browser);
  }
  // The 32 the flooded App was allowed (invented sessions included) are part of the 256.
  expect(accepted.mock.calls.length).toBe(256 - 32);
  accepted.mockClear();
  // A game receipt still gets through while the public share is spent.
  const played = opening();
  await send(played.artifactId, game(played));
  expect(accepted).toHaveBeenCalledWith(expect.objectContaining({ surface: 'game', openingId: played.openingId }));
  expect(accepted).toHaveBeenCalledTimes(1);
  // The next interval hands every share back.
  clock.mockReturnValue(Date.now() + 5000);
  await send(flooded.artifactId, page({ ...flooded, openingId: randomUUID() }), browser);
  expect(accepted).toHaveBeenCalledTimes(2);
});

it('keeps invented sessions across many Apps from taking the game receipts\' room, however many there are', async () => {
  const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 120_000);
  // 600 receipts, each for its own App and its own session id that does not exist: past the public share (256), and past the whole batch (512)
  for (let i = 0; i < 600; i++) {
    const invented = `orb_sess_v2_${i.toString(16).padStart(4, '0').repeat(16)}`;
    const open = opening();
    await send(open.artifactId, page(open, invented), { ...browser, authorization: `Bearer ${invented}` });
  }
  expect(accepted).not.toHaveBeenCalled();
  const played = opening();
  await send(played.artifactId, game(played));
  expect(accepted).toHaveBeenCalledTimes(1);
  expect(accepted).toHaveBeenCalledWith(expect.objectContaining({ surface: 'game', openingId: played.openingId }));
  // Leave the shared budget as found: a later interval frees every slot taken above
  clock.mockReturnValue(Date.now() + 10_000);
  await send(played.artifactId, game({ ...played, openingId: randomUUID() }, user.id));
});

it.each([['dnt', '1'], ['sec-gpc', '1']])('sends the visitor\'s %s opt-out on to the export, on both surfaces', async (key, value) => {
  const played = opening();
  await send(played.artifactId, game(played), { ...service, [key]: value });
  const seen = opening();
  await send(seen.artifactId, page(seen), { ...browser, [key]: value });
  const normal = opening();
  await send(normal.artifactId, game(normal));
  // A game server that does not say it checked is treated as opted out
  const older = opening();
  await send(older.artifactId, game(older), { authorization: service.authorization });
  expect(captured.mock.calls.map((call) => call[3])).toEqual([true, true, false, true]);
});
