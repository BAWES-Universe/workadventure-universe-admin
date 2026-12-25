/** The refusal of a new address for a place whose rooms have something built at the current one. */
export const ADDRESS_BUILT = 'ADDRESS_BUILT';

export type PlaceKind = 'room' | 'world' | 'universe';

/** Areas or objects placed in the map, or else only something set for it: a megaphone that is on, or map details. */
export type Built = 'content' | 'settings';

const WHAT_HAS: Record<Built, Record<PlaceKind, string>> = {
  content: {
    room: 'This room already has areas or objects',
    world: 'Rooms in this world already have areas or objects',
    universe: 'Rooms in this universe already have areas or objects',
  },
  settings: {
    room: 'This room has its megaphone on or its own map details',
    world: 'A room in this world has its megaphone on or its own map details',
    universe: 'A room in this universe has its megaphone on or its own map details',
  },
};

export const addressBuiltMessage = (kind: PlaceKind, built: Built) =>
  `${WHAT_HAS[built][kind]}, so its address can't change. You can still change its name.`;
