import { addNotice, clearNotices } from '@/lib/notices';
import { sendPush } from '@/lib/push';

/**
 * Telling the owner a device was linked, the ways Orbit can without a game change: a notice on Orbit home and a push.
 * A message in the Brick's own chat is not one of them: only the bot server speaks in a chat, and it says only what it
 * was built to say.
 */
export const DEVICE_NOTICE = 'brick-device';
export const devicePath = (deviceId: string) => `/admin/devices#device-${deviceId}`;

export async function tellLinked(ownerId: string, deviceId: string, name: string, linkNumber: number): Promise<void> {
  await clear(ownerId, `copied:${deviceId}:`);
  const body = `${name} is linked. If that wasn’t you, disconnect it now.`;
  try {
    await addNotice({ userId: ownerId, kind: DEVICE_NOTICE, dedupeKey: `linked:${deviceId}:${linkNumber}`, title: 'A device was linked', body, badge: null, href: devicePath(deviceId) });
  } catch (error) {
    console.error('[Devices] Could not write the notice:', error instanceof Error ? error.message : 'unknown');
  }
  // No `url`: the game's service worker only opens the game's own addresses, so a tap just opens Universe
  await sendPush(ownerId, 'directMessages', { title: 'A device was linked', body, tag: `brick-device:${deviceId}` });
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
  await sendPush(ownerId, 'directMessages', { title: 'A device was disconnected', body, tag: `brick-device:${deviceId}` });
}

/** A device asks for its owner's OK. One message for each request. */
export async function tellAsking(ownerId: string, deviceId: string, name: string, askedAt: Date): Promise<void> {
  await clearAskingNotice(ownerId, deviceId);
  const title = `${name} started again`;
  const body = 'Tap to let it use your Bricks.';
  try {
    await addNotice({ userId: ownerId, kind: DEVICE_NOTICE, dedupeKey: `asking:${deviceId}:${askedAt.getTime()}`, title, body, badge: null, href: devicePath(deviceId) });
  } catch (error) {
    console.error('[Devices] Could not write the notice:', error instanceof Error ? error.message : 'unknown');
  }
  await sendPush(ownerId, 'directMessages', { title, body, tag: `brick-device:${deviceId}` });
}

/** An OK given while another run of the device was still let in: that one has ended. */
export async function tellReplaced(ownerId: string, deviceId: string, name: string, at: Date): Promise<void> {
  await clear(ownerId, `replaced:${deviceId}:`);
  try {
    await addNotice({ userId: ownerId, kind: DEVICE_NOTICE, dedupeKey: `replaced:${deviceId}:${at.getTime()}`, title: `${name} was let in again`, body: 'The earlier session ended.', badge: null, href: devicePath(deviceId) });
  } catch (error) {
    console.error('[Devices] Could not write the notice:', error instanceof Error ? error.message : 'unknown');
  }
}

export const clearAskingNotice = (ownerId: string, deviceId: string): Promise<void> => clear(ownerId, `asking:${deviceId}:`);

async function clear(ownerId: string, prefix: string): Promise<void> {
  try {
    await clearNotices(ownerId, DEVICE_NOTICE, prefix);
  } catch (error) {
    console.error('[Devices] Could not clear the notice:', error instanceof Error ? error.message : 'unknown');
  }
}

export const clearLinkedNotice = (ownerId: string, deviceId: string): Promise<void> => clear(ownerId, `linked:${deviceId}:`);
