/** The refusal of a new address for a place whose rooms have a map saved at the current one. */
export const ADDRESS_BUILT = 'ADDRESS_BUILT';

export type PlaceKind = 'room' | 'world' | 'universe';

const WHAT_WAS_OPENED: Record<PlaceKind, string> = {
  room: 'This room has already been opened',
  world: 'A room in this world has already been opened',
  universe: 'A room in this universe has already been opened',
};

export const addressKeptMessage = (kind: PlaceKind) =>
  `${WHAT_WAS_OPENED[kind]}, so its address can't change. You can still change its name.`;
