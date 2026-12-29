/**
 * The fonts ship with the app. `next/font/google` fetched them during every build, and a
 * build failed whenever Google answered with addresses Next cannot read.
 */
import { existsSync, readdirSync, readFileSync } from 'fs';
import path from 'path';

const appDir = path.join(__dirname, '..', '..', 'app');

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sources(full);
    return /\.(ts|tsx)$/.test(entry.name) ? [full] : [];
  });
}

describe('fonts', () => {
  it('no page asks Google Fonts for a font at build time', () => {
    const offenders = sources(appDir).filter((file) => readFileSync(file, 'utf8').includes('from "next/font/google"'));
    expect(offenders).toEqual([]);
  });

  it('every font file the layout and the style sheet name is in the repository', () => {
    const layout = readFileSync(path.join(appDir, 'layout.tsx'), 'utf8');
    const sheet = readFileSync(path.join(appDir, 'fonts', 'fonts.css'), 'utf8');
    const named = [
      ...[...layout.matchAll(/src: "\.\/fonts\/([^"]+)"/g)].map((m) => m[1]),
      ...[...sheet.matchAll(/url\("\.\/([^"]+)"\)/g)].map((m) => m[1]),
    ];
    expect(named).toHaveLength(16);
    expect(named.filter((file) => !existsSync(path.join(appDir, 'fonts', file)))).toEqual([]);
  });
});
