/**
 * The program a Brick runs on its own computer to look at it (lib/computer-look-script), run for real here by `sh` and `python3` against a throwaway home folder.
 */
/** @jest-environment node */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { inventoryFrom, lookCommand, parseLookAnswer, type LookAsk } from '@/lib/computer-look-script';
import { HIDDEN_LINE, redactFileText } from '@/lib/computer-redact';

let home: string;
let outside: string;

interface Answer {
  items: { path: string }[];
  count: number;
  more: boolean;
  text: string;
  matches: unknown[];
}

const run = (ask: LookAsk) => parseLookAnswer(execFileSync('sh', ['-c', lookCommand(ask)], { env: { ...process.env, HOME: home }, encoding: 'utf8' })) as unknown as Answer;
const paths = (answer: Answer) => answer.items.map((item) => item.path).sort();

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), 'look-home-'));
  outside = mkdtempSync(join(tmpdir(), 'look-outside-'));
  for (const folder of ['Outputs', 'Inputs/job', '.hermes', '.universe', 'node_modules/x']) mkdirSync(join(home, folder), { recursive: true });
  writeFileSync(join(home, 'Inputs/job/My Song.mp3'), Buffer.from([73, 68, 51, 0, 1, 2]));
  writeFileSync(join(home, 'Outputs/notes.txt'), 'the tempo is 92\nplenty of reverb\n');
  writeFileSync(join(home, '.universe/relay.json'), '{"key":"cjt_secretsecret"}');
  writeFileSync(join(home, '.hermes/config.yaml'), 'api_key: reverb');
  writeFileSync(join(home, 'node_modules/x/index.js'), 'reverb');
  writeFileSync(join(outside, 'other.txt'), 'reverb outside');
  symlinkSync(join(outside, 'other.txt'), join(home, 'Outputs/away.txt'));
  symlinkSync(join(home, '.universe/relay.json'), join(home, 'Outputs/key.txt'));
  symlinkSync(outside, join(home, 'Outputs/awaydir'));
});

