/**
 * The small apps a Brick makes for its owner's linked device, against a real database: who reaches them, which devices
 * have them, the version before, what a device is given and what takes them away. The device is a key made in the test.
 * Runs only with ROLES_DB_TEST=yes and a DATABASE_URL to a migrated throwaway database:
 *
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest __tests__/api/brick-device-apps-db.test.ts
 */
import { generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';

jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn(async () => null) }));
jest.mock('@/lib/tool-signin', () => ({ syncToolSignInNotices: jest.fn(async () => undefined) }));

import { prisma } from '@/lib/db';
import { appBack, appEnded, appSource, appsWiped, backApp, deviceApp, deviceApps, listApps, placeApp, saveApp, clearApp } from '@/lib/brick-device/apps';
import { digestOf, signedText } from '@/lib/brick-device/crypto';
import { approvePairing, confirmPairing, pairingState, sendDigits, startPairing } from '@/lib/brick-device/pairing';
import { deviceByToken, issueChallenge, signIn } from '@/lib/brick-device/tokens';
import { changeDevice, disconnectDevice, listDevices } from '@/lib/brick-device/devices';
import { lockDevice } from '@/lib/brick-device/seats';
import { deleteBrick } from '@/lib/brick-delete';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;

const tag = randomUUID().slice(0, 8);
const people: string[] = [];
const keys: string[] = [];

async function person(name: string) {
  const id = randomUUID().slice(0, 8);
  const email = `${name}-${id}-${tag}@example.test`;
  const uuid = `${name}-${id}-${tag}`;
  const user = await prisma.user.create({ data: { uuid, email, name } });
  people.push(user.id);
  process.env.BRICK_DEVICE_TEST_ACCOUNTS = `${process.env.BRICK_DEVICE_TEST_ACCOUNTS ?? ''},${email}`;
  return { id: user.id, uuid, email };
}
type Person = Awaited<ReturnType<typeof person>>;

const brick = async (ownerId: string, name = 'Pip') =>
  (await prisma.bot.create({ data: { name: `${name}-${randomUUID().slice(0, 6)}`, ownerId, characterTextureId: 'brick-orange' } })).id;

/** A linked device, with a token as the gateway holds it. */
async function linked(owner: Person, botIds: string[], engine: number | null = 2) {
  const pair = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const publicKey = pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
  keys.push(publicKey);
  const signed = (purpose: 'start' | 'confirm' | 'signin' | 'wiped', values: string[]) => sign('sha256', Buffer.from(signedText(purpose, values)), pair.privateKey).toString('base64url');
  const challenge = async () => {
    const answer = await issueChallenge(publicKey, null);
    if (!answer.ok) throw new Error(answer.error);
    return answer.challenge;
  };
  const nonce = await challenge();
  const started = await startPairing({ publicKey, algorithm: 'ES256', model: 'Test Brick', firmwareVersion: '0.9.26', challenge: nonce, signature: signed('start', [nonce, publicKey, 'Test Brick', '0.9.26']) });
  if (!started.ok) throw new Error(started.error);
  await sendDigits(owner, started.secret, started.code);
  await approvePairing(owner, started.secret, botIds, 'Pocket Brick', 1);
  const state = await pairingState(started.deviceCode);
  const approval = state.state === 'confirm' ? state.approval : '';
  const secret = randomBytes(32).toString('base64url');
  const digest = digestOf(secret);
  const pressed = await confirmPairing({ deviceCode: started.deviceCode, answer: 'link', approval, nextDigest: digest, signature: signed('confirm', [started.deviceCode, 'link', approval, digest]) });
  if (!pressed.ok || !pressed.linked) throw new Error('not linked');
  const next = digestOf(randomBytes(32).toString('base64url'));
  const again = await challenge();
  const signedIn = await signIn({ publicKey, challenge: again, firmwareVersion: '0.9.26', secret, nextDigest: next, signature: signed('signin', [again, publicKey, '0.9.26', digest, next]) });
  if (!signedIn.ok) throw new Error(signedIn.error);
  const id = (await prisma.brickDevice.findUniqueOrThrow({ where: { publicKey } })).id;
  const token = signedIn.token;
  if (engine !== null) await deviceApps(token, engine);
  const seat = async (botId: string) => (await prisma.brickDeviceSeat.findFirstOrThrow({ where: { deviceId: id, botId } })).id;
  const wiped = async () => {
    const nonceNow = await challenge();
    return appsWiped({ publicKey, challenge: nonceNow, signature: signed('wiped', [nonceNow, publicKey]) });
  };
  return { id, token, publicKey, seat, wiped };
}

