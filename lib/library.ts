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
  /** Placement only: shelves, their order, Start here, unshelve. The owner, Admins and Editors (held in every world), and Administrators. */
  organize: boolean;
  /** Withdraw access, restore it, delete for good. The owner and Administrators only: never edit, publish, export or change ownership. */
  manage: boolean;
}

/** What the game may show a person, for the buttons. The last four are separate permissions that are OFF at launch, for everyone. */
export interface LibraryRights {
  view: boolean;
  add: boolean;
  organize: boolean;
  manage: boolean;
  copy: false;
  export: false;
  shareToAnotherTeam: false;
  brickTransfer: false;
}

export function rightsOf(access: LibraryAccess): LibraryRights {
  return { view: true, add: access.add, organize: access.organize, manage: access.manage, copy: false, export: false, shareToAnotherTeam: false, brickTransfer: false };
}

/** A role as the access check reads it: its key and number, and the worlds it works in. */
export interface HeldRole {
  key: string;
  permissions: bigint | number | string;
  allWorlds: boolean;
}

const isAdministrator = (role: HeldRole) => has(BigInt(role.permissions), 'ADMINISTRATOR' as PermissionKey);

/**
 * Organize (placement only: shelves, order, Start here, unshelve; agreed V9) is for the owner, a built-in Admin or Editor, and
 * Administrator. A built-in role counts only when it is held in EVERY world: the Library is the Universe's, so an Editor of one
 * world is an Editor of that world only. Administrator is always held in every world. A custom role gets it only by being
 * Administrator, until the bit exists.
 */
export function mayOrganize(owner: boolean, roles: readonly HeldRole[]): boolean {
  if (owner) return true;
  return roles.some((role) => isAdministrator(role) || (role.allWorlds && (role.key === ADMIN_KEY || role.key === EDITOR_KEY)));
}

/** Withdraw, restore and delete for good: the owner and Administrator only. Organizing never reaches them. */
export function mayManage(owner: boolean, roles: readonly HeldRole[]): boolean {
  return owner || roles.some(isAdministrator);
}
