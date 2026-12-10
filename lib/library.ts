import { has, type PermissionKey } from '@/lib/permissions';
import { ADMIN_KEY, EDITOR_KEY } from '@/lib/roles';

/**
 * The team Library of a Universe (rules; lib/library-service.ts keeps them). Agreed in discover-review-and-library-v1-1 §3c and
 * discover-review-agreed-v2-1 §6.
 *
 * A Library holds TEAM COPIES: a copy of one exact version of an artifact, owned by the Universe and credited to the person who
 * added it. Every member reads everything in it. It is its own set of tables, never an openScope of Artifact, so none of the
 * artifact gates (chat, link, Public, Discover) can ever open a team copy by accident.
 */

/** The shelf every Library has, and the name no collection may take. */
export const START_HERE_NAME = 'Start here';
export const SHELF_START = 'start_here';
export const SHELF_COLLECTION = 'collection';

export const MAX_SHELF_NAME_LENGTH = 60;
/** Most collections a Library keeps beside Start here, and most copies one shelf shows. */
export const MAX_SHELVES = 50;
export const MAX_SHELF_ITEMS = 200;
/** A page of the list. */
export const LIBRARY_PAGE_SIZE = 50;

/**
 * Who is in a Library, as the service reads it (libraryAccess): a member of the Universe, or its owner, and not banned from it.
 * `add` and `organize` are the two role bits of the agreement. They are NOT permission bits yet (adding them to
 * lib/permissions.ts would show them on the Roles & permissions page, a visible change that waits for the Library screens), so
 * they are mapped from the roles that exist: see mayOrganize.
 */
export interface LibraryAccess {
  universeId: string;
  userId: string;
  owner: boolean;
  /** Add a team copy of something they made, and update their own. Every member. */
  add: boolean;
  /** Shelves, withdraw and restore, delete. The owner, Admins and Editors. */
  organize: boolean;
}

/** What the game may show a person, for the buttons. The last four are separate permissions that are OFF at launch, for everyone. */
export interface LibraryRights {
  view: boolean;
  add: boolean;
  organize: boolean;
  copy: false;
  export: false;
  shareToAnotherTeam: false;
  brickTransfer: false;
}

export function rightsOf(access: LibraryAccess): LibraryRights {
  return { view: true, add: access.add, organize: access.organize, copy: false, export: false, shareToAnotherTeam: false, brickTransfer: false };
}

/**
 * Organize is for editors and admins: the owner, a member with the built-in Admin or Editor role (in any world: the Library is
 * the Universe's, not a world's), or one whose role is Administrator. A custom role gets it only by being Administrator, until
 * the bit exists. Every member may add.
 */
export function mayOrganize(owner: boolean, roles: readonly { key: string; permissions: bigint | number | string }[]): boolean {
  if (owner) return true;
  return roles.some((role) => role.key === ADMIN_KEY || role.key === EDITOR_KEY || has(BigInt(role.permissions), 'ADMINISTRATOR' as PermissionKey));
}
