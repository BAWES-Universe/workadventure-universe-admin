/**
 * The small apps a Brick makes for its owner's linked device (apps contract, A2 to A10). Orbit keeps the text, the version
 * before it, and which devices have it. Only the owner of a Brick reaches its apps, and every request of a device is
 * checked against the link, the owner, the seat and the revision as they are at that moment. Nothing an app or a device
 * says is read as words: what a device sends is a number or one of a fixed list, and is checked for its shape.
 */
import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { APP_END_REASONS, APP_ENGINE_MAX, APP_LINE_MAX, APP_NAME_MAX, APP_SOURCE_MAX, APP_SYMBOLS, APP_USES, APPS_PER_DEVICE, BUILT_IN_APPS, sameColour, type AppLook } from './app-values';
import { readPublicKey, signedBy } from './crypto';
import { badRequest, deviceRefused, staleChallenge, tooMany, type Refusal } from './errors';
import { withinLimits } from './limits';
import { holdOwnBricks, lockDevice, lockKey } from './seats';
import { holdByToken, takeChallenge } from './tokens';

type Tx = Prisma.TransactionClient;

/** This Brick or app is not the asker's. One answer for every such case. */
export const noApp: Refusal = { ok: false, status: 404, error: 'Not found' };

/** Why nothing was kept or changed, for the Brick to act on. */
export type AppReason = 'no-device' | 'needs-update' | 'symbol-taken' | 'full' | 'no-version-before';

export interface DeviceRef {
  deviceId: string;
  name: string;
}

export interface FullDevice extends DeviceRef {
  /** What is on it, for the question which one to take off. */
  apps: { id: string; name: string }[];
}

/** `waiting`: devices whose board can't run this text yet. They need their update; one that had the app keeps its old text. */
export type Saved = { ok: true; appId: string; revision: number; placed: DeviceRef[]; full: FullDevice[]; waiting: DeviceRef[] } | { ok: true; reason: AppReason } | Refusal;

interface Version {
  name: string;
  symbol: string;
  source: string;
  engine: number;
  uses: string[];
  look: AppLook;
}

const HEX = /^#[0-9a-f]{6}$/;
const isSymbol = (value: unknown): value is string => typeof value === 'string' && (APP_SYMBOLS as readonly string[]).includes(value);
const wholeIn = (value: unknown, low: number, high: number): value is number => typeof value === 'number' && Number.isInteger(value) && value >= low && value <= high;
const isId = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 64;

function readLook(value: unknown): AppLook | null {
  if (!value || typeof value !== 'object') return null;
  const { colors, pieces } = value as { colors?: unknown; pieces?: unknown };
  if (!Array.isArray(colors) || colors.length !== 3 || !colors.every((color) => typeof color === 'string' && HEX.test(color.toLowerCase()))) return null;
  if (!Array.isArray(pieces) || pieces.length > 3 || !pieces.every(isSymbol)) return null;
  return { colors: colors.map((color) => (color as string).toLowerCase()) as AppLook['colors'], pieces: pieces as string[] };
}

function readVersion(input: { name: unknown; symbol: unknown; source: unknown; engine: unknown; uses: unknown; look: unknown }): Version | null {
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  const { symbol, source, engine } = input;
  const uses = input.uses === undefined ? [] : input.uses;
  const look = readLook(input.look);
  if (!name || [...name].length > APP_NAME_MAX || /\p{Cc}/u.test(name) || !isSymbol(symbol) || !look) return null;
  if (typeof source !== 'string' || !source || source.includes('\0') || Buffer.byteLength(source, 'utf8') > APP_SOURCE_MAX) return null;
  if (!wholeIn(engine, 1, APP_ENGINE_MAX)) return null;
  if (!Array.isArray(uses) || !uses.every((use) => (APP_USES as readonly string[]).includes(use))) return null;
  return { name, symbol, source, engine, uses: [...new Set(uses as string[])], look };
}

const sha256Of = (source: string) => createHash('sha256').update(source, 'utf8').digest('hex');

