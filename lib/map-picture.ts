/**
 * Reads a map by its web address, in the browser: finds every picture it needs, says which do not load, and draws the
 * picture people see when they pick it. The game loads the same files the same way (from another site, so the map's
 * host has to allow that), which makes this a fair check of what a player would get.
 */

interface Property {
  name: string;
  value: unknown;
}

interface Tileset {
  firstgid: number;
  source?: string;
  image?: string;
  columns?: number;
  tilewidth?: number;
  tileheight?: number;
  margin?: number;
  spacing?: number;
  tileoffset?: { x: number; y: number };
  tiles?: { id: number; image?: string; imagewidth?: number; imageheight?: number }[];
}

interface Layer {
  type: 'tilelayer' | 'objectgroup' | 'imagelayer' | 'group';
  visible?: boolean;
  opacity?: number;
  offsetx?: number;
  offsety?: number;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  data?: number[] | string;
  encoding?: string;
  compression?: string;
  chunks?: { x: number; y: number; width: number; height: number; data: number[] | string }[];
  layers?: Layer[];
  objects?: { gid?: number; x: number; y: number; width: number; height: number; visible?: boolean }[];
  image?: string;
}

export interface TmjMap {
  width: number;
  height: number;
  tilewidth: number;
  tileheight: number;
  infinite?: boolean;
  orientation?: string;
  layers: Layer[];
  tilesets: Tileset[];
  properties?: Property[];
}

export class MapReadError extends Error {}

export interface ReadMap {
  map: TmjMap;
  /** The map's own name, when it carries one. */
  name: string | null;
  /** Every picture the map needs, as full addresses. */
  images: string[];
}

export function parseMap(data: unknown, mapUrl: string): ReadMap {
  const map = data as TmjMap;
  if (!map || !Array.isArray(map.layers) || !Array.isArray(map.tilesets) || !map.tilewidth || !map.tileheight) {
    throw new MapReadError('That address does not open a map file.');
  }
  if (map.tilesets.some((tileset) => tileset.source)) {
    throw new MapReadError('This map keeps its tiles in separate files. In Tiled, choose "Embed tileset" and save it again.');
  }
  const images = new Set<string>();
  const add = (path?: string) => path && images.add(new URL(path, mapUrl).href);
  for (const tileset of map.tilesets) {
    add(tileset.image);
    tileset.tiles?.forEach((tile) => add(tile.image));
  }
  const walk = (layers: Layer[]) =>
    layers.forEach((layer) => {
      if (layer.type === 'imagelayer') add(layer.image);
      if (layer.layers) walk(layer.layers);
    });
  walk(map.layers);
  const mapName = map.properties?.find((property) => property.name === 'mapName')?.value;
  return { map, name: typeof mapName === 'string' && mapName.trim() ? mapName.trim() : null, images: [...images] };
}

/** A file that has not come by now is not coming: the check goes on to the next. */
const WAIT_MS = 30_000;

export async function readMap(mapUrl: string): Promise<ReadMap> {
  let data: unknown;
  try {
    const response = await fetch(mapUrl, { credentials: 'omit', cache: 'no-store', signal: AbortSignal.timeout(WAIT_MS) });
    if (!response.ok) throw new Error(String(response.status));
    data = await response.json();
  } catch {
    throw new MapReadError('That address does not open a map file.');
  }
  return parseMap(data, mapUrl);
}

/** A host that answers a missing file with a page of its own says so in the type. A type that says nothing is let be. */
const isPicture = (response: Response) =>
  response.ok && !/^\s*(text\/|application\/(json|xhtml))/i.test(response.headers?.get('content-type') ?? '');

async function loads(url: string, again = true): Promise<boolean> {
  try {
    let response = await fetch(url, { method: 'HEAD', credentials: 'omit', cache: 'no-store', signal: AbortSignal.timeout(WAIT_MS) });
    if (response.status === 405 || response.status === 501) response = await fetch(url, { credentials: 'omit', signal: AbortSignal.timeout(WAIT_MS) });
    if (isPicture(response) || !again) return isPicture(response);
  } catch {
    if (!again) return false;
  }
  // One dropped request among hundreds is not a missing picture.
  return loads(url, false);
}

/** The addresses among these that do not load, asked a few at a time. */
export async function findMissing(urls: string[], atOnce = 8): Promise<string[]> {
  const queue = [...urls];
  const missing: string[] = [];
  await Promise.all(
    Array.from({ length: Math.min(atOnce, queue.length) }, async () => {
      for (let url = queue.shift(); url; url = queue.shift()) if (!(await loads(url))) missing.push(url);
    }),
  );
  return missing.sort();
}

