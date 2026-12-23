/** Browsing and downloading a Brick computer's files out of its saved copy (item 55): lib/computer-browse, lib/tar-reader, lib/zip-stream. */
process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'a'.repeat(64);

import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { gzipSync } from 'node:zlib';
import {
  PAGE,
  fileStream,
  filesFor,
  folderAsked,
  folderOf,
  indexCopy,
  mintTicket,
  readCopy,
  readTicket,
  setCopySourceForTests,
  zipStream,
  downloadName,
  TICKET_LIFE_MS,
  type Read,
} from '@/lib/computer-browse';
import { contentHoldsSecret } from '@/lib/computer-file-secrets';
import { collect, memoryCopies, rawTar, tarOf, tempDir, unzip, writeHome, type RawEntry } from '../helpers/computer-home';

const PRIVATE_KEY = `-----BEGIN ${'RSA PRIVATE'} KEY-----\nMIIEpAIBAAKCAQEA\n-----END ${'RSA PRIVATE'} KEY-----\n`;
const TOKEN = ['ghp_', 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'].join('');

/** A home folder with a person's work and everything a computer keeps that must never be seen. */
function makeHome(): string {
  const root = tempDir();
  writeHome(
    root,
    {
      'notes.md': 'remember the milk\n',
      'shop-website/index.html': '<h1>Shop</h1>\n',
      'shop-website/assets/logo.svg': '<svg/>\n',
      'downloads/visa-receipt.pdf': '%PDF-1.4 receipt\n',
      'research/أسعار ٢٠٢٦.txt': 'السعر\n',
      // Never shown
      '.hermes/.env': 'OPENAI_API_KEY=whatever\n',
      '.hermes/config.yaml': 'model: x\n',
      '.config/universe-chromium/Default/Cookies': 'sqlite',
      '.ssh/id_rsa': PRIVATE_KEY,
      '.universe/relay.json': '{"token":"x"}',
      '.netrc': 'machine x login y password z\n',
      'shop-website/.env': 'STRIPE=1\n',
      'shop-website/.git/config': '[remote]\n',
      'shop-website/node_modules/x/index.js': 'x\n',
      'shop-website/server.pem': PRIVATE_KEY,
      'shop-website/credentials.json': '{}',
      'shop-website/deploy.sh': `git push https://x:${TOKEN}@github.com/a/b\n`,
      'research/innocent-looking.txt': PRIVATE_KEY,
      'browser-data/Local State': '{}',
      'browser-data/Default/Preferences': '{}',
      'browser-data/Default/History': 'x',
    },
    // The newest first: downloads, then the website, then research
    { 'downloads/visa-receipt.pdf': 1_760_300_000, 'shop-website/index.html': 1_760_200_000, 'research/أسعار ٢٠٢٦.txt': 1_760_100_000 },
  );
  return root;
}

const SHOWN = ['downloads/visa-receipt.pdf', 'notes.md', 'research/أسعار ٢٠٢٦.txt', 'shop-website/assets/logo.svg', 'shop-website/index.html'];

const indexOfTar = (tar: Buffer) => indexCopy(Readable.from([tar], { objectMode: false }));
const paths = async (tar: Buffer) => [...(await indexOfTar(tar)).files.keys()].sort();
const raw = (entries: RawEntry[]) => paths(rawTar(entries));

afterEach(() => setCopySourceForTests(null));

describe('what a copy shows', () => {
  it.each([
    ['relative names', 'relative', 'gnu'],
    ['names under home/node', 'home', 'gnu'],
    ['pax headers', 'relative', 'posix'],
    ['pax headers under home/node', 'home', 'posix'],
  ] as const)('the person’s own files and nothing else (%s)', async (_what, layout, format) => {
    expect(await paths(tarOf(makeHome(), layout, format))).toEqual(SHOWN);
  });

  it('never follows or lists a symlink, to a secret or out of home', async () => {
    const root = makeHome();
    fs.symlinkSync('.ssh/id_rsa', path.join(root, 'my-key.txt'));
    fs.symlinkSync('.hermes', path.join(root, 'settings'));
    fs.symlinkSync('/etc/passwd', path.join(root, 'passwd.txt'));
    fs.symlinkSync('../..', path.join(root, 'up'));
    expect(await paths(tarOf(root))).toEqual(SHOWN);
  });

  it('hides every name of a hard-linked file when one name of it may not be shown', async () => {
    const root = makeHome();
    // tar keeps the first name it meets as the file and the rest as links: cover both orders
    fs.linkSync(path.join(root, '.ssh/id_rsa'), path.join(root, 'zzz-copy.txt'));
    fs.linkSync(path.join(root, '.hermes/config.yaml'), path.join(root, 'research/settings-copy.txt'));
    fs.linkSync(path.join(root, 'browser-data/Default/History'), path.join(root, 'zzz-history.txt'));
    fs.writeFileSync(path.join(root, 'aaa-first.txt'), 'plain words\n');
    fs.linkSync(path.join(root, 'aaa-first.txt'), path.join(root, '.hidden-second'));
    fs.linkSync(path.join(root, 'notes.md'), path.join(root, 'research/notes-again.md'));
    for (const layout of ['relative', 'home'] as const) {
      const index = await indexOfTar(tarOf(root, layout));
      // Two plain names of a plain file are both shown
      expect([...index.files.keys()].sort()).toEqual([...SHOWN, 'research/notes-again.md'].sort());
    }
  });

  it('hides a plain name whose other name is a key file or lies in a browser profile, whichever comes first', async () => {
    expect(await raw([{ name: 'aaa.txt', data: 'x' }, { name: 'id_rsa', type: '1', link: 'aaa.txt' }])).toEqual([]);
    expect(await raw([{ name: 'aaa.txt', data: 'x' }, { name: 'p/history', type: '1', link: 'aaa.txt' }, { name: 'p/Login Data', data: 'x' }])).toEqual([]);
    // ...through a chain of links
    expect(await raw([{ name: 'a', data: 'x' }, { name: 'b', type: '1', link: 'a' }, { name: '.netrc', type: '1', link: 'b' }])).toEqual([]);
  });

  it('refuses names that climb out, absolute names and names outside the home folder', async () => {
    expect(
      await raw([
        { name: './ok.txt', data: 'ok' },
        { name: './../outside.txt', data: 'x' },
        { name: './a/../../outside2.txt', data: 'x' },
        { name: '/etc/passwd', data: 'x' },
        { name: './a\\..\\..\\windows.txt', data: 'x' },
        { name: './C:/windows.txt', data: 'x' },
        { name: './b//c.txt', data: 'x' },
        { name: `./${'long/'.repeat(30)}../../../x.txt`, data: 'x' },
        { name: './line\nbreak.txt', data: 'x' },
      ]),
    ).toEqual(['ok.txt']);
    // A copy of home/node: anything else in it is not part of it
    expect(
      await raw([
        { name: 'home/node/ok.txt', data: 'ok' },
        { name: 'etc/passwd', data: 'x' },
        { name: 'home/other/x.txt', data: 'x' },
        { name: 'home/node/../../etc/shadow', data: 'x' },
      ]),
    ).toEqual(['ok.txt']);
  });

  it('takes the last entry of a name, as unpacking would', async () => {
    expect(await raw([{ name: 'a.txt', data: 'fine' }, { name: 'a.txt', type: '2', link: '.ssh/id_rsa' }])).toEqual([]);
    expect(await raw([{ name: 'a.txt', data: 'fine' }, { name: 'a.txt', data: PRIVATE_KEY }])).toEqual([]);
  });

  it('reads long names whole, so a secret deep down is judged by its real name', async () => {
    const deep = `${'folder-with-a-long-name/'.repeat(8)}`;
    expect(await raw([{ name: `${deep}id_rsa`, data: 'x' }, { name: `${deep}ok.txt`, data: 'x' }])).toEqual([`${deep}ok.txt`]);
  });

  it('does not show a packed file that swells too far to be checked', async () => {
    const one = async function* (data: Buffer) {
      yield data;
    };
    expect(await contentHoldsSecret('bomb.gz', one(gzipSync(Buffer.alloc(20 * 1024 * 1024))))).toBe(true);
    expect(await contentHoldsSecret('small.gz', one(gzipSync(Buffer.alloc(50 * 1024))))).toBe(false);
  });

  it('cannot be read at all when it is cut short or damaged', async () => {
    const whole = tarOf(makeHome());
    await expect(indexOfTar(whole.subarray(0, Math.floor(whole.length / 2)))).rejects.toThrow();
    await expect(indexOfTar(Buffer.from('not a tar at all'))).rejects.toThrow();
    await expect(indexOfTar(gzipSync(Buffer.alloc(1024, 7)))).rejects.toThrow();
  });
});

describe('browsing', () => {
  it('lists folders (the last changed first) and then files (the newest first)', async () => {
    const index = await indexOfTar(tarOf(makeHome()));
    const home = folderOf(index, '')!;
    expect(home.folders.map((folder) => [folder.name, folder.files, folder.newest])).toEqual([
      ['downloads', 1, 'visa-receipt.pdf'],
      ['shop-website', 2, 'index.html'],
      ['research', 1, 'أسعار ٢٠٢٦.txt'],
    ]);
    expect(home.files).toEqual([{ name: 'notes.md', path: 'notes.md', bytes: 18, modifiedAt: new Date(1_760_000_000_000).toISOString() }]);
    expect(home.total).toBe(4);
    expect(home.nextCursor).toBeNull();
    expect(folderOf(index, 'shop-website')!.folders.map((folder) => folder.path)).toEqual(['shop-website/assets']);
    // A folder that holds only refused things does not exist
    for (const folder of ['.ssh', '.hermes', 'browser-data', 'shop-website/node_modules', 'nowhere', 'notes.md', 'shop']) expect(folderOf(index, folder)).toBeNull();
  });

  it('gives a long folder a page at a time', async () => {
    const root = tempDir();
    writeHome(root, Object.fromEntries(Array.from({ length: PAGE + 5 }, (_, at) => [`f${String(at).padStart(4, '0')}.txt`, 'x'])));
    const index = await indexOfTar(tarOf(root));
    const first = folderOf(index, '')!;
    expect([first.files.length, first.total, first.nextCursor]).toEqual([PAGE, PAGE + 5, String(PAGE)]);
    const rest = folderOf(index, '', first.nextCursor)!;
    expect([rest.files.length, rest.nextCursor]).toEqual([5, null]);
    expect(folderOf(index, '', 'junk')!.files.length).toBe(PAGE);
  });

  it.each(['..', '../x', 'a/..', '/', '/etc', 'a//b', 'a/', './a', 'a\\b', '.ssh', 'x/.hermes', 'secrets/x', 'a\0', 7, {}])('takes %j as no folder at all', (asked) => {
    expect(folderAsked(asked)).toBeNull();
  });

  it('takes home and plain folders', () => {
    expect([folderAsked(undefined), folderAsked(null), folderAsked(''), folderAsked('a/b c')]).toEqual(['', '', '', 'a/b c']);
  });
});

describe('downloading', () => {
  const copies = memoryCopies();
  const ready = async (botId = 'brick') => {
    const read = await readCopy(botId);
    if (read.state !== 'ready') throw new Error(read.state);
    return read as Extract<Read, { state: 'ready' }>;
  };
  beforeEach(() => {
    setCopySourceForTests(copies.source);
    const root = makeHome();
    fs.writeFileSync(path.join(root, 'research/big.bin'), Buffer.from(Array.from({ length: 300_000 }, (_, at) => at % 251)));
    fs.linkSync(path.join(root, 'notes.md'), path.join(root, 'research/notes-again.md'));
    copies.save('brick', tarOf(root, 'home'));
  });

  it('gives one file’s own bytes', async () => {
    const { copy, index } = await ready();
    const [file] = filesFor(index, 'file', 'shop-website/index.html');
    expect((await collect(fileStream('brick', copy, file))).toString()).toBe('<h1>Shop</h1>\n');
    const [big] = filesFor(index, 'file', 'research/big.bin');
    expect((await collect(fileStream('brick', copy, big))).length).toBe(300_000);
    const [twin] = filesFor(index, 'file', 'research/notes-again.md');
    expect((await collect(fileStream('brick', copy, twin))).toString()).toBe('remember the milk\n');
  });

  it('gives nothing for a path that is not on the list', async () => {
    const { index } = await ready();
    for (const asked of ['.ssh/id_rsa', '.hermes/.env', 'shop-website/.env', 'shop-website/server.pem', 'research/innocent-looking.txt', '../notes.md', 'shop-website/../.ssh/id_rsa', '/etc/passwd', 'home/node/notes.md', './notes.md', 'NOTES.md', 'shop-website']) {
      expect(filesFor(index, 'file', asked)).toEqual([]);
    }
    for (const asked of ['.ssh', '.hermes', '..', 'shop-website/..', 'browser-data', 'notes.md']) expect(filesFor(index, 'folder', asked)).toEqual([]);
  });

  it('zips a folder under its own name, without anything refused', async () => {
    const { copy, index } = await ready();
    expect(unzip(await collect(zipStream(copy, filesFor(index, 'folder', 'shop-website'), 'shop-website')))).toEqual({
      'shop-website/assets/logo.svg': '<svg/>\n',
      'shop-website/index.html': '<h1>Shop</h1>\n',
    });
    expect(Object.keys(unzip(await collect(zipStream(copy, filesFor(index, 'folder', 'shop-website/assets'), 'shop-website/assets'))))).toEqual(['assets/logo.svg']);
  });

  it('zips the whole of home: every shown file, both names of a linked one, and no other', async () => {
    const { copy, index } = await ready();
    const all = unzip(await collect(zipStream(copy, filesFor(index, 'folder', ''), '')));
    expect(Object.keys(all).sort()).toEqual([...SHOWN, 'research/big.bin', 'research/notes-again.md'].sort());
    expect(all['research/notes-again.md']).toBe('remember the milk\n');
    expect(JSON.stringify(all)).not.toContain('PRIVATE KEY');
  });

  it('writes no name an unzip tool would read as a way out', async () => {
    copies.save('odd', rawTar([{ name: 'a\\b.txt', data: '1' }, { name: 'a_b.txt', data: '2' }]));
    const { copy, index } = await ready('odd');
    expect(Object.keys(unzip(await collect(zipStream(copy, filesFor(index, 'folder', ''), '')))).sort()).toEqual(['a_b.txt', 'a_b.txt (2)']);
  });

  it('takes nothing from a newer copy on an older list’s word', async () => {
    const { copy, index } = await ready();
    copies.save('brick', rawTar([{ name: 'notes.md', data: PRIVATE_KEY }]));
    const [file] = filesFor(index, 'file', 'notes.md');
    await expect(collect(fileStream('brick', copy, file))).rejects.toThrow('changed');
    await expect(collect(zipStream(copy, [file], ''))).rejects.toThrow('changed');
    // ...and the newer one is judged afresh
    expect([...(await ready()).index.files.keys()]).toEqual([]);
  });

  it('reads a copy once, and again only when a newer one is saved', async () => {
    copies.opened.length = 0;
    copies.save('once', rawTar([{ name: 'a.txt', data: '1' }]));
    await ready('once');
    await ready('once');
    expect(copies.opened).toHaveLength(1);
    copies.save('once', rawTar([{ name: 'b.txt', data: '2' }]));
    expect([...(await ready('once')).index.files.keys()]).toEqual(['b.txt']);
    expect(copies.opened).toHaveLength(2);
  });

  it('says there is nothing when nothing is saved, and that it is preparing when reading takes long', async () => {
    expect((await readCopy('never')).state).toBe('none');
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    setCopySourceForTests({ latest: copies.source.latest, open: async (key) => gate.then(() => copies.source.open(key)) });
    expect((await readCopy('brick', 5)).state).toBe('preparing');
    release();
    expect((await readCopy('brick')).state).toBe('ready');
  });
});

describe('a download’s ticket', () => {
  const ticket = { botId: 'b', userId: 'u', kind: 'file' as const, path: 'a/b.txt' };

  it('carries what it was made for, for five minutes', () => {
    const made = mintTicket(ticket, 1000);
    expect(readTicket(made, 1000 + TICKET_LIFE_MS)).toEqual(ticket);
    expect(readTicket(made, 1001 + TICKET_LIFE_MS)).toBeNull();
  });

  it('is refused when it was changed, or is not one', () => {
    const made = mintTicket(ticket);
    const [body, mac] = made.split('.');
    const other = Buffer.from(JSON.stringify(['b', 'u', 'file', '.ssh/id_rsa', Date.now() + 1000])).toString('base64url');
    for (const bad of [`${other}.${mac}`, `${body}.${mac}x`, `${body}.`, body, `${made}.x`, '', null, 7, 'a'.repeat(9000)]) expect(readTicket(bad)).toBeNull();
  });

  it('gives a file name with no folders in it', () => {
    expect(downloadName('../../a\\b"c\n.txt')).not.toMatch(/[\\/"\n]/);
    expect(downloadName('...')).toBe('file');
  });
});
