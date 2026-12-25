/**
 * "Maps people can pick": one line per map a person could be offered. A map taken off the list can have been listed
 * under several names (rows that all open the same file); those show once.
 */

export interface MapRow {
  id: string;
  name: string;
  tagline?: string | null;
  description: string | null;
  mapUrl: string;
  previewImageUrl: string | null;
  isActive: boolean;
  createdAt: string;
  template: { id: string; name: string; category: { name: string } };
  _count: { rooms: number };
  rooms?: { id: string; name: string; world: { name: string; universe: { name: string } } }[];
}

export interface ListedMap {
  key: string;
  shown: boolean;
  name: string;
  description: string | null;
  mapUrl: string;
  previewImageUrl: string | null;
  category: string;
  rooms: NonNullable<MapRow['rooms']>;
  roomCount: number;
  isNew: boolean;
  /** The rows to switch off to hide it, and the one to switch on to show it. */
  hide: string[];
  show: string;
}

const NEW_FOR = 14 * 24 * 60 * 60 * 1000;

export function listMaps(rows: MapRow[], now = Date.now()): ListedMap[] {
  const groups: MapRow[][] = [];
  const hidden = new Map<string, MapRow[]>();
  const shownUrls = new Map<string, MapRow[]>();
  for (const row of rows.filter((row) => row.isActive)) {
    const group = [row];
    groups.push(group);
    if (!shownUrls.has(row.mapUrl)) shownUrls.set(row.mapUrl, group);
  }
  for (const row of rows.filter((row) => !row.isActive)) {
    // A retired entry of a map that is still offered belongs to that line, so its rooms are counted there.
    const group = shownUrls.get(row.mapUrl) ?? hidden.get(row.mapUrl);
    if (group) group.push(row);
    else {
      hidden.set(row.mapUrl, [row]);
      groups.push(hidden.get(row.mapUrl) as MapRow[]);
    }
  }
  // What is off the list comes first: it is what someone came to check.
  groups.sort((a, b) => Number(a[0].isActive) - Number(b[0].isActive));
  return groups.map((group) => {
    const [first] = group;
    const shown = first.isActive;
    return {
      key: first.id,
      shown,
      name: first.name,
      description: first.description,
      mapUrl: first.mapUrl,
      previewImageUrl: first.previewImageUrl,
      category: first.template.category.name,
      rooms: group.flatMap((row) => row.rooms ?? []),
      roomCount: group.reduce((sum, row) => sum + row._count.rooms, 0),
      isNew: now - new Date(first.createdAt).getTime() < NEW_FOR,
      hide: group.filter((row) => row.isActive).map((row) => row.id),
      show: first.id,
    };
  });
}

/** The line under a map's name. */
export function mapLine(map: ListedMap): string {
  const used = map.roomCount === 1 ? 'Used in 1 room' : `Used in ${map.roomCount} rooms`;
  if (!map.shown) return map.roomCount ? used : 'Not used';
  return `${map.category}. ${map.roomCount ? used : map.isNew ? 'New' : 'Not used yet'}`;
}
