import { START_HERE_NAME, mayOrganize, rightsOf, type LibraryAccess } from '@/lib/library';
import { libraryAddSchema, libraryListSchema, libraryShelfOrderSchema } from '@/lib/library-http';
import { libraryFileKey } from '@/lib/library-service';
import { ADMIN_POSITION, BUILT_IN_ROLES } from '@/lib/roles';
import { flag } from '@/lib/permissions';

describe('the team Library rules', () => {
  const access = (extra: Partial<LibraryAccess> = {}): LibraryAccess => ({ universeId: 'u', userId: 'p', owner: false, add: true, organize: false, ...extra });

  test('Organize is for the owner, the built-in Admin and Editor roles, and Administrator; a Member or a custom role has Add only', () => {
    expect(mayOrganize(true, [])).toBe(true);
    expect(mayOrganize(false, [])).toBe(false);
    expect(mayOrganize(false, [{ key: 'admin', permissions: 0 }])).toBe(true);
    expect(mayOrganize(false, [{ key: 'editor', permissions: '0' }])).toBe(true);
    expect(mayOrganize(false, [{ key: 'moderators', permissions: flag('ADMINISTRATOR') }])).toBe(true);
    expect(mayOrganize(false, [{ key: 'moderators', permissions: BigInt(flag('MANAGE_ROOMS')) }])).toBe(false);
    expect(mayOrganize(false, [{ key: 'moderators', permissions: 0 }, { key: 'helpers', permissions: flag('MANAGE_WORLDS') }])).toBe(false);
  });

  test('the roles that exist are the ones the mapping names', () => {
    expect(BUILT_IN_ROLES.map((role) => role.key)).toEqual(expect.arrayContaining(['admin', 'editor', 'member']));
    expect(ADMIN_POSITION).toBeGreaterThan(0);
  });

  test('copy, export, sharing to another team and Brick transfer are off for everyone, the owner too', () => {
    for (const who of [access(), access({ organize: true }), access({ owner: true, organize: true })]) {
      expect(rightsOf(who)).toMatchObject({ view: true, copy: false, export: false, shareToAnotherTeam: false, brickTransfer: false });
    }
    expect(rightsOf(access({ organize: true }))).toMatchObject({ add: true, organize: true });
    expect(rightsOf(access())).toMatchObject({ add: true, organize: false });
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
    expect(libraryAddSchema.safeParse({ universeId: 'u', person, artifactId: 'a', version: 0 }).success).toBe(false);
    expect(libraryAddSchema.safeParse({ universeId: 'u', person, artifactId: 'a', openScope: 'public' }).success).toBe(false);
    expect(libraryListSchema.safeParse({ universeId: 'u', person, query: 'x', offset: 50 }).success).toBe(true);
    expect(libraryListSchema.safeParse({ universeId: 'u', person: { signedIn: true } }).success).toBe(false);
    expect(libraryShelfOrderSchema.safeParse({ person, itemIds: new Array(201).fill('i') }).success).toBe(false);
  });
});
