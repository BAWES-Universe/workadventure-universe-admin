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
  const body = `${name} is linked. If that wasn’t you, disconnect it now.`;
  try {
    await addNotice({ userId: ownerId, kind: DEVICE_NOTICE, dedupeKey: `linked:${deviceId}:${linkNumber}`, title: 'A device was linked', body, badge: null, href: devicePath(deviceId) });
  } catch (error) {
    console.error('[Devices] Could not write the notice:', error instanceof Error ? error.message : 'unknown');
  }
  // No `url`: the game's service worker only opens the game's own addresses, so a tap just opens Universe
  await sendPush(ownerId, 'directMessages', { title: 'A device was linked', body, tag: `brick-device:${deviceId}` });
}

export async function clearLinkedNotice(ownerId: string, deviceId: string): Promise<void> {
  try {
    await clearNotices(ownerId, DEVICE_NOTICE, `linked:${deviceId}:`);
  } catch (error) {
    console.error('[Devices] Could not clear the notice:', error instanceof Error ? error.message : 'unknown');
  }
}
