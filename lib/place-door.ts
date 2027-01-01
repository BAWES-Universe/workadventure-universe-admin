/** The door to Headquarters in somebody's place. Loaded only when such a room gets its first map file. */
import { startRoomPath } from './system-user';

// The spot on the Quiet Observatory the door stands on: open floor beside where people arrive, not in their way.
const PLACE_MAP_FOLDER = '/research-observatory/';
const DOOR_AT = { x: 917, y: 672, width: 55, height: 32 };

/** What a place's first map file starts with: the door to Headquarters, where the map is still the one it fits. */
export function placeAreas(mapUrl: string): unknown[] {
  const headquarters = startRoomPath();
  if (!headquarters || !mapUrl.includes(PLACE_MAP_FOLDER)) return [];
  // A full start address is opened as written, the way the root redirect opens it: it may be on another host.
  const configured = (process.env.START_ROOM_URL ?? '').trim();
  const exit = /^https?:\/\//i.test(configured) ? configured : `/${headquarters}`;
  return [
    {
      id: crypto.randomUUID(),
      name: 'Door to Headquarters',
      ...DOOR_AT,
      visible: true,
      properties: [
        {
          id: crypto.randomUUID(),
          type: 'exit',
          url: exit,
          areaName: '',
          door: { style: 'butterfly', size: 's', label: 'Headquarters' },
        },
      ],
    },
  ];
}