/** The last part of an address, for telling a person which file it is. */
export function fileName(url: string) {
  const last = new URL(url).pathname.split('/').pop() || url;
  try {
    return decodeURIComponent(last);
  } catch {
    return last; // A name with a stray % in it.
  }
}

async function decode(data: number[] | string, compression?: string): Promise<number[]> {
  if (typeof data !== 'string') return data;
  let bytes = Uint8Array.from(atob(data), (char) => char.charCodeAt(0));
  if (compression === 'gzip' || compression === 'zlib') {
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream(compression === 'gzip' ? 'gzip' : 'deflate'));
    bytes = new Uint8Array(await new Response(stream).arrayBuffer());
  } else if (compression) {
    throw new MapReadError(`This map is packed with ${compression}, which the picture cannot read. Save it with zlib or no packing.`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return Array.from({ length: bytes.length / 4 }, (_, index) => view.getUint32(index * 4, true));
}

export interface Draw {
  image: string;
  sx: number;
  sy: number;
  /** Zero means the whole picture, at its own size. */
  sw: number;
  sh: number;
  /** Where it goes on the map, in pixels: its left edge, and its bottom edge (a tile) or its top edge (a whole layer picture). */
  x: number;
  bottom?: number;
  top?: number;
  alpha: number;
  flipX: boolean;
  flipY: boolean;
  diagonal: boolean;
}

/** Everything the map draws, bottom layer first. Layers that are switched off are left out, as in the game. */
export async function drawList({ map }: Pick<ReadMap, 'map'>, mapUrl: string): Promise<Draw[]> {
  const tilesets = [...map.tilesets].sort((a, b) => b.firstgid - a.firstgid);
  const draws: Draw[] = [];
  const full = (path: string) => new URL(path, mapUrl).href;

  const tile = (raw: number, x: number, bottom: number, alpha: number) => {
    const gid = raw & 0x1fffffff;
    if (!gid) return;
    const tileset = tilesets.find((candidate) => gid >= candidate.firstgid);
    if (!tileset) return;
    const id = gid - tileset.firstgid;
    const flips = { flipX: (raw & 0x80000000) !== 0, flipY: (raw & 0x40000000) !== 0, diagonal: (raw & 0x20000000) !== 0 };
    const at = { x: x + (tileset.tileoffset?.x ?? 0), bottom: bottom + (tileset.tileoffset?.y ?? 0), alpha, ...flips };
    if (tileset.image) {
      const width = tileset.tilewidth ?? map.tilewidth;
      const height = tileset.tileheight ?? map.tileheight;
      const margin = tileset.margin ?? 0;
      const spacing = tileset.spacing ?? 0;
      const columns = tileset.columns || 1;
      draws.push({
        image: full(tileset.image),
        sx: margin + (id % columns) * (width + spacing),
        sy: margin + Math.floor(id / columns) * (height + spacing),
        sw: width,
        sh: height,
        ...at,
      });
    } else {
      const own = tileset.tiles?.find((candidate) => candidate.id === id)?.image;
      if (own) draws.push({ image: full(own), sx: 0, sy: 0, sw: 0, sh: 0, ...at });
    }
  };

  const walk = async (layers: Layer[], alpha: number, dx: number, dy: number) => {
    for (const layer of layers) {
      if (layer.visible === false) continue;
      const own = alpha * (layer.opacity ?? 1);
      const x = dx + (layer.offsetx ?? 0);
      const y = dy + (layer.offsety ?? 0);
      if (layer.type === 'group' && layer.layers) {
        await walk(layer.layers, own, x, y);
      } else if (layer.type === 'tilelayer') {
        const parts = layer.chunks ?? [{ x: 0, y: 0, width: layer.width ?? map.width, height: layer.height ?? map.height, data: layer.data ?? [] }];
        for (const part of parts) {
          const cells = await decode(part.data, layer.compression);
          cells.forEach((raw, index) => {
            const column = part.x + (index % part.width);
            const row = part.y + Math.floor(index / part.width);
            tile(raw, x + column * map.tilewidth, y + (row + 1) * map.tileheight, own);
          });
        }
      } else if (layer.type === 'objectgroup') {
        // Only objects that are pictures (a tile placed freely); areas and points draw nothing.
        for (const object of layer.objects ?? []) if (object.gid && object.visible !== false) tile(object.gid, x + object.x, y + object.y, own);
      } else if (layer.type === 'imagelayer' && layer.image) {
        draws.push({ image: full(layer.image), sx: 0, sy: 0, sw: 0, sh: 0, x: x + (layer.x ?? 0), top: y + (layer.y ?? 0), alpha: own, flipX: false, flipY: false, diagonal: false });
      }
    }
  };
  await walk(map.layers, 1, 0, 0);
  return draws;
}

function loadImage(url: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const image = new Image();
    const done = (result: HTMLImageElement | null) => {
      clearTimeout(timer);
      image.onload = image.onerror = null;
      resolve(result);
    };
    const timer = setTimeout(() => {
      done(null);
      image.src = '';
    }, WAIT_MS);
    image.crossOrigin = 'anonymous';
    image.onload = () => done(image);
    image.onerror = () => done(null);
    image.src = url;
  });
}

