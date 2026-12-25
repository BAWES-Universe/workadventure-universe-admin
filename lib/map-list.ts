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
  template: { id: string; name: string; isActive?: boolean; visibility?: string; category: { name: string; isActive?: boolean } };
  _count: { rooms: number };
}

export interface ListedMap {
  key: string;
  shown: boolean;
  name: string;
  description: string | null;
  mapUrl: string;
  previewImageUrl: string | null;
  category: string;
  /** Every entry on this line, for listing its rooms. */
  ids: string[];
  roomCount: number;
  isNew: boolean;
  /** The rows to switch off to hide it, and the one to switch on to show it. */
  hide: string[];
  show: string;
  /** Why switching it on would not be enough for people to be offered it. */
  blocked: string | null;
}

const NEW_FOR = 14 * 24 * 60 * 60 * 1000;

/** What keeps a map out of "Pick a map" whatever its own switch says (app/api/templates/gallery). */
function blockedBy({ template }: MapRow): string | null {
  if (template.category.isActive === false) return 'Its category is switched off';
  if (template.isActive === false || (template.visibility ?? 'public') !== 'public') return 'Its template is not public';
  return null;
}

const offered = (row: MapRow) => row.isActive && !blockedBy(row);

export function listMaps(rows: MapRow[], now = Date.now()): ListedMap[] {
  const groups: MapRow[][] = [];
  const hidden = new Map<string, MapRow[]>();
  const shownUrls = new Map<string, MapRow[]>();
  for (const row of rows.filter(offered)) {
    const group = [row];
    groups.push(group);
    if (!shownUrls.has(row.mapUrl)) shownUrls.set(row.mapUrl, group);
  }
  for (const row of rows.filter((row) => !offered(row))) {
    // A retired entry of a map that is still offered belongs to that line, so its rooms are counted there.
    const group = shownUrls.get(row.mapUrl) ?? hidden.get(row.mapUrl);
    if (group) group.push(row);
    else {
      hidden.set(row.mapUrl, [row]);
      groups.push(hidden.get(row.mapUrl) as MapRow[]);
    }
  }
  // What is off the list comes first: it is what someone came to check.
  groups.sort((a, b) => Number(offered(a[0])) - Number(offered(b[0])));
  return groups.map((group) => {
    const shown = offered(group[0]);
    // The entry that showing it would switch on: one that would then really be offered.
    const first = (shown ? group[0] : group.find((row) => !blockedBy(row))) ?? group[0];
    return {
      key: first.id,
      shown,
      name: first.name,
      description: first.description,
      mapUrl: first.mapUrl,
      previewImageUrl: first.previewImageUrl,
      category: first.template.category.name,
      ids: group.map((row) => row.id),
      roomCount: group.reduce((sum, row) => sum + row._count.rooms, 0),
      isNew: now - new Date(first.createdAt).getTime() < NEW_FOR,
      hide: group.filter((row) => row.isActive).map((row) => row.id),
      show: first.id,
      blocked: shown ? null : blockedBy(first),
    };
  });
}

/** The line under a map's name. */
export function mapLine(map: ListedMap): string {
  const used = map.roomCount === 1 ? 'Used in 1 room' : `Used in ${map.roomCount} rooms`;
  if (map.blocked) return map.roomCount ? `${map.blocked}. ${used}` : map.blocked;
  if (!map.shown) return map.roomCount ? used : 'Not used';
  return `${map.category}. ${map.roomCount ? used : map.isNew ? 'New' : 'Not used yet'}`;
}
