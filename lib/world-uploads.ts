// A world's uploads, seen from Orbit. Map storage holds them and decides what each person may see and change, by the
// map editor's own rules; Orbit says who is asking, with what the game would be told about them on entering.
import { prisma } from '@/lib/db';
import type { SessionUser } from '@/lib/auth-session';
import { has } from '@/lib/permissions';
import { permissionsForWorld } from '@/lib/roles';
import { bansCoveringWorld } from '@/lib/moderation';
import { memberWorldIdsOf } from '@/lib/access-scope';
import { canSeeWorld } from '@/lib/room-visibility';
import { configuredPlayUrl, findRoomWam, roomWamAddresses } from '@/lib/room-wam';

export class UploadsError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

interface StoredUpload {
  id: string;
  name: string;
  tags: string[];
  depthOffset: number;
  collisionGrid?: number[][];
  ownerId?: string;
  ownerName?: string;
  pictures: { id: string; imagePath: string; direction: string; color: string }[];
  places: { pathInWorld: string; count: number }[] | null;
}

export interface WorldUploadRow {
  id: string;
  name: string;
  tags: string[];
  depthOffset: number;
  collisionGrid?: number[][];
  mine: boolean;
  ownerName: string | null;
  pictures: { id: string; url: string }[];
  /** Null when some copy is somewhere this person can't edit: only a map editor may replace or delete it. */
  places: { room: string; count: number }[] | null;
}

function storageConfig() {
  const { PUBLIC_MAP_STORAGE_URL: storage, MAP_STORAGE_API_TOKEN: token } = process.env;
  const play = configuredPlayUrl();
  if (!storage || !token || !play) throw new UploadsError(503, 'Map storage is not set up.');
  return { storage: storage.replace(/\/$/, ''), token, host: new URL(play).hostname };
}

/** Who is asking and which map of the world speaks for it. Null map: the world has no saved map, so no uploads. */
async function uploadsContext(sessionUser: SessionUser, worldId: string) {
  const world = await prisma.world.findUnique({
    where: { id: worldId },
    include: {
      universe: { select: { id: true, slug: true, ownerId: true, isPublic: true } },
      rooms: { select: { slug: true, name: true, wamUrl: true }, orderBy: { createdAt: 'asc' } },
    },
  });
  const memberWorldIds = world ? await memberWorldIdsOf(sessionUser.id, [world.id]) : new Set<string>();
  if (!world || !canSeeWorld(world, sessionUser, memberWorldIds)) throw new UploadsError(404, 'World not found');
  const ban = await prisma.ban.findFirst({
    where: {
      AND: [
        bansCoveringWorld({ id: world.id, universeId: world.universeId }),
        { userId: sessionUser.id },
        { isActive: true, OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] },
      ],
    },
    select: { id: true },
  });
  if (ban) throw new UploadsError(403, 'You can’t change anything in this world.');

  // The same tags and permission the game is given when this person walks in (app/api/room/access)
  const membership = await prisma.worldMember.findUnique({
    where: { userId_worldId: { userId: sessionUser.id, worldId: world.id } },
    select: { tags: true },
  });
  const tags = membership?.tags ?? [];
  const permissions = await permissionsForWorld({
    userId: sessionUser.id,
    worldId: world.id,
    universeId: world.universeId,
    worldTags: tags,
  });

  const { storage, token, host } = storageConfig();
  let mapUrl: string | null = null;
  for (const room of world.rooms) {
    const found = await findRoomWam(
      storage,
      token,
      roomWamAddresses(storage, host, world.universe.slug, world.slug, room.slug, room.wamUrl),
    );
    if (found) {
      mapUrl = found.url;
      break;
    }
  }

  return {
    world,
    storage,
    token,
    mapUrl,
    user: {
      uuid: sessionUser.uuid,
      name: sessionUser.name ?? '',
      tags,
      canEdit: has(permissions, 'EDIT_MAPS'),
    },
  };
}

async function askStorage(url: string, token: string, body: BodyInit, headers: Record<string, string> = {}) {
  // A change can touch every map of the world, so it gets longer than a read of one file
  return fetch(url, {
    method: 'POST',
    body,
    headers: { Authorization: `Bearer ${token}`, ...headers },
    cache: 'no-store',
    redirect: 'error',
    signal: AbortSignal.timeout(60_000),
  });
}

export async function listWorldUploads(sessionUser: SessionUser, worldId: string) {
  const { world, storage, token, mapUrl, user } = await uploadsContext(sessionUser, worldId);
  if (!mapUrl) return { canEdit: user.canEdit, uploads: [] as WorldUploadRow[] };

  const response = await askStorage(`${storage}/uploads/list`, token, JSON.stringify({ mapUrl, user }), {
    'Content-Type': 'application/json',
  });
  if (!response.ok) throw new UploadsError(502, 'Map storage could not list the uploads.');
  const { uploads } = (await response.json()) as { uploads: StoredUpload[] };

  const pictures = `${storage}/${encodeURIComponent(world.universe.slug)}/${encodeURIComponent(world.slug)}/assets/entities/`;
  const roomNames = new Map(world.rooms.map((room) => [room.slug, room.name]));
  const rows = uploads.map((upload): WorldUploadRow => ({
    id: upload.id,
    name: upload.name,
    tags: upload.tags,
    depthOffset: upload.depthOffset,
    collisionGrid: upload.collisionGrid,
    mine: upload.ownerId === user.uuid,
    ownerName: upload.ownerName ?? null,
    pictures: upload.pictures.map((picture) => ({
      id: picture.id,
      url: `${pictures}${encodeURIComponent(picture.imagePath)}`,
    })),
    places:
      upload.places?.map(({ pathInWorld, count }) => {
        const slug = pathInWorld.split('/')[0];
        return { room: roomNames.get(slug) ?? slug, count };
      }) ?? null,
  }));
  return { canEdit: user.canEdit, uploads: rows };
}

export type UploadChange =
  | { type: 'delete'; id: string }
  | { type: 'modify'; id: string; name: string; tags: string[]; depthOffset: number; collisionGrid?: number[][] }
  | { type: 'replace'; id: string; fileName: string };

export async function changeWorldUpload(sessionUser: SessionUser, worldId: string, change: UploadChange, file?: Blob) {
  const { storage, token, mapUrl, user } = await uploadsContext(sessionUser, worldId);
  if (!mapUrl) throw new UploadsError(404, 'There is no such upload.');

  const form = new FormData();
  form.set('request', JSON.stringify({ mapUrl, user, change }));
  if (file) form.set('file', file, change.type === 'replace' ? change.fileName : 'picture');
  const response = await askStorage(`${storage}/uploads/change`, token, form);
  if (response.ok) return;
  if (response.status === 403) {
    throw new UploadsError(403, 'Only a map editor can change this one: a copy is where you can’t edit.');
  }
  const { error } = (await response.json().catch(() => ({}))) as { error?: string };
  if (error?.includes('same size')) throw new UploadsError(409, 'The new picture has to be the same size.');
  throw new UploadsError(502, 'That didn’t work. Nothing may have changed: reload and try again.');
}
