import { listMaps, mapLine, type MapRow } from '@/lib/map-list';

const NOW = new Date('2026-12-25T00:00:00Z').getTime();
const row = (id: string, url: string, extra: Partial<MapRow> = {}): MapRow => ({
  id,
  name: id,
  description: null,
  mapUrl: url,
  previewImageUrl: null,
  isActive: true,
  createdAt: '2026-01-01T00:00:00Z',
  template: { id: 't', name: 'T', category: { name: 'Learn' } },
  _count: { rooms: 0 },
  ...extra,
});

describe('maps people can pick', () => {
  it('shows a map retired under several names once, with all its rooms', () => {
    const maps = listMaps(
      [
        row('standard', 'https://x/space.tmj', { name: 'Green ring in space', isActive: false, _count: { rooms: 2 } }),
        row('lounge', 'https://x/space.tmj', { name: 'Green ring in space', isActive: false, _count: { rooms: 3 } }),
        row('olive', 'https://x/olive.tmj', { createdAt: '2026-12-20T00:00:00Z' }),
      ],
      NOW,
    );
    expect(maps.map((map) => [map.name, map.shown, mapLine(map)])).toEqual([
      ['Green ring in space', false, 'Used in 5 rooms'],
      ['olive', true, 'Learn. New'],
    ]);
    expect(maps[0]).toMatchObject({ show: 'standard', hide: [] });
  });

  it('keeps two offered maps apart even when they open the same file, and counts a retired twin with them', () => {
    const maps = listMaps(
      [
        row('empty', 'https://x/empty.tmj', { _count: { rooms: 4 } }),
        row('auditorium', 'https://x/empty.tmj'),
        row('old', 'https://x/empty.tmj', { isActive: false, _count: { rooms: 1 } }),
      ],
      NOW,
    );
    expect(maps.map((map) => [map.name, mapLine(map), map.hide])).toEqual([
      ['empty', 'Learn. Used in 5 rooms', ['empty']],
      ['auditorium', 'Learn. Not used yet', ['auditorium']],
    ]);
  });
});
