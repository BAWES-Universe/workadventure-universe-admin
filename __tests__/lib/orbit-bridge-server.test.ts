jest.mock('@/lib/access-scope', () => ({
  canManageWorldMembers: jest.fn(),
  isPrivileged: (viewer: { kind: string; user?: { isSuperAdmin?: boolean } }) =>
    viewer.kind === 'admin-token' || viewer.user?.isSuperAdmin === true,
  viewerUserId: (viewer: { kind: string; user?: { id: string } }) => (viewer.kind === 'user' ? viewer.user!.id : null),
}));

jest.mock('@/lib/db', () => ({
  prisma: { user: { findUnique: jest.fn(), findFirst: jest.fn() }, world: { findFirst: jest.fn() } },
}));

import { canManageWorldMembers, type Viewer } from '@/lib/access-scope';
import { prisma } from '@/lib/db';
import { resolveNavigateIntent } from '@/lib/orbit-bridge-server';

const member = { kind: 'user', user: { id: 'user-1', isSuperAdmin: false } } as unknown as Viewer;
const worldId = '0f6b8d4e-2a1c-4d3b-9e8f-7a6b5c4d3e2f';
const canManage = canManageWorldMembers as jest.MockedFunction<typeof canManageWorldMembers>;
const findUser = prisma.user.findUnique as unknown as jest.Mock;
const findByChatId = prisma.user.findFirst as unknown as jest.Mock;

