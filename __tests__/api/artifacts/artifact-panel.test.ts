/**
 * @jest-environment node
 */
import { NextRequest } from 'next/server';
import { POST as panel } from '@/app/api/artifacts/[id]/panel/route';
import { readArtifactDiscover, readOwnArtifact } from '@/lib/artifact-service';
import { listLibraryTeams } from '@/lib/library-game';

jest.mock('@/lib/artifact-service', () => ({ readOwnArtifact: jest.fn(), readArtifactDiscover: jest.fn() }));
jest.mock('@/lib/library-game', () => ({ listLibraryTeams: jest.fn() }));

const ADMIN_TOKEN = 'test-admin-token';
const viewer = { person: { signedIn: true, identifier: 'uuid-owner', name: 'owner' }, inChat: true, chat: { kind: 'nearby', ref: 'bubble-1' } };

async function call() {
  const request = new NextRequest('http://localhost:3333/api/artifacts/a1/panel', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ADMIN_TOKEN}` },
    body: JSON.stringify({ viewer }),
  });
  const response = await panel(request, { params: Promise.resolve({ id: 'a1' }) });
  return { status: response.status, body: await response.json() };
}

beforeEach(() => {
  process.env.ADMIN_API_TOKEN = ADMIN_TOKEN;
  jest.mocked(readOwnArtifact).mockResolvedValue({ artifact: { id: 'a1' }, latestVersion: 2 } as never);
  jest.mocked(listLibraryTeams).mockResolvedValue({ teams: [] } as never);
});

it('answers Discover with the rest', async () => {
  jest.mocked(readArtifactDiscover).mockResolvedValue({ discover: { state: 'off' } } as never);
  expect(await call()).toEqual({ status: 200, body: { artifact: { id: 'a1' }, latestVersion: 2, discover: { state: 'off' }, teams: [] } });
});

it('says Discover is not known when it cannot be read, and still answers the rest', async () => {
  jest.mocked(readArtifactDiscover).mockRejectedValue(new Error('the database is down'));
  expect(await call()).toEqual({ status: 200, body: { artifact: { id: 'a1' }, latestVersion: 2, discover: null, teams: [] } });
});