/** One change to a person's apps at a time, taken before the Bricks and the devices. */
async function lockApps(tx: Tx, ownerId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`brick-apps:${ownerId}`}))`;
}

/** The person and their own Brick, both held. Null for a Brick that is not theirs, is deleted or lives on a map. */
async function owned(tx: Tx, userUuid: unknown, botId: unknown): Promise<{ ownerId: string; botId: string } | null> {
  if (!isId(userUuid) || !isId(botId)) return null;
  const user = await tx.user.findUnique({ where: { uuid: userUuid }, select: { id: true } });
  if (!user) return null;
  await lockApps(tx, user.id);
  const bricks = await holdOwnBricks(tx, user.id, [botId]);
  return bricks.has(botId) ? { ownerId: user.id, botId } : null;
}

const ownApp = (tx: Tx, who: { ownerId: string; botId: string }, appId: unknown) =>
  isId(appId) ? tx.brickDeviceApp.findFirst({ where: { id: appId, ownerId: who.ownerId, botId: who.botId } }) : Promise.resolve(null);

/** The owner's connected devices that have this Brick. */
const devicesWith = (tx: Tx, who: { ownerId: string; botId: string }) =>
  tx.brickDevice.findMany({
    where: { ownerId: who.ownerId, revokedAt: null, seats: { some: { botId: who.botId } } },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { id: true, name: true, appEngine: true },
  });

/** Held in one order, so that two changes never wait on each other both ways. */
async function lockDevices(tx: Tx, deviceIds: string[]): Promise<void> {
  for (const id of [...deviceIds].sort()) await lockDevice(tx, id);
}

const onDevice = (tx: Tx, deviceId: string) =>
  tx.brickDeviceAppPlace.findMany({
    where: { deviceId },
    orderBy: [{ addedAt: 'asc' }, { appId: 'asc' }],
    select: { app: { select: { id: true, name: true, symbol: true, revision: true, versions: { orderBy: { revision: 'desc' }, take: 1, select: { look: true } } } } },
  });

/** Whether a built-in app, or another app on one of these devices, shows this symbol in a colour that looks the same. */
async function symbolTaken(tx: Tx, deviceIds: string[], symbol: string, color: string, but?: string): Promise<boolean> {
  if (BUILT_IN_APPS.some((app) => app.symbol === symbol && sameColour(app.color, color))) return true;
  for (const deviceId of deviceIds) {
    for (const { app } of await onDevice(tx, deviceId)) {
      const theirs = (app.versions[0]?.look as unknown as AppLook | undefined)?.colors[0];
      if (app.id !== but && app.symbol === symbol && theirs && sameColour(theirs, color)) return true;
    }
  }
  return false;
}

/** A new revision of an app, keeping it and the one before. */
async function revise(tx: Tx, app: { id: string; revision: number }, version: Version): Promise<number> {
  const revision = app.revision + 1;
  await tx.brickDeviceAppVersion.create({ data: { appId: app.id, revision, sha256: sha256Of(version.source), ...version, look: version.look as unknown as Prisma.InputJsonValue } });
  await tx.brickDeviceApp.update({ where: { id: app.id }, data: { name: version.name, symbol: version.symbol, revision } });
  await tx.brickDeviceAppVersion.deleteMany({ where: { appId: app.id, revision: { lt: app.revision } } });
  return revision;
}

const ref = (device: { id: string; name: string }): DeviceRef => ({ deviceId: device.id, name: device.name });

/** The device a spoken turn came from, out of the turn's name (turnIdOf). */
const deviceOfTurn = (turnId: unknown): string | null => (typeof turnId === 'string' && turnId.startsWith('dev:') ? turnId.split(':')[1] || null : null);

/**
 * A new app, or a new revision of one. Asked on a device (`turnId`), a new app goes on that one; asked in the chat, on
 * every connected device that has this Brick and has room. A change keeps the app where it is.
 */
export async function saveApp(input: { botId: unknown; userUuid: unknown; appId?: unknown; turnId?: unknown; name: unknown; symbol: unknown; source: unknown; engine: unknown; uses?: unknown; look: unknown }): Promise<Saved> {
  const version = readVersion({ name: input.name, symbol: input.symbol, source: input.source, engine: input.engine, uses: input.uses, look: input.look });
  if (!version) return badRequest;
  return prisma.$transaction(async (tx): Promise<Saved> => {
    const who = await owned(tx, input.userUuid, input.botId);
    if (!who) return noApp;
    const devices = await devicesWith(tx, who);

    if (input.appId !== undefined) {
      const app = await ownApp(tx, who, input.appId);
      if (!app) return noApp;
      const places = await tx.brickDeviceAppPlace.findMany({ where: { appId: app.id }, select: { device: { select: { id: true, name: true, appEngine: true } } } });
      const ids = places.map((place) => place.device.id);
      await lockDevices(tx, ids);
      if (await symbolTaken(tx, ids, version.symbol, version.look.colors[0], app.id)) return { ok: true, reason: 'symbol-taken' };
      const revision = await revise(tx, app, version);
      const runs = (place: (typeof places)[number]) => (place.device.appEngine ?? 0) >= version.engine;
      return { ok: true, appId: app.id, revision, placed: places.filter(runs).map((place) => ref(place.device)), full: [], waiting: places.filter((place) => !runs(place)).map((place) => ref(place.device)) };
    }

    const asked = deviceOfTurn(input.turnId);
    const candidates = asked ? devices.filter((device) => device.id === asked) : devices;
    if (candidates.length === 0) return { ok: true, reason: 'no-device' };
    const able = candidates.filter((device) => (device.appEngine ?? 0) >= version.engine);
    if (able.length === 0) return { ok: true, reason: 'needs-update' };
    await lockDevices(tx, able.map((device) => device.id));
    // Read again with the devices held: a seat can have gone, or a link ended, since the first read
    const still = new Set((await devicesWith(tx, who)).map((device) => device.id));
    const open = able.filter((device) => still.has(device.id));
    if (open.length === 0) return { ok: true, reason: 'no-device' };
    if (await symbolTaken(tx, open.map((device) => device.id), version.symbol, version.look.colors[0])) return { ok: true, reason: 'symbol-taken' };

    const app = await tx.brickDeviceApp.create({ data: { ownerId: who.ownerId, botId: who.botId, name: version.name, symbol: version.symbol } });
    await tx.brickDeviceAppVersion.create({ data: { appId: app.id, revision: 1, sha256: sha256Of(version.source), ...version, look: version.look as unknown as Prisma.InputJsonValue } });
    const placed: DeviceRef[] = [];
    const full: FullDevice[] = [];
    for (const device of open) {
      const there = await onDevice(tx, device.id);
      if (there.length >= APPS_PER_DEVICE) {
        full.push({ ...ref(device), apps: there.map((place) => ({ id: place.app.id, name: place.app.name })) });
        continue;
      }
      await tx.brickDeviceAppPlace.create({ data: { deviceId: device.id, appId: app.id } });
      placed.push(ref(device));
    }
    return { ok: true, appId: app.id, revision: 1, placed, full, waiting: candidates.filter((device) => !able.includes(device)).map(ref) };
  });
}

/**
 * Puts an app on a connected device that has its Brick, or takes it off. `take` is another of the owner's apps to take
 * off first, as for a ninth app. Taking an app off a device never deletes it from the account.
 */
export async function placeApp(input: { botId: unknown; userUuid: unknown; appId: unknown; deviceId: unknown; on: unknown; take?: unknown }): Promise<{ ok: true } | { ok: true; reason: AppReason } | Refusal> {
  const { deviceId, on, take } = input;
  if (!isId(deviceId) || typeof on !== 'boolean' || (take !== undefined && !isId(take))) return badRequest;
  return prisma.$transaction(async (tx) => {
    const who = await owned(tx, input.userUuid, input.botId);
    const app = who ? await ownApp(tx, who, input.appId) : null;
    if (!who || !app) return noApp;
    // Held first: a seat that goes meanwhile would leave a place behind that nobody can take off
    await lockDevice(tx, deviceId);
    const device = (await devicesWith(tx, who)).find((one) => one.id === deviceId);
    if (!device) return noApp;
    if (!on) {
      await tx.brickDeviceAppPlace.deleteMany({ where: { deviceId, appId: app.id } });
      return { ok: true as const };
    }
    const version = await tx.brickDeviceAppVersion.findUniqueOrThrow({ where: { appId_revision: { appId: app.id, revision: app.revision } } });
    if ((device.appEngine ?? 0) < version.engine) return { ok: true as const, reason: 'needs-update' as const };
    const there = (await onDevice(tx, deviceId)).map((place) => place.app.id);
    if (there.includes(app.id)) return { ok: true as const };
    const leaving = take !== undefined && there.includes(take) ? take : undefined;
    if (there.length - (leaving ? 1 : 0) >= APPS_PER_DEVICE) return { ok: true as const, reason: 'full' as const };
    // Nothing is taken off until the new one is sure to go on
    if (await symbolTaken(tx, [deviceId], app.symbol, (version.look as unknown as AppLook).colors[0], leaving)) return { ok: true as const, reason: 'symbol-taken' as const };
    if (leaving) await tx.brickDeviceAppPlace.deleteMany({ where: { deviceId, appId: leaving } });
    await tx.brickDeviceAppPlace.create({ data: { deviceId, appId: app.id } });
    return { ok: true as const };
  });
}

/**
 * The owner tapped to erase what an app has saved on one device. The board erases when it next sees the number higher, so
 * a device that is offline hears it later. Nothing in the account changes, and it cannot be undone.
 */
export async function clearApp(input: { botId: unknown; userUuid: unknown; appId: unknown; deviceId: unknown }): Promise<{ ok: true } | Refusal> {
  const { deviceId } = input;
  if (!isId(deviceId)) return badRequest;
  return prisma.$transaction(async (tx) => {
    const who = await owned(tx, input.userUuid, input.botId);
    const app = who ? await ownApp(tx, who, input.appId) : null;
    if (!who || !app || !(await devicesWith(tx, who)).some((one) => one.id === deviceId)) return noApp;
    await lockDevice(tx, deviceId);
    const raised = await tx.brickDeviceAppPlace.updateMany({ where: { deviceId, appId: app.id }, data: { cleared: { increment: 1 } } });
    return raised.count ? { ok: true as const } : noApp;
  });
}

/**
 * Brings the version before back, as a new revision. The one just left is then the one before. Where another app on one of
 * its devices has since taken the old symbol and colour, it keeps the ones it shows now. The caller holds `lockApps`.
 */
async function goBack(tx: Tx, app: { id: string; revision: number }): Promise<number | null> {
  const before = await tx.brickDeviceAppVersion.findUnique({ where: { appId_revision: { appId: app.id, revision: app.revision - 1 } } });
  if (!before) return null;
  const { name, source, engine, uses } = before;
  let { symbol, look } = before;
  const places = await tx.brickDeviceAppPlace.findMany({ where: { appId: app.id }, select: { deviceId: true } });
  if (await symbolTaken(tx, places.map((place) => place.deviceId), symbol, (look as unknown as AppLook).colors[0], app.id)) {
    ({ symbol, look } = await tx.brickDeviceAppVersion.findUniqueOrThrow({ where: { appId_revision: { appId: app.id, revision: app.revision } } }));
  }
  return revise(tx, app, { name, symbol, source, engine, uses, look: look as unknown as AppLook });
}

export async function backApp(input: { botId: unknown; userUuid: unknown; appId: unknown }): Promise<{ ok: true; revision: number } | { ok: true; reason: AppReason } | Refusal> {
  return prisma.$transaction(async (tx) => {
    const who = await owned(tx, input.userUuid, input.botId);
    const app = who ? await ownApp(tx, who, input.appId) : null;
    if (!who || !app) return noApp;
    const revision = await goBack(tx, app);
    return revision === null ? { ok: true as const, reason: 'no-version-before' as const } : { ok: true as const, revision };
  });
}

/** This Brick's apps for its owner, and the devices that have the Brick. */
export async function listApps(input: { botId: unknown; userUuid: unknown }) {
  return prisma.$transaction(async (tx) => {
    const who = await owned(tx, input.userUuid, input.botId);
    if (!who) return noApp;
    const apps = await tx.brickDeviceApp.findMany({
      where: { ownerId: who.ownerId, botId: who.botId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      include: {
        versions: { select: { revision: true, engine: true, uses: true, endReason: true, endLine: true } },
        places: { select: { device: { select: { id: true, name: true } } } },
      },
    });
    const devices = [];
    for (const device of await devicesWith(tx, who)) {
      devices.push({ ...ref(device), engine: device.appEngine, apps: (await onDevice(tx, device.id)).map((place) => ({ id: place.app.id, name: place.app.name })) });
    }
    return {
      ok: true as const,
      apps: apps.map((app) => {
        const current = app.versions.find((version) => version.revision === app.revision);
        return {
          id: app.id,
          name: app.name,
          symbol: app.symbol,
          revision: app.revision,
          hasBefore: app.versions.some((version) => version.revision === app.revision - 1),
          engine: current?.engine,
          uses: current?.uses ?? [],
          on: app.places.map((place) => ref(place.device)),
          ...(current?.endReason ? { ended: { reason: current.endReason, line: current.endLine ?? 0 } } : {}),
        };
      }),
      devices,
    };
  });
}

/** The current text of an app, for its own Brick to change or mend. */
export async function appSource(input: { botId: unknown; userUuid: unknown; appId: unknown }) {
  return prisma.$transaction(async (tx) => {
    const who = await owned(tx, input.userUuid, input.botId);
    const app = who ? await ownApp(tx, who, input.appId) : null;
    if (!who || !app) return noApp;
    const version = await tx.brickDeviceAppVersion.findUniqueOrThrow({ where: { appId_revision: { appId: app.id, revision: app.revision } } });
    return { ok: true as const, revision: app.revision, name: version.name, symbol: version.symbol, source: version.source, engine: version.engine, uses: version.uses, look: version.look };
  });
}

/* --------------------------------------------- what a device asks, through the gateway --------------------------------------------- */

/** The apps a held device may have now: on it, their Brick still on it and still its owner's. */
const held = (tx: Tx, device: { deviceId: string; ownerId: string }, appId?: string) =>
  tx.brickDeviceAppPlace.findMany({
    where: {
      deviceId: device.deviceId,
      ...(appId ? { appId } : {}),
      app: { ownerId: device.ownerId, bot: { ownerId: device.ownerId, roomId: null, deletedAt: null, deviceSeats: { some: { deviceId: device.deviceId } } } },
    },
    orderBy: [{ addedAt: 'asc' }, { appId: 'asc' }],
    select: {
      cleared: true,
      app: {
        select: {
          id: true,
          revision: true,
          bot: { select: { deviceSeats: { where: { deviceId: device.deviceId }, select: { id: true } } } },
          // The current revision and the one before
          versions: { orderBy: { revision: 'desc' }, take: 2 },
        },
      },
    },
  });

/** The list a device keeps. `engine`: what the board said it runs, when it says. */
export async function deviceApps(token: unknown, engine: unknown, now: Date = new Date()) {
  if (engine !== undefined && !wholeIn(engine, 1, APP_ENGINE_MAX)) return badRequest;
  return prisma.$transaction(async (tx) => {
    const device = await holdByToken(tx, token, now);
    if (!device) return deviceRefused;
    const { appsRev } = await tx.brickDevice.update({ where: { id: device.deviceId }, data: engine === undefined ? {} : { appEngine: engine }, select: { appsRev: true } });
    const apps = (await held(tx, device)).map(({ app, cleared }) => {
      const [version, before] = app.versions;
      return {
        id: app.id,
        revision: app.revision,
        name: version.name,
        symbol: version.symbol,
        seat: app.bot.deviceSeats[0].id,
        bytes: Buffer.byteLength(version.source, 'utf8'),
        sha256: version.sha256,
        engine: version.engine,
        uses: version.uses,
        look: version.look,
        // Whether "Old one" has anything good to go back to
        before: !!before && before.revision === app.revision - 1 && !before.endReason,
        cleared,
      };
    });
    return { ok: true as const, rev: appsRev, apps };
  });
}

/** One app's text, when it is still the revision asked for and the device can run it. */
export async function deviceApp(token: unknown, id: unknown, revision: unknown, now: Date = new Date()) {
  if (!isId(id) || !wholeIn(revision, 1, Number.MAX_SAFE_INTEGER)) return badRequest;
  return prisma.$transaction(async (tx) => {
    const device = await holdByToken(tx, token, now);
    if (!device) return deviceRefused;
    const [place] = await held(tx, device, id);
    const version = place?.app.versions[0];
    const { appEngine } = await tx.brickDevice.findUniqueOrThrow({ where: { id: device.deviceId }, select: { appEngine: true } });
    if (!place || !version || place.app.revision !== revision || (appEngine ?? 0) < version.engine) return noApp;
    return { ok: true as const, id, revision, bytes: Buffer.byteLength(version.source, 'utf8'), sha256: version.sha256, engine: version.engine, source: version.source };
  });
}

/** A device says an app stopped: one of a fixed list of reasons and a line number, kept on that revision. */
export async function appEnded(token: unknown, id: unknown, revision: unknown, reason: unknown, line: unknown, now: Date = new Date()): Promise<{ ok: true } | Refusal> {
  if (!isId(id) || !wholeIn(revision, 1, Number.MAX_SAFE_INTEGER) || !(APP_END_REASONS as readonly unknown[]).includes(reason) || !wholeIn(line, 0, APP_LINE_MAX)) return badRequest;
  return prisma.$transaction(async (tx) => {
    const device = await holdByToken(tx, token, now);
    if (!device) return deviceRefused;
    if ((await held(tx, device, id)).length === 0) return noApp;
    await tx.brickDeviceAppVersion.updateMany({ where: { appId: id, revision }, data: { endReason: reason as string, endLine: line } });
    return { ok: true as const };
  });
}

/** "Old one" on the device: the version before, when the one it names is still the current one. */
export async function appBack(token: unknown, id: unknown, revision: unknown, now: Date = new Date()): Promise<{ ok: true } | { ok: true; reason: AppReason } | Refusal> {
  if (!isId(id) || !wholeIn(revision, 1, Number.MAX_SAFE_INTEGER)) return badRequest;
  // Whose apps to hold is read first: the owner's lock is taken before the device's, as everywhere else here
  const before = await prisma.brickDeviceApp.findUnique({ where: { id }, select: { ownerId: true } });
  return prisma.$transaction(async (tx) => {
    if (before) await lockApps(tx, before.ownerId);
    const device = await holdByToken(tx, token, now);
    if (!device) return deviceRefused;
    const [place] = await held(tx, device, id);
    if (!place) return noApp;
    // Asked again after it was done: nothing more is changed
    if (place.app.revision !== revision) return { ok: true as const };
    return (await goBack(tx, place.app)) === null ? { ok: true as const, reason: 'no-version-before' as const } : { ok: true as const };
  });
}

/**
 * A signed-out device says it has erased its apps. It has no token then, so it proves it holds its key, as at sign-in.
 * The answer is the same whatever Orbit holds, and says nothing of who had it.
 */
export async function appsWiped(input: { publicKey: unknown; challenge: unknown; signature: unknown; address?: string | null }, now: Date = new Date()): Promise<{ ok: true } | Refusal> {
  const read = readPublicKey(input.publicKey);
  if (!read || typeof input.challenge !== 'string') return badRequest;
  if (!signedBy(read, 'wiped', [input.challenge, read.text], input.signature)) return deviceRefused;
  if (!(await withinLimits([['deviceKey', read.text], ['deviceAddress', input.address]], now))) return tooMany;
  if (!(await takeChallenge(read.text, input.challenge, now))) return staleChallenge;
  await prisma.$transaction(async (tx) => {
    await lockKey(tx, read.text);
    // Only a link that is over: a connected device's list is changed by its owner alone
    await tx.brickDevice.updateMany({ where: { publicKey: read.text, revokedAt: { not: null } }, data: { appsWipedAt: now } });
  });
  return { ok: true };
}