describe('resolveNavigateIntent', () => {
  beforeEach(() => {
    canManage.mockReset();
    findUser.mockReset();
    findByChatId.mockReset();
  });

  it('lands on New universe', async () => {
    await expect(resolveNavigateIntent(member, 'new-universe', undefined)).resolves.toBe('/admin/universes/new');
  });

  it('opens your profile, ready to edit', async () => {
    await expect(resolveNavigateIntent(member, 'visit-card', undefined)).resolves.toBe('/admin/you?edit=profile');
  });

  it('falls back to home for an unknown intent, with no error', async () => {
    await expect(resolveNavigateIntent(member, 'delete-everything', undefined)).resolves.toBe('/admin');
  });

  it("opens a world's members for someone who manages them", async () => {
    canManage.mockResolvedValue(true);
    await expect(resolveNavigateIntent(member, 'world-members', { worldId })).resolves.toBe(`/admin/worlds/${worldId}?tab=members`);
    expect(canManage).toHaveBeenCalledWith('user-1', worldId);
  });

  it("sends someone who may not manage a world's members home", async () => {
    canManage.mockResolvedValue(false);
    await expect(resolveNavigateIntent(member, 'world-members', { worldId })).resolves.toBe('/admin');
  });

  it('opens the members of the world a room is in, for someone who manages them', async () => {
    const findWorld = prisma.world.findFirst as unknown as jest.Mock;
    findWorld.mockResolvedValue({ id: worldId });
    canManage.mockResolvedValue(true);
    await expect(resolveNavigateIntent(member, 'room-members', { roomPath: '/@/sara/main/my-place' }))
      .resolves.toBe(`/admin/worlds/${worldId}?tab=members`);
    expect(findWorld).toHaveBeenCalledWith({ where: { slug: 'main', universe: { slug: 'sara' } }, select: { id: true } });
    canManage.mockResolvedValue(false);
    await expect(resolveNavigateIntent(member, 'room-members', { roomPath: '/@/sara/main/my-place' })).resolves.toBe('/admin');
    await expect(resolveNavigateIntent(member, 'room-members', { roomPath: '/~/map.wam' })).resolves.toBe('/admin');
  });

  it('finds a world whose names the address has percent-encoded, however long', async () => {
    const findWorld = prisma.world.findFirst as unknown as jest.Mock;
    findWorld.mockResolvedValue({ id: worldId });
    canManage.mockResolvedValue(true);
    const long = 'é'.repeat(100);
    const roomPath = `/@/caf%C3%A9/${encodeURIComponent(long)}/my-place`;
    await expect(resolveNavigateIntent(member, 'room-members', { roomPath })).resolves.toBe(`/admin/worlds/${worldId}?tab=members`);
    expect(findWorld).toHaveBeenLastCalledWith({ where: { slug: long, universe: { slug: 'café' } }, select: { id: true } });
    await expect(resolveNavigateIntent(member, 'room-members', { roomPath: '/@/%E0%A4%A/main/x' })).resolves.toBe('/admin');
  });

  it('sends bad parameters home without asking the database', async () => {
    await expect(resolveNavigateIntent(member, 'world-members', { worldId: '../users' })).resolves.toBe('/admin');
    await expect(resolveNavigateIntent(member, 'world-members', undefined)).resolves.toBe('/admin');
    expect(canManage).not.toHaveBeenCalled();
  });

  it('opens their profile with the membership sheet when the card asked for it, and only for someone else', async () => {
    findUser.mockResolvedValue({ id: 'user-2', isGuest: false });
    await expect(resolveNavigateIntent(member, 'user-profile', { userUuid: 'ada@example.com', sheet: 'membership' })).resolves.toBe('/admin/users/user-2?sheet=membership');
    // Your own card is You, and any other sheet name is ignored
    findUser.mockResolvedValue({ id: 'user-1', isGuest: false });
    await expect(resolveNavigateIntent(member, 'user-profile', { userUuid: 'me@example.com', sheet: 'membership' })).resolves.toBe('/admin/you');
    findUser.mockResolvedValue({ id: 'user-2', isGuest: false });
    await expect(resolveNavigateIntent(member, 'user-profile', { userUuid: 'ada@example.com', sheet: 'anything' })).resolves.toBe('/admin');
  });

  it('sends a guest asked for with the membership sheet home', async () => {
    findUser.mockResolvedValue({ id: 'guest-1', isGuest: true });
    await expect(resolveNavigateIntent(member, 'user-profile', { userUuid: 'g', sheet: 'membership' })).resolves.toBe('/admin');
  });

  it("opens someone's profile page from their game id", async () => {
    findUser.mockResolvedValue({ id: 'user-2', isGuest: false });
    await expect(resolveNavigateIntent(member, 'user-profile', { userUuid: 'ada@example.com' })).resolves.toBe('/admin/users/user-2');
    expect(findUser).toHaveBeenCalledWith({ where: { uuid: 'ada@example.com' }, select: { id: true, isGuest: true } });
  });

  it("opens someone's profile page from their Matrix id, whether or not they are online", async () => {
    findByChatId.mockResolvedValue({ id: 'user-2', isGuest: false });
    await expect(resolveNavigateIntent(member, 'user-profile', { chatId: '@ada:chat.example.com' })).resolves.toBe(
      '/admin/users/user-2',
    );
    expect(findByChatId).toHaveBeenCalledWith({ where: { matrixChatId: '@ada:chat.example.com' }, select: { id: true, isGuest: true } });
    expect(findUser).not.toHaveBeenCalled();
  });

  it('opens You when the Matrix id is your own', async () => {
    findByChatId.mockResolvedValue({ id: 'user-1', isGuest: false });
    await expect(resolveNavigateIntent(member, 'user-profile', { chatId: '@me:chat.example.com' })).resolves.toBe('/admin/you');
  });

  it('sends a Matrix id nobody has stored, a guest, or a malformed one home', async () => {
    findByChatId.mockResolvedValue(null);
    await expect(resolveNavigateIntent(member, 'user-profile', { chatId: '@nobody:chat.example.com' })).resolves.toBe('/admin');
    findByChatId.mockResolvedValue({ id: 'user-3', isGuest: true });
    await expect(resolveNavigateIntent(member, 'user-profile', { chatId: '@guest:chat.example.com' })).resolves.toBe('/admin');
    findByChatId.mockReset();
    await expect(resolveNavigateIntent(member, 'user-profile', { chatId: 'not-a-matrix-id' })).resolves.toBe('/admin');
    await expect(resolveNavigateIntent(member, 'user-profile', { chatId: '@a b:chat' })).resolves.toBe('/admin');
    expect(findByChatId).not.toHaveBeenCalled();
  });

  it('opens You for your own profile', async () => {
    findUser.mockResolvedValue({ id: 'user-1', isGuest: false });
    await expect(resolveNavigateIntent(member, 'user-profile', { userUuid: 'me' })).resolves.toBe('/admin/you');
  });

  it('sends guests, unknown players and bad parameters home', async () => {
    findUser.mockResolvedValue({ id: 'user-3', isGuest: true });
    await expect(resolveNavigateIntent(member, 'user-profile', { userUuid: 'guest' })).resolves.toBe('/admin');
    findUser.mockResolvedValue(null);
    await expect(resolveNavigateIntent(member, 'user-profile', { userUuid: 'nobody' })).resolves.toBe('/admin');
    findUser.mockReset();
    await expect(resolveNavigateIntent(member, 'user-profile', undefined)).resolves.toBe('/admin');
    await expect(resolveNavigateIntent(member, 'user-profile', { userUuid: '' })).resolves.toBe('/admin');
    expect(findUser).not.toHaveBeenCalled();
  });
});
