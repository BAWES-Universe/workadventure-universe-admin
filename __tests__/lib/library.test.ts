import { START_HERE_NAME, mayManage, mayOrganize, rightsOf, type LibraryAccess } from '@/lib/library';
import { libraryAddSchema, libraryListSchema, libraryShelfOrderSchema } from '@/lib/library-http';
import { libraryFileKey } from '@/lib/library-service';
import { ADMIN_POSITION, BUILT_IN_ROLES } from '@/lib/roles';
import { flag } from '@/lib/permissions';

describe('the team Library rules', () => {
  const access = (extra: Partial<LibraryAccess> = {}): LibraryAccess => ({ universeId: 'u', userId: 'p', owner: false, add: true, organize: false, manage: false, ...extra });

  const held = (key: string, permissions: bigint | number | string = 0, allWorlds = true) => ({ key, permissions, allWorlds });

  test('Organize is for the owner, an Admin or Editor held in every world, and Administrator; a Member, a custom role or a one-world Editor has Add only', () => {
    expect(mayOrganize(true, [])).toBe(true);
    expect(mayOrganize(false, [])).toBe(false);
    expect(mayOrganize(false, [held('admin', flag('MANAGE_WORLDS'))])).toBe(true);
    expect(mayOrganize(false, [held('editor', flag('EDIT_MAPS'))])).toBe(true);
    expect(mayOrganize(false, [held('editor', flag('MANAGE_ROOMS'), false)])).toBe(false);
    expect(mayOrganize(false, [held('admin', flag('MANAGE_WORLDS'), false)])).toBe(false);
    expect(mayOrganize(false, [held('moderators', flag('ADMINISTRATOR'))])).toBe(true);
    expect(mayOrganize(false, [held('moderators', BigInt(flag('MANAGE_ROOMS')))])).toBe(false);
    expect(mayOrganize(false, [held('moderators'), held('helpers', flag('MANAGE_WORLDS'))])).toBe(false);
    // An Editor of one world and an Editor of the rest are two rows; each is read by itself
    expect(mayOrganize(false, [held('editor', 0, false), held('editor', flag('EDIT_MAPS'), true)])).toBe(true);
  });

  test('an Editor or Admin whose owner took every Places permission away no longer organizes', () => {
    expect(mayOrganize(false, [held('editor', 0)])).toBe(false);
    expect(mayOrganize(false, [held('admin', 0)])).toBe(false);
    expect(mayOrganize(false, [held('editor', flag('MANAGE_ROOMS'))])).toBe(true);
    // Only the Places bits count: another permission does not stand in for them
    expect(mayOrganize(false, [held('editor', flag('MANAGE_BOTS'))])).toBe(false);
  });

  test('Manage (withdraw, restore, delete) is for the owner and Administrators only, never for organizers', () => {
    expect(mayManage(true, [])).toBe(true);
    expect(mayManage(false, [held('moderators', flag('ADMINISTRATOR'))])).toBe(true);
    expect(mayManage(false, [held('admin', flag('MANAGE_WORLDS')), held('editor', flag('EDIT_MAPS'))])).toBe(false);
    expect(mayManage(false, [])).toBe(false);
  });

  test('the roles that exist are the ones the mapping names', () => {
    expect(BUILT_IN_ROLES.map((role) => role.key)).toEqual(expect.arrayContaining(['admin', 'editor', 'member']));
    expect(ADMIN_POSITION).toBeGreaterThan(0);
  });

  test('copy, export, sharing to another team and Brick transfer are off for everyone, the owner too', () => {
    for (const who of [access(), access({ organize: true }), access({ owner: true, organize: true, manage: true })]) {
      expect(rightsOf(who)).toMatchObject({ view: true, copy: false, export: false, shareToAnotherTeam: false, brickTransfer: false });
    }
    expect(rightsOf(access({ organize: true }))).toMatchObject({ add: true, organize: true, manage: false });
    expect(rightsOf(access())).toMatchObject({ add: true, organize: false, manage: false });
    expect(rightsOf(access({ organize: true, manage: true }))).toMatchObject({ organize: true, manage: true });
  });

  test('a team copy’s files live under the Library’s own folder, never an artifact’s, and the keys are not guessable', () => {
    const first = libraryFileKey('uni', 'item', 1, 'page');
    const again = libraryFileKey('uni', 'item', 1, 'page');
    expect(first).toMatch(/^library\/uni\/item\/v1-[0-9a-f]{24}\/index\.html$/);
    expect(first).not.toBe(again);
    expect(libraryFileKey('uni', 'item', 3, 'svg')).toMatch(/\/v3-[0-9a-f]{24}\/index\.svg$/);
    expect(libraryFileKey('uni', 'item', 2, 'markdown')).toMatch(/\/index\.md$/);
    expect(first.startsWith('artifacts/')).toBe(false);
  });

  test('Start here is the name no collection may take', () => {
    expect(START_HERE_NAME).toBe('Start here');
  });

  test('the routes take only what they name', () => {
    const person = { signedIn: true, identifier: 'a@example.test' };
    expect(libraryAddSchema.safeParse({ universeId: 'u', person, artifactId: 'a', version: 2 }).success).toBe(true);
    expect(libraryAddSchema.safeParse({ universeId: 'u', person, artifactId: 'a', follow: true }).success).toBe(true);
    expect(libraryAddSchema.safeParse({ universeId: 'u', person, artifactId: 'a', version: 0 }).success).toBe(false);
    expect(libraryAddSchema.safeParse({ universeId: 'u', person, artifactId: 'a', openScope: 'public' }).success).toBe(false);
    expect(libraryListSchema.safeParse({ universeId: 'u', person, query: 'x', offset: 50 }).success).toBe(true);
    expect(libraryListSchema.safeParse({ universeId: 'u', person: { signedIn: true } }).success).toBe(false);
    expect(libraryShelfOrderSchema.safeParse({ person, itemIds: new Array(201).fill('i') }).success).toBe(false);
  });
});