export const PICTURE = { width: 1280, height: 800 };

/** Where an endless map has tiles. One at a time: a large one has more than a single call can take. */
export function extent(cells: { x: number; bottom: number }[], { tilewidth, tileheight }: Pick<TmjMap, 'tilewidth' | 'tileheight'>) {
  const edges = { left: 0, top: 0, right: 1, bottom: 1 };
  for (const cell of cells) {
    edges.left = Math.min(edges.left, cell.x);
    edges.top = Math.min(edges.top, cell.bottom - tileheight);
    edges.right = Math.max(edges.right, cell.x + tilewidth);
    edges.bottom = Math.max(edges.bottom, cell.bottom);
  }
  return edges;
}

/** The whole map as one 16:10 picture, and the files that did not load while drawing it. */
export async function drawMapPicture(read: ReadMap, mapUrl: string): Promise<{ picture: Blob | null; missing: string[] }> {
  const loaded = new Map<string, HTMLImageElement>();
  const missing: string[] = [];
  const queue = [...read.images];
  await Promise.all(
    Array.from({ length: Math.min(8, queue.length) }, async () => {
      for (let url = queue.shift(); url; url = queue.shift()) {
        const image = await loadImage(url);
        if (image) loaded.set(url, image);
        else missing.push(url);
      }
    }),
  );
  if (missing.length) return { picture: null, missing: missing.sort() };

  const draws = await drawList(read, mapUrl);
  const { map } = read;
  const cells = draws.filter((draw): draw is Draw & { bottom: number } => draw.bottom !== undefined);
  // A finite map is its grid; an endless one is wherever something was drawn.
  const { left, top, right, bottom } = map.infinite
    ? extent(cells, map)
    : { left: 0, top: 0, right: map.width * map.tilewidth, bottom: map.height * map.tileheight };
  const shrink = Math.min(1, 6144 / Math.max(right - left, bottom - top));

  const whole = document.createElement('canvas');
  whole.width = Math.ceil((right - left) * shrink);
  whole.height = Math.ceil((bottom - top) * shrink);
  const context = whole.getContext('2d');
  if (!context) return { picture: null, missing: [] };
  context.scale(shrink, shrink);
  context.translate(-left, -top);
  for (const draw of draws) {
    const image = loaded.get(draw.image);
    if (!image) continue;
    context.globalAlpha = draw.alpha;
    const width = draw.sw || image.naturalWidth;
    const height = draw.sh || image.naturalHeight;
    if (draw.bottom === undefined) {
      context.drawImage(image, draw.x, draw.top ?? 0);
    } else if (!draw.flipX && !draw.flipY && !draw.diagonal) {
      context.drawImage(image, draw.sx, draw.sy, width, height, draw.x, draw.bottom - height, width, height);
    } else {
      context.save();
      context.translate(draw.x + width / 2, draw.bottom - height / 2);
      context.scale(draw.flipX ? -1 : 1, draw.flipY ? -1 : 1);
      if (draw.diagonal) context.transform(0, 1, 1, 0, 0, 0);
      context.drawImage(image, draw.sx, draw.sy, width, height, -width / 2, -height / 2, width, height);
      context.restore();
    }
  }

  const framed = document.createElement('canvas');
  framed.width = PICTURE.width;
  framed.height = PICTURE.height;
  const frame = framed.getContext('2d');
  if (!frame) return { picture: null, missing: [] };
  frame.fillStyle = '#14121e';
  frame.fillRect(0, 0, framed.width, framed.height);
  // Fill the frame when that trims little of the map; a very wide or tall map is shown whole instead.
  const inside = Math.min(framed.width / whole.width, framed.height / whole.height);
  const cover = Math.max(framed.width / whole.width, framed.height / whole.height);
  const fit = cover / inside <= 1.3 ? cover : inside;
  frame.imageSmoothingQuality = 'high';
  frame.drawImage(whole, (framed.width - whole.width * fit) / 2, (framed.height - whole.height * fit) / 2, whole.width * fit, whole.height * fit);
  return { picture: await new Promise<Blob | null>((resolve) => framed.toBlob(resolve, 'image/jpeg', 0.86)), missing: [] };
}
