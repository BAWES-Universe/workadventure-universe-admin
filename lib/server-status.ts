/** The rest of the Server page: whether the game, rooms and maps answer right now, and Orbit's own database size and version. */
import { prisma } from '@/lib/db';
import { version } from '@/package.json';
import type { ServerView, ServiceName, ServiceState } from '@/lib/server-types';

const WAIT = 4_000;

async function answers(base: string | undefined, path: string): Promise<ServiceState> {
  if (!base) return 'unchecked';
  try {
    const response = await fetch(`${base.replace(/\/$/, '')}${path}`, { cache: 'no-store', signal: AbortSignal.timeout(WAIT) });
    return response.ok ? 'answering' : 'down';
  } catch {
    return 'down';
  }
}

/** Game is the pages people open; Rooms is the game reporting that the servers behind the rooms reply; Maps is map storage. */
export async function workingNow(): Promise<ServerView['working']> {
  const checks: [ServiceName, string | undefined, string][] = [
    ['game', process.env.PLAY_URL, '/ping'],
    ['rooms', process.env.PLAY_URL, '/ping-backs'],
    ['maps', process.env.PUBLIC_MAP_STORAGE_URL, '/ping'],
  ];
  return Promise.all(checks.map(async ([service, base, path]) => ({ service, state: await answers(base, path) })));
}

export async function databaseBytes(): Promise<number | null> {
  try {
    const [row] = await prisma.$queryRaw<{ bytes: bigint }[]>`SELECT pg_database_size(current_database()) AS bytes`;
    return row ? Number(row.bytes) : null;
  } catch (error) {
    console.error('[Server] Could not read the database size:', error);
    return null;
  }
}

export const orbitVersion = (): string => version;
