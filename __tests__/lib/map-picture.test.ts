/**
 * @jest-environment node
 */
import { drawList, extent, fileName, findMissing, MapReadError, parseMap } from '@/lib/map-picture';

const URL_ = 'https://maps.example.com/rooms/library.tmj';
const map = (extra: object = {}) => ({
  width: 2,
  height: 2,
  tilewidth: 32,
  tileheight: 32,
  tilesets: [{ firstgid: 1, image: 'tiles.png', columns: 2, tilewidth: 32, tileheight: 32 }],
  layers: [
    { type: 'tilelayer', width: 2, height: 2, data: [1, 0, 0, 0x80000000 + 2] },
    { type: 'tilelayer', width: 2, height: 2, data: [1, 1, 1, 1], visible: false },
    { type: 'group', offsetx: 8, opacity: 0.5, layers: [{ type: 'objectgroup', objects: [{ gid: 3, x: 0, y: 64, width: 32, height: 32 }] }] },
    { type: 'imagelayer', image: '../sky.png' },
  ],
  properties: [{ name: 'mapName', value: 'Library' }],
  ...extra,
});

describe('reading a map', () => {
  it('finds its name and every picture it needs, next to the map file', () => {
    const read = parseMap(map(), URL_);
    expect(read.name).toBe('Library');
    expect(read.images).toEqual(['https://maps.example.com/rooms/tiles.png', 'https://maps.example.com/sky.png']);
  });

  it('refuses what is not a map, and one whose tiles are in separate files', () => {
    expect(() => parseMap({ hello: 1 }, URL_)).toThrow(MapReadError);
    expect(() => parseMap(map({ tilesets: [{ firstgid: 1, source: 'tiles.tsx' }] }), URL_)).toThrow(/Embed tileset/);
  });

  it('draws the layers that are switched on, in order, with flips, offsets and opacity', async () => {
    const draws = await drawList(parseMap(map(), URL_), URL_);
    expect(draws.map((draw) => [draw.sx, draw.sy, draw.x, draw.bottom, draw.alpha, draw.flipX])).toEqual([
      [0, 0, 0, 32, 1, false],
      [32, 0, 32, 64, 1, true],
      [0, 32, 8, 64, 0.5, false],
      [0, 0, 0, undefined, 1, false],
    ]);
  });

  it('reads a layer saved as packed text', async () => {
    const data = Buffer.from(new Uint32Array([0, 2, 0, 0]).buffer).toString('base64');
    const draws = await drawList(parseMap(map({ layers: [{ type: 'tilelayer', width: 2, height: 2, data, encoding: 'base64' }] }), URL_), URL_);
    expect(draws).toEqual([expect.objectContaining({ sx: 32, x: 32, bottom: 32 })]);
  });

  it('names the pictures that do not load, after a second try', async () => {
    const fetchMock = jest.fn(async (url: string) => ({ ok: !url.endsWith('gone.png'), status: url.endsWith('gone.png') ? 404 : 200 }));
    global.fetch = fetchMock as unknown as typeof fetch;
    expect(await findMissing(['https://x/a.png', 'https://x/gone.png'])).toEqual(['https://x/gone.png']);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('does not take a web page in a picture’s place for the picture', async () => {
    const types: Record<string, string | null> = { 'a.png': 'image/png', 'b.png': null, 'c.png': 'application/octet-stream', 'gone.png': 'text/html; charset=utf-8' };
    global.fetch = jest.fn(async (url: string) => ({ ok: true, status: 200, headers: { get: () => types[url.slice('https://x/'.length)] } })) as unknown as typeof fetch;
    expect(await findMissing(Object.keys(types).map((name) => `https://x/${name}`))).toEqual(['https://x/gone.png']);
  });
});

describe('a large or oddly named map', () => {
  it('names a file with a stray % in it', () => {
    expect(fileName('https://x/maps/my%20tiles.png')).toBe('my tiles.png');
    expect(fileName('https://x/maps/100%.png')).toBe('100%.png');
  });

  it('finds the edges of an endless map with more tiles than one call takes', () => {
    const cells = Array.from({ length: 300_000 }, (_, index) => ({ x: (index - 2) * 32, bottom: 64 }));
    expect(extent(cells, { tilewidth: 32, tileheight: 32 })).toEqual({ left: -64, top: 0, right: 299_998 * 32, bottom: 64 });
  });
});