const look = (first = '#1f9468') => ({ colors: [first, '#12805b', '#06402e'], pieces: ['die', 'dot'] });
const dice = (over: Record<string, unknown> = {}) => ({ name: 'Dice', symbol: 'die', source: 'function draw() clear(0) end', engine: 2, uses: [], look: look(), ...over });
const names = async (token: string) => {
  const list = await deviceApps(token, undefined);
  if (!list.ok) throw new Error(list.error);
  return list.apps.map((app) => app.name);
};
async function saved(owner: Person, botId: string, over: Record<string, unknown> = {}) {
  const result = await saveApp({ botId, userUuid: owner.uuid, ...dice(over) });
  if (!result.ok || !('appId' in result)) throw new Error(`not saved: ${JSON.stringify(result)}`);
  return result;
}

/** Takes a Brick's seat off a device while `ask` waits for that device: the asking starts first, the seat goes first. */
async function seatGoesWhile<T>(deviceId: string, botId: string, ask: () => Promise<T>): Promise<T> {
  let held = () => {};
  let go = () => {};
  const holding = new Promise<void>((resolve) => (held = resolve));
  const gate = new Promise<void>((resolve) => (go = resolve));
  const leaving = prisma.$transaction(async (tx) => {
    await lockDevice(tx, deviceId);
    held();
    await gate;
    await tx.brickDeviceSeat.deleteMany({ where: { deviceId, botId } });
  });
  await holding;
  const asking = ask();
  await new Promise((resolve) => setTimeout(resolve, 300));
  go();
  await leaving;
  return asking;
}

