/** A refusal of a new address. The settings page shows it under the address field. */
export const ADDRESS_BUILT = 'ADDRESS_BUILT';

export type PlaceKind = 'room' | 'world' | 'universe';

/** Areas or objects placed in the map, or else only something set for it: a megaphone that is on, or map details. */
export type Built = 'content' | 'settings';
