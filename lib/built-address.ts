/** The refusal of a new address for a place whose rooms have something built at the current one. */
export const ADDRESS_BUILT = 'ADDRESS_BUILT';

export type PlaceKind = 'room' | 'world' | 'universe';

const WHAT_HAS: Record<PlaceKind, string> = {
  room: 'This room already has areas or objects',
  world: 'Rooms in this world already have areas or objects',
  universe: 'Rooms in this universe already have areas or objects',
};

export const addressBuiltMessage = (kind: PlaceKind) =>
  `${WHAT_HAS[kind]}, so its address can't change. You can still change its name.`;