run('small apps for a linked device, in a real database', () => {
  const before = process.env.BRICK_DEVICE_TEST_ACCOUNTS;

  afterAll(async () => {
    await prisma.brickDevicePairing.deleteMany({ where: { publicKey: { in: keys } } });
    await prisma.brickDeviceChallenge.deleteMany({ where: { publicKey: { in: keys } } });
    await prisma.userNotice.deleteMany({ where: { userId: { in: people } } });
    await prisma.user.deleteMany({ where: { id: { in: people } } });
    process.env.BRICK_DEVICE_TEST_ACCOUNTS = before;
    await prisma.$disconnect();
  });

  it('a new app goes on every device that has the Brick, or on the one it was asked on', async () => {
    const owner = await person('amal');
    const pip = await brick(owner.id);
    const other = await brick(owner.id, 'Dot');
    const first = await linked(owner, [pip]);
    const second = await linked(owner, [pip]);
    const without = await linked(owner, [other]);

    const all = await saved(owner, pip);
    expect(all.placed.map((device) => device.deviceId).sort()).toEqual([first.id, second.id].sort());
    expect(await names(without.token)).toEqual([]);

    const turnId = `dev:${second.id}:${await second.seat(pip)}:AAAAAAAAAAAAAAAAAAAAAA`;
    const one = await saved(owner, pip, { name: 'Tea', symbol: 'cup', turnId });
    expect(one.placed.map((device) => device.deviceId)).toEqual([second.id]);
    expect(await names(first.token)).toEqual(['Dice']);
    expect(await names(second.token)).toEqual(['Dice', 'Tea']);
  });

  it('gives the device the list with its seat, and the text of the revision asked for', async () => {
    const owner = await person('badr');
    const pip = await brick(owner.id);
    const device = await linked(owner, [pip]);
    const app = await saved(owner, pip, { uses: ['mic'] });
    const list = await deviceApps(device.token, undefined);
    expect(list).toMatchObject({ ok: true, apps: [{ id: app.appId, revision: 1, name: 'Dice', symbol: 'die', seat: await device.seat(pip), engine: 2, uses: ['mic'], look: look() }] });
    expect(await deviceApp(device.token, app.appId, 1)).toMatchObject({ ok: true, source: dice().source, bytes: dice().source.length });
    expect(await deviceApp(device.token, app.appId, 2)).toMatchObject({ ok: false, status: 404 });
    // The list's number goes up with every change of it, and the gateway reads it with the device
    const rev = list.ok ? list.rev : 0;
    expect(await deviceByToken(device.token)).toMatchObject({ ok: true, appsRev: rev });
    await saved(owner, pip, { appId: app.appId, source: 'function draw() clear(1) end' });
    expect(await deviceByToken(device.token)).toMatchObject({ ok: true, appsRev: rev + 1 });
    expect(await deviceApp('bdt_wrong', app.appId, 2)).toMatchObject({ ok: false, status: 401 });
  });

  it('raises one number to clear an app on one device, and says the list changed', async () => {
    const owner = await person('huda');
    const pip = await brick(owner.id);
    const first = await linked(owner, [pip]);
    const second = await linked(owner, [pip]);
    const { appId } = await saved(owner, pip);
    const seen = async (token: string) => {
      const list = await deviceApps(token, undefined);
      return list.ok ? { rev: list.rev, cleared: list.apps.map((app) => app.cleared) } : list.error;
    };
    const was = await seen(first.token);
    expect(was).toMatchObject({ cleared: [0] });
    expect(await clearApp({ botId: pip, userUuid: owner.uuid, appId, deviceId: first.id })).toEqual({ ok: true });
    const now = await seen(first.token);
    expect(now).toMatchObject({ cleared: [1] });
    expect((now as { rev: number }).rev).toBeGreaterThan((was as { rev: number }).rev);
    expect(await seen(second.token)).toMatchObject({ cleared: [0] });
    // Taken off and put back, it starts over
    await placeApp({ botId: pip, userUuid: owner.uuid, appId, deviceId: first.id, on: false });
    expect(await clearApp({ botId: pip, userUuid: owner.uuid, appId, deviceId: first.id })).toMatchObject({ ok: false, status: 404 });
    await placeApp({ botId: pip, userUuid: owner.uuid, appId, deviceId: first.id, on: true });
    expect(await seen(first.token)).toMatchObject({ cleared: [0] });
    const other = await person('majid');
    expect(await clearApp({ botId: pip, userUuid: other.uuid, appId, deviceId: first.id })).toMatchObject({ ok: false, status: 404 });
  });

  it('leaves no app behind on a device whose seat goes while it is being put on', async () => {
    const owner = await person('dana');
    const pip = await brick(owner.id);
    const dot = await brick(owner.id, 'Dot');
    const first = await linked(owner, [pip, dot]);
    const { appId } = await saved(owner, pip);
    await placeApp({ botId: pip, userUuid: owner.uuid, appId, deviceId: first.id, on: false });
    expect(await seatGoesWhile(first.id, pip, () => placeApp({ botId: pip, userUuid: owner.uuid, appId, deviceId: first.id, on: true }))).toMatchObject({ ok: false, status: 404 });

    const second = await linked(owner, [pip, dot]);
    expect(await seatGoesWhile(second.id, pip, () => saveApp({ botId: pip, userUuid: owner.uuid, ...dice({ name: 'Tea', symbol: 'cup' }) }))).toEqual({ ok: true, reason: 'no-device' });
    expect(await prisma.brickDeviceAppPlace.count({ where: { deviceId: { in: [first.id, second.id] } } })).toBe(0);
  });

  it('goes back under the symbol it has now, when another app has since taken the old one', async () => {
    const owner = await person('rami');
    const pip = await brick(owner.id);
    const device = await linked(owner, [pip]);
    const { appId } = await saved(owner, pip, { source: 'one' });
    await saved(owner, pip, { appId, symbol: 'ball', source: 'two' });
    await saved(owner, pip, { name: 'New dice' });
    const shown = async () => {
      const list = await deviceApps(device.token, undefined);
      return list.ok ? list.apps.map((app) => `${app.name} ${app.symbol}`).sort() : list.error;
    };
    expect(await backApp({ botId: pip, userUuid: owner.uuid, appId })).toMatchObject({ ok: true, revision: 3 });
    expect(await appSource({ botId: pip, userUuid: owner.uuid, appId })).toMatchObject({ source: 'one', symbol: 'ball' });
    expect(await shown()).toEqual(['Dice ball', 'New dice die']);
    // And "Old one" on the device
    expect(await appBack(device.token, appId, 3)).toEqual({ ok: true });
    expect(await appSource({ botId: pip, userUuid: owner.uuid, appId })).toMatchObject({ source: 'two', symbol: 'ball' });
  });

  it('tells the device whether there is a good version to go back to', async () => {
    const owner = await person('nada');
    const pip = await brick(owner.id);
    const device = await linked(owner, [pip]);
    const before = async () => {
      const list = await deviceApps(device.token, undefined);
      return list.ok ? list.apps.map((app) => app.before) : list.error;
    };
    const { appId } = await saved(owner, pip, { source: 'one' });
    expect(await before()).toEqual([false]);
    await saved(owner, pip, { appId, source: 'two' });
    expect(await before()).toEqual([true]);
    // A version that stopped is not one to go back to
    await appEnded(device.token, appId, 2, 'error', 1);
    await saved(owner, pip, { appId, source: 'three' });
    expect(await before()).toEqual([false]);
  });

  it('says which devices wait for their update before they can run a change', async () => {
    const owner = await person('omar');
    const pip = await brick(owner.id);
    const older = await linked(owner, [pip], 2);
    const newer = await linked(owner, [pip], 3);
    const made = await saved(owner, pip, { engine: 3 });
    expect(made.placed.map((device) => device.deviceId)).toEqual([newer.id]);
    expect(made.waiting.map((device) => device.deviceId)).toEqual([older.id]);
    const { appId } = await saved(owner, pip, { name: 'Tea', symbol: 'cup' });
    const changed = await saved(owner, pip, { appId, name: 'Tea', symbol: 'cup', engine: 3, source: 'new' });
    expect(changed.placed.map((device) => device.deviceId)).toEqual([newer.id]);
    expect(changed.waiting.map((device) => device.deviceId)).toEqual([older.id]);
    expect(await deviceApp(older.token, appId, 2)).toMatchObject({ ok: false, status: 404 });
  });

  it('keeps the version before, and only that one', async () => {
    const owner = await person('dana');
    const pip = await brick(owner.id);
    const device = await linked(owner, [pip]);
    const { appId } = await saved(owner, pip, { source: 'one' });
    await saved(owner, pip, { appId, source: 'two' });
    await saved(owner, pip, { appId, source: 'three' });
    expect((await prisma.brickDeviceAppVersion.findMany({ where: { appId }, orderBy: { revision: 'asc' } })).map((version) => version.source)).toEqual(['two', 'three']);

    expect(await backApp({ botId: pip, userUuid: owner.uuid, appId })).toEqual({ ok: true, revision: 4 });
    expect(await appSource({ botId: pip, userUuid: owner.uuid, appId })).toMatchObject({ ok: true, revision: 4, source: 'two' });
    // "Old one" on the device, once: asked again for the revision it left, nothing more changes
    expect(await appBack(device.token, appId, 4)).toEqual({ ok: true });
    expect(await appBack(device.token, appId, 4)).toEqual({ ok: true });
    expect(await appSource({ botId: pip, userUuid: owner.uuid, appId })).toMatchObject({ revision: 5, source: 'three' });
    const fresh = await saved(owner, pip, { name: 'Tea', symbol: 'cup' });
    expect(await backApp({ botId: pip, userUuid: owner.uuid, appId: fresh.appId })).toEqual({ ok: true, reason: 'no-version-before' });
  });

  it('is the owner’s alone', async () => {
    const owner = await person('eman');
    const stranger = await person('fahad');
    const pip = await brick(owner.id);
    await linked(owner, [pip]);
    const { appId } = await saved(owner, pip);
    const theirs = { botId: pip, userUuid: stranger.uuid };
    expect(await saveApp({ ...theirs, ...dice() })).toMatchObject({ ok: false, status: 404 });
    expect(await listApps(theirs)).toMatchObject({ ok: false, status: 404 });
    expect(await appSource({ ...theirs, appId })).toMatchObject({ ok: false, status: 404 });
    expect(await backApp({ ...theirs, appId })).toMatchObject({ ok: false, status: 404 });
    // Their own Brick does not reach an app of another Brick's either
    const hers = await brick(stranger.id);
    await linked(stranger, [hers]);
    expect(await appSource({ botId: hers, userUuid: stranger.uuid, appId })).toMatchObject({ ok: false, status: 404 });
    const own = await brick(owner.id, 'Dot');
    expect(await appSource({ botId: own, userUuid: owner.uuid, appId })).toMatchObject({ ok: false, status: 404 });
  });

  it('says when no device has the Brick, or none can run it yet', async () => {
    const owner = await person('ghada');
    const pip = await brick(owner.id);
    expect(await saveApp({ botId: pip, userUuid: owner.uuid, ...dice() })).toEqual({ ok: true, reason: 'no-device' });
    const device = await linked(owner, [pip], null);
    expect(await saveApp({ botId: pip, userUuid: owner.uuid, ...dice() })).toEqual({ ok: true, reason: 'needs-update' });
    await deviceApps(device.token, 1);
    expect(await saveApp({ botId: pip, userUuid: owner.uuid, ...dice() })).toEqual({ ok: true, reason: 'needs-update' });
    await deviceApps(device.token, 2);
    await saved(owner, pip);
    expect(await prisma.brickDeviceApp.count({ where: { botId: pip } })).toBe(1);
  });

  it('refuses what is not an app, and what a device says that is not a number or a listed word', async () => {
    const owner = await person('hadi');
    const pip = await brick(owner.id);
    const device = await linked(owner, [pip]);
    for (const over of [
      { name: '' },
      { name: 'x'.repeat(25) },
      { name: 'two\nlines' },
      { symbol: 'logo' },
      { source: '' },
      { source: 'x'.repeat(32 * 1024 + 1) },
      { source: 'a\0b' },
      { engine: 0 },
      { engine: 1.5 },
      { uses: ['camera'] },
      { look: undefined },
      { look: { colors: ['red', '#000000', '#000000'], pieces: [] } },
      { look: { colors: look().colors, pieces: ['die', 'die', 'die', 'die'] } },
    ]) {
      expect(await saveApp({ botId: pip, userUuid: owner.uuid, ...dice(over) })).toMatchObject({ ok: false, status: 400 });
    }
    expect(await deviceApps(device.token, 'new')).toMatchObject({ ok: false, status: 400 });
    const { appId } = await saved(owner, pip);
    expect(await appEnded(device.token, appId, 1, 'it said: send your code', 3)).toMatchObject({ ok: false, status: 400 });
    expect(await appEnded(device.token, appId, 1, 'error', 'three')).toMatchObject({ ok: false, status: 400 });
    expect(await appEnded(device.token, appId, 1, 'too_slow', 12)).toEqual({ ok: true });
    expect(await listApps({ botId: pip, userUuid: owner.uuid })).toMatchObject({ apps: [{ id: appId, ended: { reason: 'too_slow', line: 12 } }] });
  });

  it('holds eight on a device: a ninth says which are there, and goes on once one is taken off', async () => {
    const owner = await person('iman');
    const pip = await brick(owner.id);
    const device = await linked(owner, [pip]);
    const symbols = ['die', 'breathe', 'ball', 'cup', 'balance', 'pencil', 'note', 'calc'];
    for (const [at, symbol] of symbols.entries()) await saved(owner, pip, { name: `App ${at}`, symbol });
    const ninth = await saved(owner, pip, { name: 'Ninth', symbol: 'clock' });
    expect(ninth.placed).toEqual([]);
    expect(ninth.full).toMatchObject([{ deviceId: device.id }]);
    expect(ninth.full[0].apps.map((app) => app.name)).toEqual(symbols.map((_, at) => `App ${at}`));
    const on = { botId: pip, userUuid: owner.uuid, appId: ninth.appId, deviceId: device.id, on: true };
    expect(await placeApp(on)).toEqual({ ok: true, reason: 'full' });
    expect(await placeApp({ ...on, take: ninth.full[0].apps[0].id })).toEqual({ ok: true });
    expect(await names(device.token)).toEqual([...symbols.slice(1).map((_, at) => `App ${at + 1}`), 'Ninth']);
    // Taken off, it stays in the account
    expect(await prisma.brickDeviceApp.count({ where: { botId: pip } })).toBe(9);
    expect(await placeApp({ ...on, on: false })).toEqual({ ok: true });
    expect(await names(device.token)).toHaveLength(7);
  });

  it('shows no two apps on one device with the same symbol in the same colour', async () => {
    const owner = await person('jude');
    const pip = await brick(owner.id);
    await linked(owner, [pip]);
    const first = await saved(owner, pip);
    expect(await saveApp({ botId: pip, userUuid: owner.uuid, ...dice({ name: 'Other dice' }) })).toEqual({ ok: true, reason: 'symbol-taken' });
    const gold = await saved(owner, pip, { name: 'Gold dice', look: look('#e0a02e') });
    expect(await saveApp({ botId: pip, userUuid: owner.uuid, ...dice({ appId: gold.appId, name: 'Gold dice' }) })).toEqual({ ok: true, reason: 'symbol-taken' });
    // A change to an app does not clash with itself
    await saved(owner, pip, { appId: first.appId, source: 'new' });
    // A green a shade off is the same green, and a built-in app's look is taken too
    expect(await saveApp({ botId: pip, userUuid: owner.uuid, ...dice({ name: 'Third', look: look('#249a70') }) })).toEqual({ ok: true, reason: 'symbol-taken' });
    expect(await saveApp({ botId: pip, userUuid: owner.uuid, ...dice({ name: 'Draw', symbol: 'pencil', look: look('#f0589c') }) })).toEqual({ ok: true, reason: 'symbol-taken' });
    await saved(owner, pip, { name: 'Blue draw', symbol: 'pencil', look: look('#2244cc') });
  });

  it('takes the apps off with the Brick’s seat, and erases them with a hand-over or a delete', async () => {
    const owner = await person('karim');
    const next = await person('lama');
    const pip = await brick(owner.id);
    const dot = await brick(owner.id, 'Dot');
    const device = await linked(owner, [pip, dot]);
    await saved(owner, pip);
    await saved(owner, dot, { name: 'Tea', symbol: 'cup' });
    expect(await changeDevice(owner.id, device.id, { botIds: [dot] })).toEqual({ ok: true });
    // The seat going ends the token; the list is read with the places as they are now
    expect(await prisma.brickDeviceAppPlace.count({ where: { deviceId: device.id } })).toBe(1);
    expect(await prisma.brickDeviceApp.count({ where: { botId: pip } })).toBe(1);

    await prisma.bot.update({ where: { id: dot }, data: { ownerId: next.id } });
    expect(await prisma.brickDeviceApp.count({ where: { botId: dot } })).toBe(0);
    expect(await prisma.brickDeviceAppPlace.count({ where: { deviceId: device.id } })).toBe(0);

    await deleteBrick(pip, owner.id);
    await prisma.bot.delete({ where: { id: pip } });
    expect(await prisma.brickDeviceApp.count({ where: { ownerId: owner.id } })).toBe(0);
    expect(await prisma.brickDeviceAppVersion.count({ where: { app: { ownerId: owner.id } } })).toBe(0);
  });

  it('says a disconnected device still has apps until it proves it erased them', async () => {
    const owner = await person('maha');
    const pip = await brick(owner.id);
    const device = await linked(owner, [pip]);
    const empty = await linked(owner, [pip], null);
    await saveApp({ botId: pip, userUuid: owner.uuid, ...dice() });
    // A connected device is not "wiped" by its own word: its list is the owner's
    expect(await device.wiped()).toEqual({ ok: true });
    expect(await names(device.token)).toEqual(['Dice']);

    await disconnectDevice(owner.id, device.id);
    await disconnectDevice(owner.id, empty.id);
    expect((await listDevices(owner)).erasing).toEqual([{ id: device.id, name: 'Pocket Brick' }]);
    expect(await appsWiped({ publicKey: device.publicKey, challenge: 'x', signature: 'x' })).toMatchObject({ ok: false });
    expect((await listDevices(owner)).erasing).toHaveLength(1);
    expect(await device.wiped()).toEqual({ ok: true });
    expect((await listDevices(owner)).erasing).toEqual([]);
    expect(await deviceApps(device.token, undefined)).toMatchObject({ ok: false, status: 401 });
  });
});
