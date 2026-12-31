import { addNotice, clearNotices } from '@/lib/notices';
import { sendPush } from '@/lib/push';

/**
 * Telling an owner about their device, the ways Orbit can without a game change: a notice on Orbit home and a push.
 * A message in the Brick's own chat is not one of them: only the bot server speaks in a chat, and it says only what it
 * was built to say.
 */
export const DEVICE_NOTICE = 'brick-device';
export const devicePath = (deviceId: string) => `/admin/devices#device-${deviceId}`;

/** A push that never fails what it tells about: that has already happened. */
async function push(ownerId: string, deviceId: string, title: string, body: string): Promise<void> {
  try {
    // No `url`: the game's service worker only opens the game's own addresses, so a tap just opens Universe
    await sendPush(ownerId, 'directMessages', { title, body, tag: `brick-device:${deviceId}` });
  } catch (error) {
    console.error('[Devices] Could not send the push:', error instanceof Error ? error.name : 'unknown');
  }
}

/** A notice and a push about a device that has left its owner. It points at the list, as the device is no longer there. */
async function tellLeft(ownerId: string, deviceId: string, dedupeKey: string, title: string, body: string): Promise<void> {
  await clearLinkedNotice(ownerId, deviceId);
  try {
    await addNotice({ userId: ownerId, kind: DEVICE_NOTICE, dedupeKey, title, body, badge: null, href: '/admin/devices' });
  } catch (error) {
    console.error('[Devices] Could not write the notice:', error instanceof Error ? error.message : 'unknown');
  }
  await push(ownerId, deviceId, title, body);
}

/** Unlink on the device ended the link. */
export const tellUnlinked = (ownerId: string, deviceId: string, name: string, linkNumber: number): Promise<void> =>
  tellLeft(ownerId, deviceId, `unlinked:${deviceId}:${linkNumber}`, `${name} was unlinked`, 'This was done on the device. Your Bricks are safe.');

/** A press on the device linked it to another account while this link was live. Never says whose. */
export const tellMoved = (ownerId: string, deviceId: string, name: string, linkNumber: number): Promise<void> =>
  tellLeft(ownerId, deviceId, `moved:${deviceId}:${linkNumber}`, `${name} was linked to another account`, 'It left your account. Your Bricks are safe.');

export async function tellLinked(ownerId: string, deviceId: string, name: string, linkNumber: number): Promise<void> {
  await clear(ownerId, `copied:${deviceId}:`);
  const body = `${name} is linked. If that wasn’t you, disconnect it now.`;
  try {
    await addNotice({ userId: ownerId, kind: DEVICE_NOTICE, dedupeKey: `linked:${deviceId}:${linkNumber}`, title: 'A device was linked', body, badge: null, href: devicePath(deviceId) });
  } catch (error) {
    console.error('[Devices] Could not write the notice:', error instanceof Error ? error.message : 'unknown');
  }
  await push(ownerId, deviceId, 'A device was linked', body);
}

/** Two holders of one key: the link has been ended, and the owner is told why (contract part 7, check D). */
export async function tellCopied(ownerId: string, deviceId: string, name: string, linkNumber: number): Promise<void> {
  await clearLinkedNotice(ownerId, deviceId);
  const body = `${name} was disconnected. Someone may have copied it. Link it again to use it.`;
  try {
    await addNotice({ userId: ownerId, kind: DEVICE_NOTICE, dedupeKey: `copied:${deviceId}:${linkNumber}`, title: 'A device was disconnected', body, badge: null, href: '/admin/devices' });
  } catch (error) {
    console.error('[Devices] Could not write the notice:', error instanceof Error ? error.message : 'unknown');
  }
  await push(ownerId, deviceId, 'A device was disconnected', body);
}

async function clear(ownerId: string, prefix: string): Promise<void> {
  try {
    await clearNotices(ownerId, DEVICE_NOTICE, prefix);
  } catch (error) {
    console.error('[Devices] Could not clear the notice:', error instanceof Error ? error.message : 'unknown');
  }
}

export const clearLinkedNotice = (ownerId: string, deviceId: string): Promise<void> => clear(ownerId, `linked:${deviceId}:`);
