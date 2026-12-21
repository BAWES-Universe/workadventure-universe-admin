import { checkWamExistsDirect, getWamPath, getWamUrl, safeWamExists, validWamSegment } from './map-storage';

// Preserve the old file key, never its origin. Only take the stored host segment when
// the rest of the path belongs to this room. A visitor's choice of link cannot change it.
export function roomWamAddresses(
  storage: string, primary: string, universe: string, world: string, room: string, stored?: string | null
) {
  const domains = new Set<string>();
  if (stored) {
    try {
      const [domain, u, w, r, file] = new URL(stored).pathname.split('/').slice(-5).map(decodeURIComponent);
      if (domain && validWamSegment(domain) && u === universe && w === world && r === room && file === 'map.wam') {
        domains.add(domain);
      }
    } catch {
      // Legacy rows can contain a relative or otherwise obsolete link.
    }
  }
  domains.add(primary);
  if (process.env.DEFAULT_DOMAIN) domains.add(process.env.DEFAULT_DOMAIN);
  return [...domains].map(domain => ({
    path: getWamPath(domain, universe, world, room),
    url: getWamUrl(domain, universe, world, room, storage),
  }));
}

export async function findRoomWam(storage: string, token: string, addresses: ReturnType<typeof roomWamAddresses>) {
  for (const address of addresses) {
    // An alternate is considered only after the preceding address returned a direct 404.
    if (await safeWamExists(storage, address.path, token)) return address;
  }
}

// A deleted room can leave its editor file behind. Do not bind a new room to that file.
export async function roomAddressConflict(universe: string, world: string, room: string) {
  if (![universe, world, room].every(validWamSegment)) return { status: 400, error: 'Invalid room address.' };
  const { PUBLIC_MAP_STORAGE_URL: storage, MAP_STORAGE_API_TOKEN: token, PLAY_URL: play } = process.env;
  if (!storage || !token || !play) return;
  try {
    for (const { path } of roomWamAddresses(storage, new URL(play).hostname, universe, world, room)) {
      if (await checkWamExistsDirect(storage, path, token)) {
        return { status: 409, error: 'This address already has a saved map. Choose another room address.' };
      }
    }
  } catch (error) {
    console.warn('Could not check the new room address:', error);
    return { status: 503, error: 'Could not check this room address. Please try again.' };
  }
}