afterAll(() => {
  rmSync(home, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

describe('a look at the computer', () => {
  it('lists the files of the home folder, never a hidden one, a link or installed packages', () => {
    const answer = run({ verb: 'files' });
    expect(paths(answer)).toEqual(['Inputs/job/My Song.mp3', 'Outputs/notes.txt']);
    expect(answer.count).toBe(2);
    expect(answer.more).toBe(false);
  });

  it('finds a file by part of its name, whatever the case', () => {
    expect(paths(run({ verb: 'files', query: '.MP3' }))).toEqual(['Inputs/job/My Song.mp3']);
    expect(paths(run({ verb: 'files', query: "no such '; echo hi #" }))).toEqual([]);
  });

  it('reads a text file, and says a file that is not text is not', () => {
    expect(run({ verb: 'read', path: 'Outputs/notes.txt' })).toMatchObject({ text: 'the tempo is 92\nplenty of reverb\n', offset: 0, next: null });
    expect(run({ verb: 'read', path: 'Inputs/job/My Song.mp3' })).toMatchObject({ binary: true, bytes: 6 });
    expect(run({ verb: 'read', path: 'Outputs/notes.txt', offset: 4 }).text).toMatch(/^tempo/);
    expect(run({ verb: 'read', path: 'Outputs' })).toMatchObject({ folder: true });
  });

  it.each(['.universe/relay.json', '.hermes/config.yaml', '../other.txt', '/etc/passwd', 'Outputs/away.txt', 'Outputs/key.txt', 'Outputs/awaydir/other.txt', 'Outputs/../.hermes/config.yaml'])('refuses %s', (path) => {
    expect(run({ verb: 'read', path })).toEqual({ missing: true });
  });

  it('refuses to list or search a hidden or outside folder', () => {
    for (const path of ['.hermes', '..', 'Outputs/awaydir']) {
      expect(run({ verb: 'files', path })).toEqual({ missing: true });
      expect(run({ verb: 'search', query: 'reverb', path })).toEqual({ missing: true });
    }
  });

  it('searches inside the files it may read only', () => {
    expect(run({ verb: 'search', query: 'REVERB' }).matches).toEqual([{ path: 'Outputs/notes.txt', line: 2, text: 'plenty of reverb' }]);
  });

  it('says what is on the computer and how full it is', () => {
    const inventory = inventoryFrom(run({ verb: 'system' }), new Date('2026-12-23T09:00:00Z'));
    expect(inventory).toMatchObject({ homeFiles: 2, homeCounted: true, takenAt: '2026-12-23T09:00:00.000Z' });
    expect(inventory?.os).toBeTruthy();
    expect(inventory?.tools.python3).toMatch(/Python/);
  });

  it('says how long a sound plays and what exactly the file is', () => {
    // Two seconds of 8 kHz mono silence
    const header = Buffer.alloc(44);
    header.write('RIFF', 0);
    header.writeUInt32LE(36 + 32000, 4);
    header.write('WAVEfmt ', 8);
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20);
    header.writeUInt16LE(1, 22);
    header.writeUInt32LE(8000, 24);
    header.writeUInt32LE(16000, 28);
    header.writeUInt16LE(2, 32);
    header.writeUInt16LE(16, 34);
    header.write('data', 36);
    header.writeUInt32LE(32000, 40);
    writeFileSync(join(home, 'Outputs/beat.wav'), Buffer.concat([header, Buffer.alloc(32000)]));
    // 100 frames of MPEG-1 layer III at 128 kbps and 44.1 kHz: 2.6 seconds
    const frame = Buffer.alloc(417);
    frame.set([0xff, 0xfb, 0x90, 0x00]);
    writeFileSync(join(home, 'Outputs/song.mp3'), Buffer.concat(Array.from({ length: 100 }, () => frame)));
    expect(run({ verb: 'read', path: 'Outputs/beat.wav' })).toMatchObject({ binary: true, seconds: 2, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(run({ verb: 'read', path: 'Outputs/song.mp3' })).toMatchObject({ binary: true, seconds: 2.6 });
    const inventory = inventoryFrom(run({ verb: 'system' }), new Date());
    expect(inventory?.media.find((one) => one.path === 'Outputs/beat.wav')).toMatchObject({ seconds: 2, bytes: 32044 });
    rmSync(join(home, 'Outputs/beat.wav'));
    rmSync(join(home, 'Outputs/song.mp3'));
  });

  it('takes nothing from an answer it did not ask for', () => {
    expect(parseLookAnswer('hello\n')).toBeNull();
    expect(parseLookAnswer('universe-look [1]')).toBeNull();
    expect(parseLookAnswer('universe-look {broken')).toBeNull();
    expect(inventoryFrom({ os: 5 }, new Date())).toBeNull();
  });
});

describe('text read off the computer', () => {
  it.each([
    'password: hunter22',
    'API_KEY = "abcd1234efgh"',
    '"client_secret": "zzzzzzzz"',
    'Authorization: Bearer abc123def456',
    'git clone https://me:pw@example.com/x.git',
    'token=cjt_abcdefgh',
  ])('leaves out the line %s', (line) => {
    expect(redactFileText(`first\n${line}\nlast`)).toBe(`first\n${HIDDEN_LINE}\nlast`);
  });

  it('leaves a private key block out whole', () => {
    expect(redactFileText('a\n-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaA\nAAAA\n-----END OPENSSH PRIVATE KEY-----\nz')).toBe(`a\n${HIDDEN_LINE}\nz`);
  });

  it('keeps ordinary words and code', () => {
    const code = 'total=5\nmax_tokens: 4000\nReset your password on the site.\nThe secretary said: hello';
    expect(redactFileText(code)).toBe(code);
  });
});

describe('passwords and keys are taken out on the computer, before anything is cut', () => {
  const body = 'MIIBOgIBAAJBAKj34GkxFhD90vcNLYLInFEX6Ppy1tPf9Cnzj4p4WGeKLs1Pt8Qu';
  const said = (answer: Answer) => JSON.stringify(answer);
  const write = (name: string, text: string) => writeFileSync(join(home, 'Outputs', name), text);
  const matches = (query: string) => run({ verb: 'search', query, path: 'Outputs' }).matches as { line: number; text: string }[];

  afterEach(() => {
    for (const name of ['secret.txt', 'long.json', 'server.pem', 'id_rsa', 'prod.env']) rmSync(join(home, 'Outputs', name), { force: true });
  });

  it('a private key in an ordinary file: not by search, not by reading into the middle of it', () => {
    write('secret.txt', `notes\n-----BEGIN RSA PRIVATE KEY-----\n${body}\n${body}\n-----END RSA PRIVATE KEY-----\nafter\n`);
    expect(matches('MIIB')).toEqual([expect.objectContaining({ line: 3, text: HIDDEN_LINE }), expect.objectContaining({ line: 4, text: HIDDEN_LINE })]);
    const whole = run({ verb: 'read', path: 'Outputs/secret.txt' });
    expect(whole.text).toBe(`notes\n${HIDDEN_LINE}\nafter\n`);
    for (const offset of [6, 10, 30, 70]) expect(said(run({ verb: 'read', path: 'Outputs/secret.txt', offset }))).not.toContain('MIIB');
  });

  it('a long line with its clue far before the match shows none of it', () => {
    write('long.json', `{"password": "${'x'.repeat(400)}endofit"}\n`);
    expect(matches('endofit')).toEqual([expect.objectContaining({ text: HIDDEN_LINE })]);
    expect(said(run({ verb: 'read', path: 'Outputs/long.json' }))).not.toContain('xxxx');
  });

  it('a page ends where a line does, so a value is never cut off from its name', () => {
    const filler = 'a line of notes\n'.repeat(749);
    write('secret.txt', `${filler}password: hunter2hunter2\nlast\n`);
    const first = run({ verb: 'read', path: 'Outputs/secret.txt' }) as unknown as { text: string; next: number };
    const second = run({ verb: 'read', path: 'Outputs/secret.txt', offset: first.next });
    expect(first.text.endsWith('\n')).toBe(true);
    expect(first.text + second.text).toBe(`${filler}${HIDDEN_LINE}\nlast\n`);
    for (let offset = first.next - 30; offset < first.next + 30; offset += 3) expect(said(run({ verb: 'read', path: 'Outputs/secret.txt', offset }))).not.toContain('hunter');
  });

  it.each([
    'PASS=hunter2',
    'pass: hunter2',
    'pwd=hunter2',
    'passphrase: open sesame',
    'PIN: 4821',
    'DB_PASSWORD=ab1',
    'stripe sk_live_51HxAbCdEfGhIj',
    'maps AIzaSyA1234567890abcdefghijklmnopqrs',
    'git glpat-AbCdEfGhIjKlMnOp',
  ])('hides %s, on the computer and in Orbit', (line) => {
    write('secret.txt', `before\n${line}\n`);
    expect(run({ verb: 'read', path: 'Outputs/secret.txt' }).text).toBe(`before\n${HIDDEN_LINE}\n`);
    expect(redactFileText(line)).toBe(HIDDEN_LINE);
  });

  it.each(['max_tokens: 4000', 'bypass: true', 'the compass = north', 'total=5'])('leaves %s alone', (line) => {
    write('secret.txt', `${line}\n`);
    expect(run({ verb: 'read', path: 'Outputs/secret.txt' }).text).toBe(`${line}\n`);
    expect(redactFileText(line)).toBe(line);
  });

  it.each(['server.pem', 'id_rsa', 'prod.env'])('never opens %s: its name and size only', (name) => {
    write(name, 'plain looking words\n');
    const answer = run({ verb: 'read', path: `Outputs/${name}` }) as unknown as Record<string, unknown>;
    expect(answer).toMatchObject({ withheld: true, bytes: 20 });
    expect(answer.text).toBeUndefined();
    expect(answer.sha256).toBeUndefined();
    expect(matches('plain looking')).toEqual([]);
  });
});

describe('secrets a page or a line break could let through', () => {
  const read = (content: string, offset?: number) => {
    writeFileSync(join(home, 'Outputs/secret.txt'), content);
    return run({ verb: 'read', path: 'Outputs/secret.txt', offset }).text;
  };
  afterAll(() => rmSync(join(home, 'Outputs/secret.txt'), { force: true }));

  it('hides a short Basic login wherever a page starts', () => {
    const content = 'Basic dTpw\nBasic information\n';
    for (const offset of [0, 3, 6, 8]) expect(read(content, offset)).not.toContain('dTpw');
    expect(read(content)).toContain('Basic information');
    expect(redactFileText(content)).not.toContain('dTpw');
  });

  it.each([
    ['a YAML value on the next line', 'password:\n  hunter22\nname: chef\n'],
    ['a YAML block', 'api_key: |\n  hunter22\n\n  hunter33\nname: chef\n'],
    ['a JSON value on the next line', '{\n"token":\n"hunter22",\n"a": 1}\nname: chef\n'],
    ['an assignment carried on', 'PASSWORD=\\\nhunter22\nname: chef\n'],
    ['a long quoted value', 'secret = """\nhunter22\nhunter33\n"""\nname: chef\n'],
    ['a list', 'tokens_secret = [\n  "hunter22",\n]\nname: chef\n'],
    ['a value that runs on', 'password: first\n  hunter22\nname: chef\n'],
    ['a note', 'Enter this password:\nhunter22\nname: chef\n'],
    ['a flag carried on', 'login --password \\\n  hunter22\nname: chef\n'],
    ['a long quoted value that starts beside its name', 'secret = """hunter11\nhunter22\n"""\nname: chef\n'],
    ['a quoted setting over two lines', 'password: "first\nhunter22"\nname: chef\n'],
    ['a list that is not indented', '{"tokens_secret": [\n"hunter22",\n"hunter33"\n]}\nname: chef\n'],
    ['a list of items at the depth of its name', 'passwords:\n- hunter22\n- hunter33\nname: chef\n'],
    ['a nested block of logins', 'credentials:\n  user: a\n  key: hunter22\nname: chef\n'],
  ])('hides %s, in the file, a later page and a search', (_, content) => {
    for (const shown of [read(content), read(content, 12), redactFileText(content)]) expect(shown).not.toMatch(/hunter/);
    expect(read(content)).toContain('name: chef');
    expect(redactFileText(content)).toContain('name: chef');
    expect(JSON.stringify(run({ verb: 'search', query: 'hunter', path: 'Outputs' }))).not.toMatch(/"text": ?"[^"]*hunter/);
  });

  it('leaves ordinary code and settings readable', () => {
    const code = "if not token:\n    ask()\ndef login(user, password):\n    return user\nmax_tokens: 500\n  width: 2\nsize: 4\n";
    expect(read(code)).toBe(code);
    expect(redactFileText(code)).toBe(code);
  });

  it.each([
    ['a typed signature', 'function f(token: string): void {\n  go();\n}\n'],
    ['a comparison', 'if (token == other) {\n  go();\n}\n'],
    ['an apostrophe after the name', "Note on the secret: don't tell\nnext\n  go();\n"],
  ])('hides nothing after %s', (_, content) => {
    for (const shown of [read(content), redactFileText(content)]) expect(shown.split('\n').slice(1)).toEqual(content.split('\n').slice(1));
  });

  it('keeps how long a file plays with the time it was last changed', () => {
    const inventory = inventoryFrom(run({ verb: 'system' }), new Date());
    for (const one of inventory?.media ?? []) expect(one.modifiedAt).toBeGreaterThan(0);
  });
});
