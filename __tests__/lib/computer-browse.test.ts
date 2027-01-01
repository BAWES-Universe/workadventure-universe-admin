/** Browsing and downloading a Brick computer's files out of its saved copy (item 55): lib/computer-browse, lib/tar-reader, lib/zip-stream. */
process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'a'.repeat(64);

import fs from 'node:fs';
import { SavedCopyMissing } from '@/lib/agent37/saved-copies';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { gunzipSync, gzipSync } from 'node:zlib';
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
  spendTicket,
  downloads,
  readings,
  Gate,
  untilStalled,
  PER_PERSON,
  PER_SERVER,
  zipStream,
  downloadName,
  TICKET_LIFE_MS,
  READ_MAX_MS,
  STALL_MS,
  type Copy,
  type CopySource,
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

  it('takes a global pax header for every file after it, and a file’s own header over it', async () => {
    const record = (key: string, value: string) => {
      const body = ` ${key}=${value}\n`;
      let length = Buffer.byteLength(body) + 1;
      while (String(length).length + Buffer.byteLength(body) !== length) length++;
      return `${length}${body}`;
    };
    // Every file after it is the same key file by name, whatever its own header says
    expect(await raw([{ name: 'g', type: 'g', data: record('path', './.ssh/id_rsa') }, { name: 'notes.txt', data: 'x' }])).toEqual([]);
    expect(await raw([{ name: 'g', type: 'g', data: record('path', './.ssh/id_rsa') }, { name: 'h', type: 'x', data: record('path', './own.txt') }, { name: 'notes.txt', data: 'x' }])).toEqual(['own.txt']);
  });

  it('keeps a folder called node inside home, and drops only the home/node in front', async () => {
    expect(await raw([{ name: './node/app.txt', data: 'x' }, { name: './other.txt', data: 'x' }])).toEqual(['node/app.txt', 'other.txt']);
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

describe('a file’s date', () => {
  it.each(['gnu', 'posix'])('one from before 1970 does not stop the copy being read (%s)', async (format) => {
    const root = tempDir();
    writeHome(root, { 'old.txt': 'x', 'new.txt': 'y' }, { 'old.txt': -86_400 * 400 });
    const index = await indexOfTar(tarOf(root, 'relative', format));
    expect(index.files.get('old.txt')!.mtime).toBe(0);
    expect(index.files.get('new.txt')!.mtime).toBe(1_760_000_000);
    expect(folderOf(index, '')!.files.map((file) => file.name)).toEqual(['new.txt', 'old.txt']);
  });

  it.each([
    ['a negative one', Buffer.from('ffffffffffffffffffff0000', 'hex')],
    ['one too big to hold', Buffer.from('807fffffffffffffffffffff', 'hex')],
    ['one past any calendar', Buffer.from('800000000000ffffffffffff', 'hex')],
    ['one that is no number', Buffer.from('yesterday   ')],
  ])('%s is read as no date', async (_what, field) => {
    const tar = Buffer.from(gunzipSync(rawTar([{ name: 'a.txt', data: 'x' }])));
    field.copy(tar, 136);
    tar.fill(' ', 148, 156);
    let sum = 0;
    for (const byte of tar.subarray(0, 512)) sum += byte;
    tar.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
    const index = await indexOfTar(gzipSync(tar));
    expect(index.files.get('a.txt')!.mtime).toBe(0);
    expect(folderOf(index, '')!.files[0].modifiedAt).toBe('1970-01-01T00:00:00.000Z');
  });
});

describe('heavy work', () => {
  it('runs only so much at once, for one person and for the server', async () => {
    const gate = new Gate();
    const mine = [gate.take('me')!, gate.take('me')!];
    expect(PER_PERSON).toBe(2);
    expect(gate.take('me')).toBeNull();
    let got = false;
    const waiting = gate.wait('me').then((done) => {
      got = true;
      return done;
    });
    const others = Array.from({ length: PER_SERVER - PER_PERSON }, (_, at) => gate.take(`other${at}`)!);
    expect(gate.take('new')).toBeNull();
    // Someone else's place coming free does not let me past my own two
    others[0]();
    await Promise.resolve();
    expect(got).toBe(false);
    mine[0]();
    mine[0]();
    (await waiting)();
    expect(got).toBe(true);
    mine[1]();
    others[1]();
    expect(gate.free('me')).toBe(true);
  });

  it('selects the newest generation again if the one listed vanished before opening', async () => {
    const copies = memoryCopies();
    copies.save('brick', rawTar([{ name: 'new.txt', data: '1' }]));
    const latest = jest.fn(copies.source.latest).mockResolvedValueOnce({ key: 'gone', version: 'old', savedAt: new Date() });
    const open = jest.fn(copies.source.open).mockRejectedValueOnce(new SavedCopyMissing());
    setCopySourceForTests({ latest, open });
    const read = await readCopy('brick');
    expect(read.state).toBe('ready');
    expect(latest).toHaveBeenCalledTimes(2);
    expect(open.mock.calls.map(([key]) => key)).toEqual(['gone', 'computer-saves/brick.ubc']);
  });

  it('bounds retries for missing saves and never retries an unrelated bucket error', async () => {
    const copies = memoryCopies();
    copies.save('brick', rawTar([{ name: 'new.txt', data: '1' }]));
    const open = jest.fn(copies.source.open).mockRejectedValue(new SavedCopyMissing());
    setCopySourceForTests({ latest: copies.source.latest, open });
    await expect(readCopy('brick')).rejects.toBeInstanceOf(SavedCopyMissing);
    expect(open).toHaveBeenCalledTimes(3);
    open.mockClear().mockRejectedValue(new Error('bucket unavailable'));
    await expect(readCopy('brick')).rejects.toThrow('bucket unavailable');
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('says a copy is being prepared while the reader has no free place', async () => {
    const copies = memoryCopies();
    copies.save('brick', rawTar([{ name: 'a.txt', data: '1' }]));
    setCopySourceForTests(copies.source);
    const held = [readings.take('me')!, readings.take('me')!];
    expect((await readCopy('brick', 20, 'me')).state).toBe('preparing');
    expect(copies.opened).toHaveLength(0);
    held.forEach((done) => done());
    expect((await readCopy('brick', 5000, 'me')).state).toBe('ready');
    expect(downloads.free('me')).toBe(true);
  });

  it('stops a download nobody is taking, and not one that moves', async () => {
    const pieces = () => Readable.from([Buffer.from('a'), Buffer.from('b'), Buffer.from('c')], { objectMode: false, highWaterMark: 1 });
    const left = pieces();
    untilStalled(left, 20);
    await new Promise((resolve) => left.once('error', () => undefined).once('close', resolve));
    expect(left.destroyed).toBe(true);
    const taken = pieces();
    expect(await new Response(untilStalled(taken, 1000)).text()).toBe('abc');
  });

  it('takes a ticket once', () => {
    const ticket = { botId: 'b', userId: 'u', kind: 'file' as const, path: 'a.txt' };
    const [first, second] = [mintTicket(ticket, 1000), mintTicket(ticket, 1000)];
    expect(first).not.toBe(second);
    expect([spendTicket(first, 1000), spendTicket(first, 2000), spendTicket(second, 2000)]).toEqual([true, false, true]);
  });
});

describe('a bucket that stops answering', () => {
  const copy: Copy = { key: 'computer-saves/b.ubc', version: 'v', savedAt: new Date() };
  const file = { path: 'a.txt', size: 1, mtime: 0, entry: 0 };
  /** Opening never answers (and does not listen to being given up on), or answers with a stream that says nothing. */
  function stuck(how: 'open never answers' | 'the stream goes silent') {
    const signals: AbortSignal[] = [];
    const streams: Readable[] = [];
    const source: CopySource = {
      latest: async (botId) => ({ ...copy, key: botId }),
      open: (_key, signal) => {
        signals.push(signal!);
        if (how === 'open never answers') return new Promise(() => {});
        streams.push(new Readable({ read() {} }));
        return Promise.resolve({ stream: streams[streams.length - 1], version: 'v' });
      },
    };
    setCopySourceForTests(source);
    return { signals, streams };
  }
  const ways = ['open never answers', 'the stream goes silent'] as const;

  afterEach(() => jest.useRealTimers());

  it.each(ways)('gives back the places for reading when %s', async (how) => {
    jest.useFakeTimers();
    const bucket = stuck(how);
    const reads = ['one', 'two'].map((id) => readCopy(id, 2 * READ_MAX_MS, 'me').catch((error: Error) => error.message));
    await jest.advanceTimersByTimeAsync(1000);
    expect(readings.free('me')).toBe(false);
    await jest.advanceTimersByTimeAsync(READ_MAX_MS);
    for (const read of reads) expect(await read).toEqual(expect.any(String));
    expect(readings.free('me')).toBe(true);
    expect(bucket.signals.map((signal) => signal.aborted)).toEqual([true, true]);
    expect(bucket.streams.every((stream) => stream.destroyed)).toBe(true);
  });

  it.each(ways)('gives back the places for downloads when %s', async (how) => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    for (const make of [() => fileStream('b', copy, file), () => zipStream(copy, [file], '')]) {
      const bucket = stuck(how);
      const done = downloads.take('me')!;
      const stream = make();
      stream.once('close', done);
      stream.on('error', () => undefined);
      const closed = new Promise((resolve) => stream.once('close', resolve));
      await expect(new Response(untilStalled(stream, 30)).arrayBuffer()).rejects.toThrow('stopped moving');
      await closed;
      const again = [downloads.take('me'), downloads.take('me')];
      expect(again.every(Boolean)).toBe(true);
      again.forEach((back) => back!());
      expect(bucket.signals[0].aborted).toBe(true);
      expect(bucket.streams.every((one) => one.destroyed)).toBe(true);
    }
    jest.restoreAllMocks();
  });

  it('gives up on looking the copy up when that is never answered', async () => {
    jest.useFakeTimers();
    setCopySourceForTests({ latest: () => new Promise(() => {}), open: () => new Promise(() => {}) });
    const read = readCopy('b').catch((error: Error) => error.message);
    await jest.advanceTimersByTimeAsync(STALL_MS);
    expect(await read).toBe('Looking the copy up took too long');
  });

  it('does not stop a download while the file is still being looked for in the arriving copy', async () => {
    const tar = rawTar([{ name: 'first.bin', data: randomBytes(200_000) }, { name: 'last.txt', data: 'found' }]);
    setCopySourceForTests({
      latest: async () => copy,
      open: async () => ({
        version: 'v',
        stream: Readable.from(
          (async function* () {
            const size = Math.ceil(tar.length / 16);
            for (let at = 0; at < tar.length; at += size) {
              await new Promise((resolve) => setTimeout(resolve, 40));
              yield tar.subarray(at, at + size);
            }
          })(),
          { objectMode: false },
        ),
      }),
    });
    // 16 pieces, 40 ms apart: far longer than the stall allowed, with nothing to send until the last of them
    const last = { path: 'last.txt', size: 5, mtime: 0, entry: 1 };
    expect(await new Response(untilStalled(fileStream('b', copy, last), 250)).text()).toBe('found');
    const zip = await new Response(untilStalled(zipStream(copy, [last], ''), 250)).arrayBuffer();
    expect(unzip(Buffer.from(zip))).toEqual({ 'last.txt': 'found' });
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

  it('writes no name that names a drive', async () => {
    copies.save('drive', rawTar([{ name: 'x/C:/Windows/a.txt', data: '1' }, { name: 'x/b:c.txt', data: '2' }]));
    const { copy, index } = await ready('drive');
    expect(Object.keys(unzip(await collect(zipStream(copy, filesFor(index, 'folder', 'x'), 'x')))).sort()).toEqual(['x/C_/Windows/a.txt', 'x/b_c.txt']);
    expect(Object.keys(unzip(await collect(zipStream(copy, filesFor(index, 'folder', 'x/C:'), 'x/C:')))).sort()).toEqual(['C_/Windows/a.txt']);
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
