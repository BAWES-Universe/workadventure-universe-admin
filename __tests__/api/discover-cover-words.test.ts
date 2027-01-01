/** @jest-environment node */
jest.mock('@/lib/db', () => ({ prisma: {} }));
jest.mock('@/lib/artifact-service', () => ({ openByLink: jest.fn() }));
jest.mock('@/lib/discover-browse', () => ({ discoverDetail: jest.fn() }));
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import sharp from 'sharp';
import { fallback, UNWRITTEN } from '@/lib/discover-cover-image';

/** Where there is ink: the box around the words, or null for bare paper. */
async function ink(title: string, line?: string) {
  const { data, info } = await sharp(await fallback(title, line)).greyscale().raw().toBuffer({ resolveWithObject: true });
  expect(info).toMatchObject({ width: 1200, height: 630 });
  const dark = [...data.keys()].filter((i) => data[i] < 120);
  if (!dark.length) return null;
  const xs = dark.map((i) => i % 1200);
  return { left: xs.reduce((a, b) => Math.min(a, b)), right: xs.reduce((a, b) => Math.max(a, b)) };
}

it('writes the title from the left, an Arabic one from the right, and leaves out what it has no letters for', async () => {
  const [english, arabic] = [await ink('Tea', 'For two'), await ink('شاي')];
  expect(english!.left).toBeLessThan(130);
  expect(arabic!.right).toBeGreaterThan(1070);
  expect(await ink('🎆 Tea')).toEqual(await ink('Tea'));
  expect(await ink('🎆')).toBeNull();
  expect(await ink('Tea & <b>')).not.toBeNull();
});

it('keeps the signs it has letters for, and the ones that hold an Arabic or Persian word together', () => {
  for (const title of ['20°C', '\u221220°C', '2×3 ÷ 4 ±1', '60 m², ½ off', '≤ 5 ≈ ≠ √∞', 'A → B ★✓', 'Tea™ © ®', 'مـــرحبا', 'می\u200Cخواهم']) expect(title.replace(UNWRITTEN, ' ')).toBe(title);
  expect('👩\u200D🚀 日本 Tea ❤\uFE0F'.replace(UNWRITTEN, ' ').trim()).toBe('Tea');
});

it('draws a minus sign, in the title and in the line under it', async () => {
  const [minus, plain] = [await ink('\u221220°C'), await ink('20°C')];
  expect(minus!.right).toBeGreaterThan(plain!.right + 20);
  const [under, without] = [await ink('T', '\u221220°C'), await ink('T', '20°C')];
  expect(under!.right).toBeGreaterThan(without!.right + 10);
});

it('breaks a word too long for one line, rather than failing to draw the cover', async () => {
  const long = await ink('Donaudampfschifffahrtsgesellschaftskapitaensmuetzenhalterung', 'a'.repeat(120));
  expect(long!.left).toBeGreaterThanOrEqual(90);
  expect(long!.right).toBeLessThan(1110);
});

it('brings the letters along, in the format sharp reads, to where the image looks for them', () => {
  const conf = readFileSync('lib/fonts/fonts.conf', 'utf8');
  expect(conf).toContain('<dir>/app/lib/fonts</dir>');
  expect(readFileSync('Dockerfile', 'utf8')).toMatch(/COPY --from=builder \/app\/lib \.\/lib[\s\S]*ENV FONTCONFIG_FILE=\/app\/lib\/fonts\/fonts\.conf/);
  expect(existsSync('lib/fonts/OFL.txt')).toBe(true);
  expect(readdirSync('lib/fonts').filter((name) => name.endsWith('.ttf')).sort()).toEqual([
    'Inter-Bold.ttf',
    'Inter-Regular.ttf',
    'NotoSansArabic-Bold.ttf',
    'NotoSansArabic-Regular.ttf',
  ]);
});
