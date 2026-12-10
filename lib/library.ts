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
/** The longest search the list accepts (lib/library-http.ts asks for the same). */
export const MAX_QUERY_LENGTH = 200;
/**
 * Most items one Library keeps (withdrawn ones count: they are still stored). Google's own published limit for one shared drive,
 * the closest thing to a team Library there is: "a maximum of 500,000 items, including files, folders, shortcuts, and items in
 * trash" (https://support.google.com/a/users/answer/7338880). How many bytes a team may store, and whether that follows a plan, is
 * not decided here: that is a limit with money in it and waits for the owner.
 */
export const MAX_LIBRARY_ITEMS = 500_000;
/** Open addresses kept for one person and one item: opening again past this ends the oldest, so a retry loop cannot pile them up. */
export const MAX_OPEN_PASSES = 10;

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

/** What Admin and Editor are for: the Places permissions. A role the owner stripped of all of them no longer organizes anything. */
const PLACES: readonly PermissionKey[] = ['MANAGE_WORLDS', 'MANAGE_ROOMS', 'EDIT_MAPS'];

const stillPlaces = (role: HeldRole) => PLACES.some((key) => has(BigInt(role.permissions), key));

/**
 * Organize (placement only: shelves, order, Start here, unshelve; agreed V9) is for the owner, a built-in Admin or Editor, and
 * Administrator. A built-in role counts only when it is held in EVERY world (the Library is the Universe's, so an Editor of one
 * world is an Editor of that world only) and only while it still carries a Places permission (an owner who took them all away
 * took this away too). Administrator is always held in every world. A custom role gets it only by being Administrator, until
 * the bit exists.
 */
export function mayOrganize(owner: boolean, roles: readonly HeldRole[]): boolean {
  if (owner) return true;
  return roles.some((role) => isAdministrator(role) || (role.allWorlds && (role.key === ADMIN_KEY || role.key === EDITOR_KEY) && stillPlaces(role)));
}

/** Withdraw, restore and delete for good: the owner and Administrator only. Organizing never reaches them. */
export function mayManage(owner: boolean, roles: readonly HeldRole[]): boolean {
  return owner || roles.some(isAdministrator);
}
