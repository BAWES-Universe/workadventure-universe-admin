/**
 * The program a Brick runs on its own computer to look at it (lib/computer-look-script), run for real here by `sh` and `python3` against a throwaway home folder.
 */
/** @jest-environment node */
import { execFileSync } from 'node:child_process';
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { inventoryFrom, lookCommand, parseLookAnswer, type ClosedFile, type LookAsk } from '@/lib/computer-look-script';
import { gunzipSync } from 'node:zlib';
import { HIDDEN_LINE, redactFileText } from '@/lib/computer-redact';

let home: string;
let outside: string;

interface Answer {
  items: { path: string }[];
  count: number;
  more: boolean;
  text: string;
  matches: unknown[];
  needsYes?: boolean;
  canonical?: string;
  sha256?: string;
  closed?: ClosedFile[];
}

const look = (ask: LookAsk) => parseLookAnswer(execFileSync('sh', ['-c', lookCommand(ask)], { env: { ...process.env, HOME: home }, encoding: 'utf8' })) as unknown as Answer;
/** As a look goes once the person has said yes to every file it named: what most of these tests are about is what is shown then. */
const run = (ask: LookAsk): Answer => {
  const first = look(ask);
  if (ask.verb === 'read' && first.needsYes) return look({ ...ask, allow: [{ path: first.canonical!, sha256: first.sha256! }] });
  if (ask.verb === 'search' && first.closed?.length) return look({ ...ask, allow: first.closed });
  return first;
};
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

  it('answers about a folder tree made very deep: it stops going down, and says not everything was looked at', () => {
    mkdirSync(join(home, 'Deep', 'd/'.repeat(1100)), { recursive: true });
    writeFileSync(join(home, 'Deep/top.txt'), 'deep-marker\n');
    writeFileSync(join(home, 'Deep', 'd/'.repeat(70), 'far.txt'), 'deep-marker\n');
    try {
      const listed = run({ verb: 'files', path: 'Deep' });
      expect(paths(listed)).toEqual(['Deep/top.txt']);
      expect(listed.more).toBe(true);
      expect(run({ verb: 'search', query: 'deep-marker' }).more).toBe(true);
      expect(run({ verb: 'files', query: 'notes.txt' }).items).toHaveLength(1);
    } finally {
      execFileSync('rm', ['-rf', join(home, 'Deep')]);
    }
  });

  describe('a file with more than one name', () => {
    const made = ['.config/browser/prefs.txt', 'Outputs/prefs-copy.txt', 'Outputs/copy.txt', 'Outputs/clip.wav'];
    beforeAll(() => {
      mkdirSync(join(home, '.config/browser'), { recursive: true });
      writeFileSync(join(home, '.config/browser/prefs.txt'), 'visited=reverb.example\nprofile=default\n');
      linkSync(join(home, '.config/browser/prefs.txt'), join(home, 'Outputs/prefs-copy.txt'));
      linkSync(join(home, '.universe/relay.json'), join(home, 'Outputs/copy.txt'));
      linkSync(join(home, '.config/browser/prefs.txt'), join(home, 'Outputs/clip.wav'));
    });
    afterAll(() => made.forEach((path) => rmSync(join(home, path), { force: true })));

    it.each(['Outputs/prefs-copy.txt', 'Outputs/copy.txt', 'Outputs/clip.wav'])('is not read: %s', (path) => {
      expect(look({ verb: 'read', path })).toEqual({ missing: true });
    });

    it('is not listed, counted or searched, and the files with one name still are', () => {
      expect(paths(run({ verb: 'files' }))).toEqual(['Inputs/job/My Song.mp3', 'Outputs/notes.txt']);
      expect(run({ verb: 'search', query: 'reverb' }).matches).toEqual([{ path: 'Outputs/notes.txt', line: 2, text: 'plenty of reverb' }]);
      expect(look({ verb: 'search', query: 'key' })).toMatchObject({ matches: [], closed: [] });
      expect(inventoryFrom(run({ verb: 'system' }), new Date())).toMatchObject({ homeFiles: 2, media: [] });
    });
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
    for (const name of ['shown.txt', 'long.json', 'server.pem', 'id_rsa', 'prod.env']) rmSync(join(home, 'Outputs', name), { force: true });
  });

  it('a private key in an ordinary file: not by search, not by reading into the middle of it', () => {
    write('shown.txt', `notes\n-----BEGIN RSA PRIVATE KEY-----\n${body}\n${body}\n-----END RSA PRIVATE KEY-----\nafter\n`);
    expect(matches('MIIB')).toEqual([]);
    const whole = run({ verb: 'read', path: 'Outputs/shown.txt' });
    expect(whole.text).toBe(`notes\n${HIDDEN_LINE}\nafter\n`);
    for (const offset of [6, 10, 30, 70]) expect(said(run({ verb: 'read', path: 'Outputs/shown.txt', offset }))).not.toContain('MIIB');
  });

  it('a long line with its clue far before the match shows none of it', () => {
    write('long.json', `{"password": "${'x'.repeat(400)}endofit"}\n`);
    expect(matches('endofit')).toEqual([]);
    expect(matches('password')).toEqual([expect.objectContaining({ text: HIDDEN_LINE })]);
    expect(said(run({ verb: 'read', path: 'Outputs/long.json' }))).not.toContain('xxxx');
  });

  it('a page ends where a line does, so a value is never cut off from its name', () => {
    const filler = 'a line of notes\n'.repeat(749);
    write('shown.txt', `${filler}password: hunter2hunter2\nlast\n`);
    const first = run({ verb: 'read', path: 'Outputs/shown.txt' }) as unknown as { text: string; next: number };
    const second = run({ verb: 'read', path: 'Outputs/shown.txt', offset: first.next });
    expect(first.text.endsWith('\n')).toBe(true);
    expect(first.text + second.text).toBe(`${filler}${HIDDEN_LINE}\nlast\n`);
    for (let offset = first.next - 30; offset < first.next + 30; offset += 3) expect(said(run({ verb: 'read', path: 'Outputs/shown.txt', offset }))).not.toContain('hunter');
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
    write('shown.txt', `before\n${line}\n`);
    expect(run({ verb: 'read', path: 'Outputs/shown.txt' }).text).toBe(`before\n${HIDDEN_LINE}\n`);
    expect(redactFileText(line)).toBe(HIDDEN_LINE);
  });

  it.each(['max_tokens: 4000', 'bypass: true', 'the compass = north', 'total=5'])('leaves %s alone', (line) => {
    write('shown.txt', `${line}\n`);
    expect(run({ verb: 'read', path: 'Outputs/shown.txt' }).text).toBe(`${line}\n`);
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
    writeFileSync(join(home, 'Outputs/shown.txt'), content);
    return run({ verb: 'read', path: 'Outputs/shown.txt', offset }).text;
  };
  afterAll(() => rmSync(join(home, 'Outputs/shown.txt'), { force: true }));

  it('hides a Basic login that is not written in UTF-8, and keeps words after "Basic"', () => {
    // "u:ä" as Latin-1
    for (const shown of [read('Basic dTrk\nBasic settings\n'), redactFileText('Basic dTrk\nBasic settings\n')]) {
      expect(shown).not.toContain('dTrk');
      expect(shown).toContain('Basic settings');
    }
    expect(JSON.stringify(run({ verb: 'search', query: 'dTrk', path: 'Outputs' }))).not.toMatch(/"text": ?"[^"]*dTrk/);
  });

  it.each([
    ['one comment', 'auth:\n# registry login\ndTpw\n'],
    ['several comments', 'auth:\n\n# one\n// two\n<!-- three -->\ndTpw\n'],
    ['a comment over several lines', '"auth":\n/* the registry\n   login */\n"dTpw"\n'],
    ['a comment after the name', 'auth: // registry\n"dTpw"\n'],
    ['a comment closing on its line', 'auth:\n/* registry */ dTpw\n'],
  ])('hides a registry login with %s before it, in both filters, and asks first', (_, content) => {
    for (const shown of [read(content), redactFileText(content)]) expect(shown).not.toContain('dTpw');
    expect(look({ verb: 'read', path: 'Outputs/shown.txt' })).toMatchObject({ needsYes: true });
  });

  it('keeps the comment before a registry login readable', () => {
    expect(read('auth:\n# the registry\ndTpw\nname: chef\n')).toContain('# the registry');
  });

  it.each([
    ['named', '<textarea name="password">\ncorrect horse battery staple\n</textarea>\n<p>Welcome</p>\n'],
    ['given an id', '<textarea id="api_key">\ncorrect horse battery staple\n</textarea>\n<p>Welcome</p>\n'],
    ['never closed', '<p>Welcome</p>\n<textarea name="privateKey" rows="4">\ncorrect horse battery staple\n'],
  ])('hides all the words of a text box %s for a secret, in both filters', (_, content) => {
    for (const shown of [read(content), redactFileText(content)]) {
      expect(shown).not.toContain('correct horse');
      expect(shown).toContain('Welcome');
    }
  });

  it('keeps the words of a text box for something else', () => {
    const content = '<textarea name="message">\nsee you on friday\n</textarea>\n';
    for (const shown of [read(content), redactFileText(content)]) expect(shown).toContain('see you on friday');
  });

  it.each([
    '<dbPassword>\n<inner>orchid</inner>\n</dbPassword>\n<city>Salmiya</city>\n',
    '<DbPassword>\n  <Value>orchid</Value>\n</DbPassword>\n<city>Salmiya</city>\n',
    '<adminPassword><ns:data><part>orchid</part></ns:data></adminPassword>\n<city>Salmiya</city>\n',
    '<dbPassword><span>orchid</span></dbPassword>\n<city>Salmiya</city>\n',
  ])('hides what an element named in camel case for a secret holds, however deep: %s', (content) => {
    for (const shown of [read(content), redactFileText(content)]) {
      expect(shown).not.toContain('orchid');
      expect(shown).toContain('Salmiya');
    }
  });

  it('keeps the words of a component whose name speaks of a password, made of parts of a page', () => {
    const content = '<ResetPasswordPage>\n  <p>Check your email</p>\n</ResetPasswordPage>\n';
    for (const shown of [read(content), redactFileText(content)]) expect(shown).toContain('Check your email');
  });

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

  // In a file of that name's ending, not one named for secrets: there a word on its own is one of them, and every sentence that speaks of one is hidden
  const readAs = (name: string, content: string) => {
    writeFileSync(join(home, 'Outputs', name), content);
    const shown = run({ verb: 'read', path: `Outputs/${name}` }).text;
    rmSync(join(home, 'Outputs', name), { force: true });
    return shown;
  };

  it('leaves ordinary code and settings readable', () => {
    const code = "if not token:\n    ask()\ndef login(user, password):\n    return user\nmax_tokens: 500\n  width: 2\nsize: 4\n";
    expect(readAs('main.py', code)).toBe(code);
    expect(redactFileText(code)).toBe(code);
  });

  it.each([
    ['a typed signature', 'main.ts', 'function f(token: string): void {\n  go();\n}\n'],
    ['a comparison', 'main.ts', 'if (token == other) {\n  go();\n}\n'],
    ['an apostrophe after the name', 'plain.txt', "Note on the secret: don't tell\nnext\n  go();\n"],
  ])('hides nothing after %s', (_, name, content) => {
    for (const shown of [readAs(name, content), redactFileText(content)]) expect(shown.split('\n').slice(1)).toEqual(content.split('\n').slice(1));
  });

  it('keeps how long a file plays with the time it was last changed', () => {
    const inventory = inventoryFrom(run({ verb: 'system' }), new Date());
    for (const one of inventory?.media ?? []) expect(one.modifiedAt).toBeGreaterThan(0);
  });
});

describe('hidden lines, long lines and swapped files', () => {
  const write = (content: string) => writeFileSync(join(home, 'Outputs/shown.txt'), content);
  const read = () => run({ verb: 'read', path: 'Outputs/shown.txt' }).text;
  const found = (query: string) => run({ verb: 'search', query, path: 'Outputs' }).matches as { line: number; text: string }[];
  afterAll(() => rmSync(join(home, 'Outputs/shown.txt'), { force: true }));

  it('does not let a search confirm a guess at what a hidden line holds', () => {
    write('export DB_PASSWORD=hunter22\ntoken: "abc123def"\nhunter\n');
    for (const guess of ['=h', 'd=hunter', 'abc123', ': "a']) expect(found(guess)).toEqual([]);
    expect(found('password')).toEqual([expect.objectContaining({ line: 1, text: HIDDEN_LINE })]);
    // Nothing joined to the word for a secret can be matched either
    write('secret-hunter22 token=1\nQUJD22pw=x\n');
    for (const guess of ['secret-h', 'hunter22', 'QUJD', '22pw']) expect(found(guess)).toEqual([]);
    write('export DB_PASSWORD=hunter22\ntoken: "abc123def"\nhunter\n');
    expect(found('hunter')).toEqual([expect.objectContaining({ line: 3, text: 'hunter' })]);
  });

  it.each(['passwords: hunter22', 'secrets = hunter22', 'userPassword2: hunter22', 'Passcode: hunter22', 'pw: hunter22', 'token2=hunter22'])('hides %s', (line) => {
    write(`${line}\nnext\n`);
    expect(read()).toBe(`${HIDDEN_LINE}\nnext\n`);
    expect(redactFileText(line)).toBe(HIDDEN_LINE);
  });

  it.each([
    ['the second name on a line', 'password: "", token:\nhunter22\nname: chef\n'],
    ['a second name after a value', 'password=abc token=\nhunter22\nname: chef\n'],
    ['lines that end the Windows way', 'password:\r\n  hunter22\r\nname: chef\r\n'],
  ])('hides the next line for %s', (_, content) => {
    write(content);
    for (const shown of [read(), redactFileText(content)]) {
      expect(shown).not.toContain('hunter');
      expect(shown).toContain('name: chef');
    }
  });

  it.each(['name = input("Password: ")\nprint(name)\ndone\n', 'print("Enter the token:")\nrun()\ndone\n'])('reads on after a prompt: %s', (content) => {
    write(content);
    for (const shown of [read(), redactFileText(content)]) expect(shown.endsWith('done\n')).toBe(true);
  });

  it('hides a very large sign-in token', () => {
    write(`eyJ${'a'.repeat(5_000)}.eyJ${'b'.repeat(5_000)}.signature\nnext\n`);
    expect(read()).toBe(`${HIDDEN_LINE}\nnext\n`);
  });

  it('hides a value opened by three quotes after a quote before its name', () => {
    write('"password:"""hunter11\nhunter22\n"""\nname: chef\n');
    for (const shown of [read(), redactFileText('"password:"""hunter11\nhunter22\n"""\nname: chef\n')]) expect(shown).not.toContain('hunter');
  });

  it('keeps a key hidden that begins inside a very long line', () => {
    write(`-----BEGIN PRIVATE KEY-----${' '.repeat(1_100_000)}\nQUJDREVGR0g\n-----END PRIVATE KEY-----\nafter\n`);
    expect(read()).toBe(`[a very long line is not shown]\n${HIDDEN_LINE}\nafter\n`);
    expect(found('QUJD')).toEqual([]);
  });

  it('shows nothing after a very long line that names a secret', () => {
    write(`password:${' '.repeat(1_100_000)}\n  hunter22\nmore\n`);
    expect(read()).toBe(`[a very long line is not shown]\n${HIDDEN_LINE}\n`);
  });

  it.each([
    ['a repeated name with dashes', 'token-'.repeat(33_000)],
    ['a repeated name with underscores', 'password_'.repeat(22_000)],
    ['a repeated flag', '--token'.repeat(28_000)],
    ['a repeated token start', 'eyJ-'.repeat(50_000)],
    ['many spaces', `password:${' '.repeat(200_000)}x`],
    ['one run of letters', 'a'.repeat(200_000)],
    ['names in quotes', 'password: " " '.repeat(14_000)],
    ['names with no value', 'token='.repeat(33_000)],
    ['a key that never names itself', `-----BEGIN ${'PRIVATE KEY '.repeat(16_000)}`],
    ['a long run before a setting', `{"img":"${'a'.repeat(900_000)}","token":"x"}`],
    ['a long dashed run before a setting', `${'a-'.repeat(450_000)}password=x`],
    ['many tags that never close', '<a x='.repeat(200_000)],
    ['many tag ends before long words', `>${'a.'.repeat(100)}`.repeat(4_500)],
    ['one tag with a very long list of attributes', `<a ${'b="c" '.repeat(150_000)}`],
    ['very many closed secret tags', '<password/>'.repeat(90_000)],
    ['deeply nested secret elements', `${'<secret>'.repeat(40_000)}${'</secret>'.repeat(40_000)}`],
    ['many comments that never close', '<!--a'.repeat(150_000)],
    ['many dashes after a comment start', `<!--${'-a'.repeat(400_000)}`],
    ['many quotes that never close', '<a b="'.repeat(150_000)],
    ['one long run inside a tag', `<a ${'b'.repeat(900_000)}>`],
    ['one long name that never closes', `<${'a'.repeat(100_000)}`],
    ['one very long name that never closes', `<${'a.'.repeat(450_000)}`],
    ['many tags never closed named for a secret', '<password>x '.repeat(60_000)],
    ['many names with no value after them', '<key>password</key><x>'.repeat(30_000)],
    ['many entities', '&lt;a '.repeat(150_000)],
    ['many quoted values never closed', `<a ${'b="<c '.repeat(100_000)}`],
  ])('reads a very long line in good time: %s', (_, line) => {
    write(`${line}\n`);
    const began = Date.now();
    expect(typeof read()).toBe('string');
    expect(Date.now() - began).toBeLessThan(10_000);
  });

  it.each([
    ['one long name that never closes', `<${'a'.repeat(100_000)}`],
    ['many tags that never close', '<a x='.repeat(200_000)],
    ['many tags never closed named for a secret', '<password>x '.repeat(60_000)],
    ['many names with no value after them', '<key>password</key><x>'.repeat(30_000)],
    ['many closed secret tags', '<password/>'.repeat(90_000)],
    ['many comments that never close', '<!--a'.repeat(150_000)],
    ['many quoted values never closed', `<a ${'b="<c '.repeat(100_000)}`],
  ])('Orbit filters a very long line in good time: %s', (_, line) => {
    const began = Date.now();
    redactFileText(`${line}\n`);
    expect(Date.now() - began).toBeLessThan(10_000);
  });

  // 'hunter:22' and 'u:p' as a registry keeps them
  it.each(['{"auths":{"registry.example":{"auth":"aHVudGVyOjIy"}}}', '//registry.example/:_auth=aHVudGVyOjIy'])('hides an encoded registry login: %s', (line) => {
    writeFileSync(join(home, 'Outputs/login.json'), `${line}\nplain words\n`);
    for (const shown of [run({ verb: 'read', path: 'Outputs/login.json' }).text, redactFileText(`${line}\nplain words\n`)]) {
      expect(shown).not.toContain('aHVudGVyOjIy');
      expect(shown).toContain('plain words');
    }
    rmSync(join(home, 'Outputs/login.json'), { force: true });
  });

  // The part read whole ends at four million bytes: each of these begins before that and goes on past it
  const filler = (bytes: number) => 'a line of the log\n'.repeat(Math.ceil(bytes / 18));
  it.each([
    ['an element', '<password>\n', '</password>\n'],
    ['an element inside another', '<user><password>\n', '</password></user>\n'],
    ['a group under an id', '<entry id="db.password">\n', '</entry>\n'],
    ['an escaped element', '&lt;password&gt;\n', '&lt;/password&gt;\n'],
  ])('keeps %s hidden where it goes on past the part read whole', (_, opening, closing) => {
    const content = `${filler(3_990_000)}${opening}${filler(20_000)}hunter22\n${closing}the end\n`;
    writeFileSync(join(home, 'Outputs/large.txt'), content);
    const shown = run({ verb: 'read', path: 'Outputs/large.txt', offset: content.indexOf(opening) - 200 }).text;
    expect(shown).not.toContain('hunter22');
    expect(shown).toContain('the end');
    rmSync(join(home, 'Outputs/large.txt'), { force: true });
  });

  it.each([
    ['a list after its key', '<key>passwords</key>\n<array>\n', '</array>\n'],
    ['an element after words on its line', 'login: <password>\n', '</password>\n'],
    ['an element holding one of its own name', '<entry id="password">\n<entry>\n</entry>\n', '</entry>\n'],
    ['an element closed on the line that opens another', '<password>\n<password></password>\n', '</password>\n'],
  ])('keeps %s hidden where it goes on past the part read whole', (_, opening, closing) => {
    const content = `${filler(3_990_000)}${opening}${filler(20_000)}<string>hunter22</string>\n${closing}the end\n`;
    writeFileSync(join(home, 'Outputs/large.txt'), content);
    const shown = run({ verb: 'read', path: 'Outputs/large.txt', offset: content.indexOf(opening) - 200 }).text;
    expect(shown).not.toContain('hunter22');
    expect(shown).toContain('the end');
    rmSync(join(home, 'Outputs/large.txt'), { force: true });
  });

  it('reads a large file of many tags that never close in good time', () => {
    const names = Array.from({ length: 400 }, (_, n) => `<password${n}>`).join('\n');
    writeFileSync(join(home, 'Outputs/large.txt'), `${names}\n${filler(12_000_000)}the end\n`);
    const began = Date.now();
    run({ verb: 'read', path: 'Outputs/large.txt', offset: 11_000_000 });
    expect(Date.now() - began).toBeLessThan(14_000);
    rmSync(join(home, 'Outputs/large.txt'), { force: true });
  });

  it.each(['"auth":\n  "aHVudGVyOjIyMg=="', '"auth": "aHVudGVyOjIyMg"'])('hides a registry login kept as %j', (login) => {
    const content = `{\n${login}\n}\nplain words\n`;
    writeFileSync(join(home, 'Outputs/login.json'), content);
    for (const shown of [run({ verb: 'read', path: 'Outputs/login.json' }).text, redactFileText(content)]) {
      expect(shown).not.toContain('aHVudGVy');
      expect(shown).toContain('plain words');
    }
    rmSync(join(home, 'Outputs/login.json'), { force: true });
  });

  it.each([
    ['a key and its value', '<key>password</key>\n<string>hunter22</string>\n'],
    ['a name in words', '<name>db password</name>\n<value>hunter22</value>\n'],
    ['a key attribute', '<add key="db.password"\n value="hunter22"/>\n'],
    ['a name joined on in camel case', '<passwordHash>\nhunter22\n</passwordHash>\n'],
    ['numbered entities', '&#60;password&#62;\nhunter22\n'],
  ])('hides %s past the part read whole', (_, secret) => {
    const content = `${filler(4_010_000)}${secret}`;
    writeFileSync(join(home, 'Outputs/large.txt'), content);
    const shown = run({ verb: 'read', path: 'Outputs/large.txt', offset: content.indexOf(secret) - 100 }).text;
    expect(shown).toContain('a line of the log');
    expect(shown).not.toContain('hunter22');
    rmSync(join(home, 'Outputs/large.txt'), { force: true });
  });

  it('judges each line alone past the part of a very large file that is read whole', () => {
    writeFileSync(join(home, 'Outputs/large.txt'), `${'<module>x</module>\n'.repeat(260_000)}<password>\nhunter22\n</password>\n`);
    const end = 260_000 * '<module>x</module>\n'.length - 40;
    const shown = run({ verb: 'read', path: 'Outputs/large.txt', offset: end }).text;
    expect(shown).toContain('<module>');
    expect(shown).not.toContain('hunter22');
    rmSync(join(home, 'Outputs/large.txt'), { force: true });
  });

  it('opens no file through a folder that was swapped for a link', () => {
    const script = gunzipSync(Buffer.from(/printf %s '([^']+)'/.exec(lookCommand({ verb: 'files' }))![1], 'base64')).toString('utf8');
    const trial = `${script.slice(0, script.indexOf("verb = ask.get('verb')"))}
os.makedirs(os.path.join(HOME, 'Outputs/swap'), exist_ok=True)
open(os.path.join(HOME, 'Outputs/swap/relay.json'), 'w').write('fine')
checked = inside('Outputs/swap/relay.json')
os.close(open_inside(checked))
import shutil
shutil.rmtree(os.path.join(HOME, 'Outputs/swap'))
os.symlink(os.path.join(HOME, '.universe'), os.path.join(HOME, 'Outputs/swap'))
try:
    open_inside(checked)
    print('opened')
except OSError:
    print('refused')
print(len(list(walk(os.path.join(HOME, 'Outputs/swap'), {}))), len(list(walk(os.path.dirname(checked), {}))))
os.remove(os.path.join(HOME, 'Outputs/swap'))
`;
    const asked = Buffer.from(JSON.stringify({ verb: 'files' })).toString('base64');
    expect(execFileSync('python3', ['-I', '-', asked], { input: trial, env: { ...process.env, HOME: home }, encoding: 'utf8' }).trim()).toBe('refused\n0 0');
  });
});

describe('secrets written as markup', () => {
  const read = (content: string, offset?: number) => {
    writeFileSync(join(home, 'Outputs/settings.xml'), content);
    return run({ verb: 'read', path: 'Outputs/settings.xml', offset }).text;
  };
  afterAll(() => rmSync(join(home, 'Outputs/settings.xml'), { force: true }));

  it.each([
    ['an element', '<password>hunter22</password>\n<name>chef</name>\n'],
    ['an element over several lines', '<settings>\n  <password>\n    hunter22\n  </password>\n  <name>chef</name>\n</settings>\n'],
    ['an element with a namespace and attributes', '<wsse:Password Type="text">hunter22</wsse:Password>\n<name>chef</name>\n'],
    ['a group of logins', '<credentials>\n<user>a</user>\n<value>hunter22</value>\n</credentials>\n<name>chef</name>\n'],
    ['a tag that names it in an attribute', '<add key="password" value="hunter22"/>\n<name>chef</name>\n'],
    ['a tag over several lines', '<add key="password"\n     value="hunter22" />\n<name>chef</name>\n'],
    ['a tag that only names it on a later line', '<add\n  key="password"\n  value="hunter22" />\n<name>chef</name>\n'],
    ['a property not indented, with a child', '<property name="password">\n<value>hunter22</value>\n</property>\n<name>chef</name>\n'],
    ['a closing tag that only starts like another', '<credentials>\n<credentialsId>a</credentialsId>\n<v>hunter22</v>\n</credentials>\n<name>chef</name>\n'],
    ['a value written before its name, over lines', '<add\n value="hunter22"\n key="password"/>\n<name>chef</name>\n'],
    ['a comment between a key and its value', '<key>password</key>\n<!-- set on 3 May -->\n<string>hunter22</string>\n<name>chef</name>\n'],
    ['a sign of greater-than inside an attribute', '<add note="a>b" key="password" value="hunter22"/>\n<name>chef</name>\n'],
    ['a value on the line after its opening tag', '<key>password</key><string>\nhunter22\n</string>\n<name>chef</name>\n'],
    ['a key written as CDATA', '<key><![CDATA[password]]></key>\n<string>hunter22</string>\n<name>chef</name>\n'],
    ['a key over several lines', '<key>\npassword\n</key>\n<string>hunter22</string>\n<name>chef</name>\n'],
    ['markup written with entities', '&lt;password&gt;\nhunter22\n&lt;/password&gt;\n<name>chef</name>\n'],
    ['a name in words', '<name>db password</name>\n<value>hunter22</value>\n<name>chef</name>\n'],
    ['a password box with its value', '<input type="password" value="hunter22">\n<name>chef</name>\n'],
    ['an element inside a comment-free list', '<servers>\n<server>\n<password>\nhunter22\n</password>\n</server>\n</servers>\n<name>chef</name>\n'],
    ['a password that was commented out', '<!-- <password>hunter22</password> -->\n<name>chef</name>\n'],
    ['a commented-out tag over lines', '<!--\n<add key="password"\n  value="hunter22"/>\n-->\n<name>chef</name>\n'],
    ['an escaped sign inside the value', '<add key="password" value="hunter&lt;22"/>\n<name>chef</name>\n'],
    ['markup after a comment that never closes', 'a <!-- note\n<password>\nhunter22\n</password>\n<name>chef</name>\n'],
    ['an element never closed', '<password>hunter22\n<name>chef</name>\n'],
    ['an escaped element never closed', '&lt;password&gt;hunter22\n<name>chef</name>\n'],
    ['numbered entities', '&#60;password&#62;\nhunter22\n&#60;/password&#62;\n<name>chef</name>\n'],
    ['a sign of less-than inside an attribute', '<add note="a<b" key="password" value="hunter22"/>\n<name>chef</name>\n'],
    ['a value that is not beside its name', '<property>\n<name>db password</name>\n<description>x</description>\n<value>hunter22</value>\n</property>\n<name>chef</name>\n'],
    ['a value before its name', '<property>\n<value>\nhunter22\n</value>\n<name>db.password</name>\n</property>\n<name>chef</name>\n'],
    ['one word in a part of a page named for it', '<span id="password">\nhunter22\n</span>\n<name>chef</name>\n'],
    ['a name joined on in camel case', '<passwordHash>\nhunter22\n</passwordHash>\n<name>chef</name>\n'],
    ['a name with a letter outside English', '<pré:password>\nhunter22\n</pré:password>\n<name>chef</name>\n'],
    ['a property with its value inside', '<property name="db.password">\n  <value>hunter22</value>\n</property>\n<name>chef</name>\n'],
    ['a property that is not indented', '<property name="db.password">\nhunter22\n</property>\n<name>chef</name>\n'],
    ['a key and then its value', '<key>password</key>\n<string>hunter22</string>\n<key>x</key><string>y</string>\n<name>chef</name>\n'],
    ['a name and then its value over several lines', '<name>api_key</name>\n\n<value>\nhunter22\n</value>\n<name>chef</name>\n'],
    ['a value nested under an id', '<entry id="db.password"><value>hunter22</value></entry>\n<name>chef</name>\n'],
    ['a value nested under an id over lines', '<entry id="db.password">\n  <value>hunter22</value>\n</entry>\n<name>chef</name>\n'],
    ['a constructor argument under an id', '<bean id="password" class="java.lang.String">\n<constructor-arg value="hunter22"/>\n</bean>\n<name>chef</name>\n'],
    ['words under an id', '<string id="password">correct horse hunter22</string>\n<name>chef</name>\n'],
    ['a text attribute beside an id', '<item id="password" text="hunter22"/>\n<name>chef</name>\n'],
    ['a registry login', 'DOCKER_AUTH_CONFIG={"auths":{"registry.example":{"auth":"hunter22"}}}\n<name>chef</name>\n'],
    ['a registry login over lines', 'export DOCKER_AUTH_CONFIG=\'{\n  "auths": "hunter22"\n}\'\n<name>chef</name>\n'],
    ['a setting as two entries', 'env:\n  - name: DOCKER_AUTH_CONFIG\n    value: hunter22\n<name>chef</name>\n'],
    ['a password as two entries', 'env:\n  - name: DB_PASSWORD\n    value: hunter22\n<name>chef</name>\n'],
    ['two entries with the value first', 'env:\n  - value: hunter22\n    name: DB_PASSWORD\n<name>chef</name>\n'],
    ['two entries with a block value', '- name: DB_PASSWORD\n  value: |\n    hunter22\n<name>chef</name>\n'],
    ['two entries in JSON', '[{"name": "DB_PASSWORD",\n  "value": "hunter22"}]\n<name>chef</name>\n'],
    ['two entries on one line of JSON', '{"value": "hunter22", "name": "DB_PASSWORD"}\n<name>chef</name>\n'],
    ['a sign-in setting in capitals', 'AUTH_CONFIG=hunter22\n<name>chef</name>\n'],
    ['a value under an id on a part of a page', '<div id="password"><value>hunter22</value></div>\n<name>chef</name>\n'],
    ['markup inside a line of text', 'login: <password>hunter22</password> saved\n<name>chef</name>\n'],
  ])('hides %s, in the file, a later page and a search', (_, content) => {
    for (const shown of [read(content), read(content, 12), redactFileText(content)]) expect(shown).not.toMatch(/hunter/);
    for (const shown of [read(content), redactFileText(content)]) expect(shown).toContain('<name>chef</name>');
    expect(JSON.stringify(run({ verb: 'search', query: 'hunter', path: 'Outputs' }))).not.toMatch(/"text": ?"[^"]*hunter/);
  });

  it.each([
    ['generics named for a secret', 'const [t, set] = useState<Token | null>(null);\nList<Password> all = load();\nfunction f<T extends Token>(x: T) {}\nconst next = 1;\n'],
    ['a password box on a page', '<input type="password" name="p">\n<button>Go</button>\n</form>\n'],
    ['a tag over several lines with nothing secret', '<server\n  host="db"\n  port="5432">\n  <name>a</name>\n</server>\n'],
    ['an include of a header', '#include <pwd.h>\nint main() {\n  return 0;\n}\n'],
    ['a usage note', 'Usage: login <user> <password>\nthen wait\n  more\n'],
    ['a note about a header', 'Send your <token> in the header.\nthen wait\n'],
    ['a cast', 'const t = <Token>value;\nconst next = 1;\n'],
    ['a line that ends like a tag', 'if a <token\nthen wait\n'],
    ['a form that resets a password', '<main>\n<form action="/password/reset">\n  <p>Enter your address</p>\n</form>\n</main>\n'],
    ['a box styled for a password', '<main>\n<div class="password-box">\n  <p>words</p>\n</div>\n</main>\n'],
    ['a form named for a password', '<form name="reset-password">\n  <p>words</p>\n</form>\n'],
    ['a heading named for a key', '<main>\n<h2 id="api-key">\n  Your API key\n</h2>\n</main>\n'],
    ['a dialog named for a password', '<dialog id="password-modal">\n  <p>words here</p>\n</dialog>\n'],
    ['a code setting about signing in', 'const authConfig = {\n  provider: "github",\n};\nconst next = 1;\n'],
    ['a form field named by its id', '<main>\n<input id="password" type="password">\n</main>\n'],
    ['a folding part named for a key', '<main>\n<details id="api-key">\n  <summary>Your key</summary>\n  <p>words here</p>\n</details>\n</main>\n'],
    ['a template named for a password', '<main>\n<template id="password-form">\n  <p>words here</p>\n</template>\n</main>\n'],
    ['a drawing named for a pin', '<svg>\n<g id="pin">\n  <path d="M0 0"/>\n</g>\n</svg>\n'],
    ['a chapter about signing in', '<book>\n<chapter id="authorization">\n  <title>Signing in</title>\n</chapter>\n</book>\n'],
    ['a screen layout', '<root>\n<LinearLayout android:id="@+id/password_group">\n  <TextView android:text="@string/hint"/>\n</LinearLayout>\n</root>\n'],
    ['a card in page code', 'return (\n<Card id="api-keys">\n  <Row value={row}/>\n</Card>\n);\n'],
    ['settings written as two entries with nothing secret', 'env:\n  - name: DB_HOST\n    value: db\n'],
    ['plain markup', '<settings>\n  <host>db</host>\n  <max_tokens>500</max_tokens>\n</settings>\n'],
  ])('keeps %s readable', (_, content) => {
    for (const shown of [read(content), redactFileText(content)]) expect(shown.split('\n').slice(1)).toEqual(content.split('\n').slice(1));
  });
});

describe('what an id names, and records written as pairs', () => {
  const show = (content: string) => {
    writeFileSync(join(home, 'Outputs/pairs.txt'), content);
    const shown = run({ verb: 'read', path: 'Outputs/pairs.txt' }).text;
    rmSync(join(home, 'Outputs/pairs.txt'), { force: true });
    return [shown, redactFileText(content)];
  };
  const far = (from: number) => Array.from({ length: 12 }, (_, n) => `  a${from + n}: 1\n`).join('');

  it.each([
    ['a data element with other elements inside', '<entry id="db-password"><user>bob</user><text>hunter22</text></entry>\n'],
    ['a data element with words of its own', '<config id="api-key">hunter22 abc</config>\n'],
    ['a value that starts with an at sign', '<item id="password" value="@hunter22"/>\n'],
    ['a value in braces between quotes', '<item id="password" value="{hunter22}"/>\n'],
    ['a string in braces', '<item id="password" value={"hunter22"}/>\n'],
    ['text on a control named by a resource id', '<EditText android:id="@+id/password" android:text="hunter22"/>\n'],
    ['a record with a capital letter that holds words', '<Entry id="db-password"><Text>hunter22</Text></Entry>\n'],
    ['a key, a name and then the value', '{\n  "key": "DB_PASSWORD",\n  "name": "Database",\n  "value": "hunter22"\n}\n'],
    ['the value before a name and a key', '{\n  "value": "hunter22",\n  "name": "Database",\n  "key": "DB_PASSWORD"\n}\n'],
    ['a nested object in between', '{\n  "name": "DB_PASSWORD",\n  "meta": {\n    "a": 1\n  },\n  "value": "hunter22"\n}\n'],
    ['a nested object in between, nothing indented', '{\n"name": "DB_PASSWORD",\n"meta": {\n"a": 1\n},\n"value": "hunter22"\n}\n'],
    ['a nested object after the value', '{\n  "value": "hunter22",\n  "meta": {\n    "a": 1\n  },\n  "name": "DB_PASSWORD"\n}\n'],
    ['a blank line in between', '- name: DB_PASSWORD\n\n  value: hunter22\n'],
    ['a name of its own deeper in between', '- name: DB_PASSWORD\n  meta:\n    name: x\n  value: hunter22\n'],
    ['a deeper name, the value first', '- value: hunter22\n  meta:\n    name: x\n  name: DB_PASSWORD\n'],
    ['many lines in between', `- name: DB_PASSWORD\n${far(0)}  value: hunter22\n`],
    ['many lines in between, the value first', `- value: hunter22\n${far(0)}  name: DB_PASSWORD\n`],
    ['a string on the line after its setting', '{\n  "name": "DB_PASSWORD",\n  "value":\n  "hunter22"\n}\n'],
    ['a string two lines after its setting', '{\n  "name": "DB_PASSWORD",\n  "value":\n\n    "hunter22"\n}\n'],
    ['a record longer than it is followed', `- name: DB_PASSWORD\n${'  # aside\n'.repeat(201)}  value: hunter22\n`],
    ['a record longer than it is followed, the value first', `- value: hunter22\n${'  # aside\n'.repeat(201)}  name: DB_PASSWORD\n`],
    ['a cookie header', '{"name":"Cookie","value":"sid=hunter22"}\n'],
    ['a cookie being set', '{\n  "name": "Set-Cookie",\n  "value": "sid=hunter22"\n}\n'],
    ['a cookie after another header', '[{"name":"Accept","value":"x"},{"name":"Cookie","value":"sid=hunter22"}]\n'],
  ])('hides %s', (_, content) => {
    for (const shown of show(content)) expect(shown).not.toContain('hunter22');
  });

  it('keeps the value of a record that runs on past the part of a very large file read whole', () => {
    // The name stands far more than 200 lines before the cut at 4,000,000 bytes, its value after it
    const aside = `  # ${'a'.repeat(95)}\n`;
    const content = `${aside.repeat(38_500)}- name: DB_PASSWORD\n${aside.repeat(2_000)}  value: hunter22\nlast words\n`;
    writeFileSync(join(home, 'Outputs/long-record.txt'), content);
    // The end of the file, where the value stands
    const tail = run({ verb: 'read', path: 'Outputs/long-record.txt', offset: content.length - 600 }).text;
    expect(tail).toContain('# aaaa');
    expect(tail).not.toContain('hunter22');
    rmSync(join(home, 'Outputs/long-record.txt'), { force: true });
  }, 60_000);

  // In a file of settings, where no rule for notes hides a line after one that speaks of a password
  it.each([
    ['a nested name at the same depth', '{\n  "name": "DB_PASSWORD",\n  "meta": {"name": "display"},\n  "value": "hunter22"\n}\n'],
    ['a nested name in a list on one line', '{\n  "name": "DB_PASSWORD",\n  "tags": [{"name": "display"}],\n  "value": "hunter22"\n}\n'],
    ['a nested name between, the value first', '{\n  "value": "hunter22",\n  "meta": {"name": "display"},\n  "name": "DB_PASSWORD"\n}\n'],
    ['the second of two records on one line, its value on the next', '[{"name":"HOST","value":"db"},{"name":"PASSWORD","value":\n"hunter22"}]\n'],
    ['the second of two records on one line, its value opening there', '[{"name":"HOST","value":"db"},{"name":"PASSWORD","value": {\n"is":"hunter22"}}]\n'],
    ['a second record that starts on the line a value ends', '[{"name":"DB_PASSWORD","value":\n"x"},{"name":"API_TOKEN","value":\n"hunter22"}]\n'],
  ])('hides %s, in a file of settings, in reads and searches', (_, content) => {
    writeFileSync(join(home, 'Outputs/pairs.json'), content);
    for (const shown of [run({ verb: 'read', path: 'Outputs/pairs.json' }).text, redactFileText(content)]) expect(shown).not.toContain('hunter22');
    expect(JSON.stringify(run({ verb: 'search', query: 'hunter22', path: 'Outputs' }).matches)).not.toContain('hunter22');
    rmSync(join(home, 'Outputs/pairs.json'), { force: true });
  });

  it.each(['auth: |\n  Ym9iOmh1bnRlcjIy\n', 'auth: >-\n  Ym9iOmh1bnRlcjIy\n', '"auth": # set in May\n  Ym9iOmh1bnRlcjIy\n'])('hides a registry login on the line after %j', (content) => {
    for (const shown of show(content)) expect(shown).not.toContain('Ym9iOmh1bnRlcjIy');
  });

  it.each([
    ['the next object in a list', '{\n  "name": "password",\n  "value": "x"\n},\n{\n  "name": "user",\n  "value": "plainword"\n}\n'],
    ['the next item of a list', '- name: DB_PASSWORD\n  value: x\n- name: USER\n  value: plainword\n'],
    ['the item after one with its value first', '- value: x\n  name: DB_PASSWORD\n- name: USER\n  value: plainword\n'],
    ['the objects around it, one a line', '{"name":"user","value":"plainword"},\n{"name":"password","value":"x"},\n{"name":"host","value":"plainword"}\n'],
    ['what follows the block', 'env:\n  - name: DB_PASSWORD\n    value: x\nother:\n  value: plainword\n'],
  ])('leaves %s readable', (_, content) => {
    for (const shown of show(content)) expect(shown.split('plainword')).toHaveLength(content.split('plainword').length);
  });

  it('reads long runs of spaces, names and brackets in good time', () => {
    const space = ' '.repeat(100_000);
    const hostile = [
      `auth:${space}x`, `auth: "${space}x`, `auth: |${space}x`, `_auth${space}x`, `"name"${space}x`, `name:${space}`, `- ${space}value${space}x`, `{${space}"value"${space}x`, 'name: password\n'.repeat(5_000),
      'name: password\n{\n'.repeat(3_000), `name: password\n${'\\"'.repeat(50_000)}\\`, `name: password ${'{'.repeat(50_000)}\n`, `<entry id="password">${'<a>'.repeat(3_000)}${'</a>'.repeat(3_000)}</entry>`,
    ];
    for (const content of hostile) {
      const began = Date.now();
      for (const shown of show(`${content}\n`)) expect(typeof shown).toBe('string');
      expect(Date.now() - began).toBeLessThan(8_000);
    }
  }, 120_000);
});

describe('secrets written on one line, in records with asides, and in page words', () => {
  const show = (content: string) => {
    writeFileSync(join(home, 'Outputs/forms.txt'), content);
    const shown = run({ verb: 'read', path: 'Outputs/forms.txt' }).text;
    rmSync(join(home, 'Outputs/forms.txt'), { force: true });
    return [shown, redactFileText(content)];
  };

  it.each([
    "const a = { secretKey: 'hunter22' };",
    'passwordHash: hunter22',
    "$config['password'] = 'hunter22';",
    'os.environ["DB_PASSWORD"] = "hunter22"',
    "define('DB_PASSWORD', 'hunter22');",
    'url: redis://:hunter22@cache.local:6379',
    'ENCRYPTION_KEY=hunter22',
    'STRIPE_KEY=hunter22',
    'encryption_key: hunter22',
    'ENV DB_PASSWORD hunter22',
    'password hunter22',
    'machine api.example.com login bob password hunter22',
  ])('hides %j', (line) => {
    for (const shown of show(`${line}\nplain words\n`)) {
      expect(shown).not.toContain('hunter22');
      expect(shown).toContain('plain words');
    }
  });

  it.each(['name,url,username,password\nsite,https://a.example,bob,hunter22\nshop,https://b.example,amy,hunter23\n', '"url";"username";"password"\n"a";"bob";"hunter22"\n'])(
    'hides every line of an exported password list: %j', (content) => {
      for (const shown of show(content)) expect(shown).not.toMatch(/hunter/);
    });

  it.each([
    ['an unmatched bracket in a description', '- name: DB_PASSWORD\n  description: ends with } sometimes\n  value: hunter22\n'],
    ['an opening bracket in a comment', '- name: DB_PASSWORD\n  # was { before\n  value: hunter22\n'],
    ['a comment at the left edge', '  - name: DB_PASSWORD\n# set in May\n    value: hunter22\n'],
    ['a template line at the left edge', '  - name: DB_PASSWORD\n{{- if .Values.db }}\n    value: hunter22\n{{- end }}\n'],
    ['a list at the same indent', 'name: DB_PASSWORD\ntags:\n- one\n- two\nvalue: hunter22\n'],
    ['names with a longer key', '{\n  "ParameterKey": "DbPassword",\n  "ParameterValue": "hunter22"\n}\n'],
    ['a label and its value', '{\n  "label": "Password",\n  "value": "hunter22"\n}\n'],
    ['words in an option named for a password', '<option id="password">correct hunter22</option>\n'],
    ['words in a code block named for a password', '<pre id="password">\ncorrect hunter22\n</pre>\n'],
    ['words in a template named for a password', '<template id="password">correct hunter22</template>\n'],
    ['a written string inside a component', '<Card id="api-key"><Text>{"hunter22"}</Text></Card>\n'],
  ])('hides %s', (_, content) => {
    for (const shown of show(content)) expect(shown).not.toContain('hunter22');
  });

  it('reads a very long line beside a record in good time', () => {
    const values = `{${'"value": 1, '.repeat(20_000)}}`;
    const began = Date.now();
    for (const shown of show(`${'key: password\n'.repeat(50)}${values}\n${'"key": "x", '.repeat(15_000)}\n`)) expect(typeof shown).toBe('string');
    expect(Date.now() - began).toBeLessThan(6_000);
  }, 60_000);
});

describe('JSON is read by its structure, and a name written with escapes is the name it spells', () => {
  const said = (answer: Answer) => JSON.stringify(answer);
  const write = (name: string, text: string) => writeFileSync(join(home, 'Outputs', name), text);
  const shownAfterYes = (content: string, name = 'Outputs/records.json') => {
    write(name.slice('Outputs/'.length), content);
    try {
      return [run({ verb: 'read', path: name }).text, redactFileText(content)];
    } finally {
      rmSync(join(home, name), { force: true });
    }
  };

  it.each([
    ['a bracket inside a quoted description', '{ "name": "DB_PASSWORD", "meta": {"description": "}", "name": "display"}, "value": "hunter22" }\n'],
    ['the same over several lines', '{\n  "name": "DB_PASSWORD",\n  "meta": {\n    "description": "}",\n    "name": "display"\n  },\n  "value": "hunter22"\n}\n'],
    ['a bracket quoted on the line between the name and the value', '{\n  "name": "DB_PASSWORD",\n  "meta": {"description": "}", "name": "display"},\n  "value": "hunter22"\n}\n'],
    ['an escaped field name below the secret one', '{\n  "name": "DB_PASSWORD",\n  "v\\u0061lue": "hunter22"\n}\n'],
    ['a value indented less than its name', '{\n      "name": "DB_PASSWORD",\n  "value": "hunter22"\n}\n'],
    ['the value first, indented less', '{\n  "value": "hunter22",\n      "name": "DB_PASSWORD"\n}\n'],
    ['an escaped field name', '{ "name": "DB_PASSWORD", "v\\u0061lue": "hunter22" }\n'],
    ['an escaped field name on its own line', '{\n  "name": "DB_PASSWORD",\n      "v\\u0061lue":\n  "hunter22"\n}\n'],
    ['an escaped letter in the secret name', '{"name": "DB_P\\u0041SSWORD", "value": "hunter22"}\n'],
    ['an escaped letter in a key', '{"p\\u0061ssword": "hunter22"}\n'],
    ['an escaped key with its value below', '{\n  "p\\u0061ssword":\n\n "hunter22"\n}\n'],
    ['escaped twice over, in a string of JSON', '{"body": "{\\\\u0022p\\\\u0061ssword\\\\u0022: \\\\u0022hunter22\\\\u0022}", "p\\\\u0061ssword": "hunter22"}\n'],
    ['a list of records, with comments', '// settings\n[\n  /* one { */\n  { "key": "API_TOKEN", // }\n "value": [\n "hunter22"\n ] }\n]\n'],
  ])('hides the value: %s', (_, content) => {
    for (const shown of shownAfterYes(content)) expect(shown).not.toContain('hunter22');
  });

  it('asks before a file whose only mention is written with escapes', () => {
    for (const content of ['{"name": "DB_P\\u0041SSWORD", "value": "hunter22"}\n', '{"p\\u0061ssword": "hunter22"}\n', '"p\\x61ssword": hunter22\n']) {
      write('escaped.json', content);
      expect(look({ verb: 'read', path: 'Outputs/escaped.json' })).toMatchObject({ needsYes: true });
      expect(said(look({ verb: 'search', query: 'hunter22' }))).not.toContain('"text"');
    }
    rmSync(join(home, 'Outputs/escaped.json'), { force: true });
  });

  it.each([
    ['numbered characters in a tag name', 'Outputs/settings.xml', '<add key="p&#97;ssword" value="hunter22"/>\n'],
    ['numbered characters without their end mark, in hex', 'Outputs/settings.xml', '<setting name="p&#x61ssword">hunter22</setting>\n'],
    ['numbered characters in an element over several lines', 'Outputs/settings.xml', '<string name="db_p&#0097;ssword">\nhunter22\n</string>\n'],
    ['a letter written as a web address writes it', 'Outputs/links.md', 'https://a.example/?p%61ssword=hunter22\n'],
    ['a whole query written that way', 'Outputs/links.py', 'URL = "https://a.example/?db%5Fp%61ssword%3Dhunter22"\n'],
    ['the same inside JSON', 'Outputs/links.json', '{"p%61ssword": "hunter22"}\n'],
  ])('asks first, then hides: %s', (_, name, content) => {
    write(name.slice('Outputs/'.length), content);
    try {
      expect(look({ verb: 'read', path: name })).toMatchObject({ needsYes: true });
      for (const shown of [run({ verb: 'read', path: name }).text, redactFileText(content)]) expect(shown).not.toContain('hunter22');
    } finally {
      rmSync(join(home, name), { force: true });
    }
  });

  it.each([
    ['the closing tag in another case', '<span id="password">\norchid\n</SPAN>\n<p>after</p>\n'],
    ['an element that holds others', '<DbPassword>\n  <em>\n  orchid\n  </EM>\n</dbpassword>\n<p>after</p>\n'],
    ['the name and the value in tags of mixed case', '<Key>password</KEY>\n<String>\norchid\n</string>\n<p>after</p>\n'],
  ])('takes no notice of the case of a web page tag: %s', (_, content) => {
    for (const shown of shownAfterYes(content, 'Outputs/settings.html')) {
      expect(shown).not.toContain('orchid');
      expect(shown).toContain('<p>after</p>');
    }
  });

  it('pairs tags of another case past the part of a very large file that is read whole', () => {
    write('large.html', `${'<p>filler</p>\n'.repeat(285_000)}<password>\n${'<i>x</i>\n'.repeat(20_000)}orchid\n</PASSWORD>\n`);
    let text = '';
    for (let offset: number | null = 3_990_000; offset !== null; ) {
      const page = run({ verb: 'read', path: 'Outputs/large.html', offset }) as unknown as { text: string; next: number | null };
      text += page.text;
      offset = page.next;
    }
    expect(text).not.toContain('orchid');
    rmSync(join(home, 'Outputs/large.html'), { force: true });
  });

  it('hides an escaped name in a file that is not JSON too', () => {
    for (const shown of shownAfterYes('- name: "DB_P\\u0041SSWORD"\n  "v\\u0061lue": hunter22\n', 'Outputs/env.yaml')) expect(shown).not.toContain('hunter22');
  });

  it('leaves what is beside them readable, as written', () => {
    const content = '{\n  "title": "Caf\\u00e9 {",\n  "database": { "name": "DB_PASSWORD", "value": "hunter22" },\n  "tempo": "92",\n  "port": 5432\n}\n';
    for (const shown of shownAfterYes(content)) {
      expect(shown).not.toContain('hunter22');
      expect(shown).toContain('"title": "Caf\\u00e9 {"');
      expect(shown).toContain('"tempo": "92",');
      expect(shown).toContain('"port": 5432');
    }
  });

  it.each([
    ['a bracket that never closes', '[start\nloaded api_key: ok\nline one\nline two\n'],
    ['a bracket after the value', '[start\napi_key: ok\n{ more }\nline one\nline two\n'],
    ['a bracket after the value that never closes', '{ notes\ntoken: ok\n[ more\nline one\nline two\n'],
  ])('text that only looks like JSON hides no more than the value: %s', (_, content) => {
    for (const shown of shownAfterYes(content, 'Outputs/app.log.js')) {
      expect(shown).not.toContain(': ok');
      expect(shown).toContain('line one\nline two\n');
    }
  });

  it.each([
    ['an open bracket', '{"p\\u0061ssword": [\n"a",\n"hunter22"\n'],
    ['an open bracket inside another', '{"p\\u0061ssword": {"a": [\n1,\n"hunter22"\n'],
  ])('a value left open in JSON is hidden to where the text ends: %s', (_, content) => {
    for (const shown of shownAfterYes(content)) expect(shown).not.toContain('hunter22');
  });

  it('shows no value written beside a name past the part of a very large JSON file that is read whole', () => {
    const rows = `  "${'x'.repeat(100)}",\n`.repeat(40000);
    write('large.json', `[\n${rows}  {\n  "value": "hunter22",\n      "name": "DB_PASSWORD"\n }\n]\n`);
    let text = '';
    for (let offset: number | null = 4_000_000; offset !== null; ) {
      const page = run({ verb: 'read', path: 'Outputs/large.json', offset }) as unknown as { text: string; next: number | null };
      text += page.text;
      offset = page.next;
    }
    expect(text).not.toContain('hunter22');
    rmSync(join(home, 'Outputs/large.json'), { force: true });
  });
});

describe('a password written in plain words, in notes, is hidden after the yes', () => {
  const open = (name: string, text: string) => {
    mkdirSync(dirname(join(home, 'Plain', name)), { recursive: true });
    writeFileSync(join(home, 'Plain', name), text);
    return String(run({ verb: 'read', path: `Plain/${name}` }).text);
  };
  afterAll(() => rmSync(join(home, 'Plain'), { recursive: true, force: true }));

  it.each([
    'My password is hunter22',
    'The password in notes.txt is hunter22',
    'wifi pass - hunter22',
    'كلمة المرور: hunter22',
    'token\thunter22',
    'recovery code hunter22',
    'seed phrase: hunter22 apple river',
    'otp hunter22',
    'login: me / hunter22',
    'La contraseña es hunter22',
    'mot de passe hunter22',
  ])('hides "%s", and a search gives nothing of it', (line) => {
    expect(open('note.txt', `port 5432\n${line}\nchef Sara\n`)).toBe('port 5432\n[a line with a password or key is not shown]\nchef Sara\n');
    expect(JSON.stringify(run({ verb: 'search', query: 'hunter', path: 'Plain' }))).not.toMatch(/"text": ?"[^"]*hunter/);
  });

  it.each([
    ['under its name', 'Password\nhunter\n'],
    ['under a heading', '# Wifi passwords\n\nhome hunter one\noffice hunter two\n'],
    ['one word under a line about it', 'Wifi password for the shop\nhunter22\n'],
    ['in a table with such a column', '| who | password |\n| --- | --- |\n| me | hunter22 |\n'],
    ['in a table with tabs', 'who\tpassword\nme\thunter22\n'],
  ])('hides one written %s', (_, text) => {
    expect(open('note.md', text)).not.toContain('hunter');
  });

  it.each([
    ['passcodes', 'netflix.txt'],
    ['secrets', 'shop'],
    ['Api Keys', 'list.md'],
  ])('shows no line of a file under a folder called %s', (folder, name) => {
    expect(open(`${folder}/${name}`, 'netflix: orchid\n')).toBe('[a line with a password or key is not shown]\n');
  });

  it.each([
    ['password-reset', 'README.md', 'This page explains the reset email.\n'],
    ['token-service', 'package.json', '{ "version": "1.0.0" }\n'],
    ['password-manager', 'styles.css', 'body { margin: 0 }\n'],
  ])('keeps a file under %s readable: only the whole name of a folder closes what is in it', (folder, name, text) => {
    expect(open(`${folder}/${name}`, text)).toBe(text);
  });

  it('shows no line of a file named for passwords, however the line is written', () => {
    const hidden = '[a line with a password or key is not shown]';
    for (const name of ['passwords.txt', 'passwords', 'secrets.yaml']) {
      expect(open(name, 'the shop wifi\norchid\n\nnetflix: orchid\ncorrect horse battery staple\nab1\n')).toBe(`${hidden}\n\n${hidden}\n`);
    }
  });


  // A password may hold the signs of code, and a sentence may begin with a word a program uses
  it.each([
    ['with brackets in it', 'My password is hunter22(foo)bar\n'],
    ['ending in a semicolon', 'the password is hunter22;\n'],
    ['after "if"', 'if you forget, the password is hunter22\n'],
    ['after "for"', 'for the wifi password use hunter22\n'],
    ['after "for", ending as a call does', 'for the password use hunter22(2024)\n'],
    ['after "if", ending as a block does', 'if asked the password is hunter22(x):\n'],
    ['after "return", ending as a statement does', 'return the password = hunter22;\n'],
  ])('hides a line of notes %s', (_, text) => {
    expect(open('note.txt', text)).not.toContain('hunter22');
  });

  it.each(['passwords.txt', 'passwords.lst', 'passwords'])('hides a bare word with brackets in a file named for passwords: %s', (name) => {
    expect(open(name, 'the shop wifi\nhunter22(foo)bar\n')).not.toContain('hunter22');
  });

  it('hides a sentence about a password written inside a tag', () => {
    for (const text of ['<p>the password is hunter22</p>\n', '<the password is hunter22>\n']) expect(open('note.txt', text)).not.toContain('hunter22');
  });

  it.each([
    ['on the line after a tag that names it', '<p>Password</p>\n<p>hunter22</p>\n'],
    ['after tags that say nothing', '<p>Password</p>\n<div>\n\nhunter22\n</div>\n'],
    ['under a heading written as a tag', '<h2>Passwords</h2>\nshop wifi\nit is hunter22 there\n'],
    ['written as one word inside tags', '<b>The-password-is-hunter22</b>\n'],
    ['under a heading of several words written as a tag', '<h2>Wifi password</h2>\nhome net\nhunter22\n'],
    ['under an escaped heading of several words', '&lt;h2&gt;Wifi password&lt;/h2&gt;\nhome net\nhunter22\n'],
    ['after words in tags that end at the word', '<p>my wifi password</p>\n<p>hunter22</p>\n'],
    ['beside a tag whose name alone speaks of it', '<password-for-wifi> it is hunter22 there\n'],
    ['written in words inside a tag', '<x note="the password is hunter22">\n'],
  ])('hides a value %s, in a note', (_, text) => {
    expect(open('note.md', text)).not.toContain('hunter22');
  });

  it('hides a word on its own between tags in a file named for passwords', () => {
    expect(open('passwords.md', 'the shop wifi\n<p>hunter22</p>\n')).not.toContain('hunter22');
  });

  it('reads a long line of tags that ends in words in good time', () => {
    const began = Date.now();
    expect(open('note.txt', `${'<a b=c/>'.repeat(20_000)} the password is hunter22\n`)).not.toContain('hunter22');
    expect(Date.now() - began).toBeLessThan(8_000);
  });

  it('hides what a comment in a program says of a password', () => {
    expect(open('passwords.py', '# for the password use hunter22(2024)\nprint(1)\n')).not.toContain('hunter22');
  });

  it('keeps a program about signing in readable', () => {
    const code = 'def check(password):\n    return verify(password)\n# the password is checked above\n';
    expect(open('auth.py', code)).toBe(code);
    // Read as notes for its name, and still a program
    expect(open('login.py', 'def login(user, password):\n    return check(user, password)\n')).toBe('def login(user, password):\n    return check(user, password)\n');
  });

  it.each(['<passphraseText> correct horse battery staple </passphraseText>', '<dbPassword>correct horse battery staple</dbPassword>'])(
    'hides several words in an element named in camel case for a secret, in both filters: %s',
    (element) => {
      const text = `<settings>\n  ${element}\n  <port>5432</port>\n</settings>\n`;
      for (const shown of [open('settings.xml', text), redactFileText(text)]) {
        expect(shown).not.toContain('battery');
        expect(shown).toContain('5432');
      }
    },
  );
});

describe('a file that mentions a password is asked about first', () => {
  const put = (name: string, text: string) => {
    mkdirSync(join(home, 'Asked'), { recursive: true });
    writeFileSync(join(home, 'Asked', name), text);
    return `Asked/${name}`;
  };
  afterAll(() => rmSync(join(home, 'Asked'), { recursive: true, force: true }));

  it.each([
    ['settings.txt', 'port=5432\nThe password is on the sticky note\n'],
    ['code.js', 'const userPassword = form.value;\nconst port = 5432;\n'],
    ['notes.txt', 'port 5432\nthe API key lives in the portal\n'],
    ['passwords-of-the-shop.txt', 'port 5432\nhunter2\n'],
    ['arabic.txt', 'port 5432\nكلمة السر: قهوة\n'],
    ['capitals.txt', 'port 5432\nCONTRASEÑA hunter22\n'],
    ['old-letters.txt', 'port 5432\nPAſſWORD hunter22\n'],
    ['address.txt', 'port 5432\npostgres://shop:hunter2@localhost/db\n'],
    ['token.txt', 'port 5432\nghp_abcdefgh12345678\n'],
    ['request.json', '{"port": 5432,\n "headers": [{"name": "Cookie", "value": "sid=abcdef123456"}]}\n'],
  ])('keeps %s closed, without a word of it', (name, text) => {
    const path = put(name, text);
    const answer = look({ verb: 'read', path });
    expect(answer).toMatchObject({ needsYes: true, canonical: path, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(answer).not.toHaveProperty('text');
    const found = look({ verb: 'search', query: '5432', path: 'Asked' });
    // In a file named for passwords a search can match nothing on these lines, so it has nothing to ask about
    if (!/^(passwords|token)/.test(name)) expect(found.closed).toEqual(expect.arrayContaining([{ path, sha256: answer.sha256 }]));
    expect(found.matches).not.toEqual(expect.arrayContaining([expect.objectContaining({ path })]));
  });

  it('finds nothing by search in a file named for passwords but the word that names a secret', () => {
    const path = put('passwords.txt', 'orchid\nmy password is orchid\n');
    const asked = look({ verb: 'read', path });
    const allow = [{ path, sha256: asked.sha256! }];
    expect(look({ verb: 'search', query: 'orchid', path: 'Asked', allow }).matches).not.toEqual(expect.arrayContaining([expect.objectContaining({ path })]));
    expect(look({ verb: 'search', query: 'password', path: 'Asked', allow }).matches).toEqual(expect.arrayContaining([expect.objectContaining({ path })]));
  });

  // What makes each of these a login comes after more than is read around its first sign
  it.each([
    ['an address', `port 5432\nhttps://u:${'a'.repeat(1000)}@example.test\n`],
    ['a user option', `port 5432\ncurl --user ${'a'.repeat(1000)}:x example.test\n`],
    ['a short user option', `port 5432\ncurl -u ${'a'.repeat(1000)}:x example.test\n`],
    ['a Basic header', `port 5432\nBasic ${Buffer.from(`u:${'a'.repeat(1000)}`).toString('base64')}\n`],
    ['a registry setting', `port 5432\nauth=${Buffer.from(`u:${'a'.repeat(1000)}`).toString('base64')}\n`],
  ])('asks before reading a file with a very long login in %s', (_, content) => {
    const path = put('long.txt', content);
    const answer = look({ verb: 'read', path });
    expect(answer).toMatchObject({ needsYes: true });
    expect(answer).not.toHaveProperty('text');
  });

  it('asks nothing about long addresses that carry no login', () => {
    const path = put('links.txt', `see https://example.test/${'a'.repeat(1000)}\nand https://example.test/b?x=1 then more words\n`);
    expect(look({ verb: 'read', path })).not.toHaveProperty('needsYes');
  });

  it('reads it after the yes, still without the password lines, and asks again once it changed', () => {
    const path = put('shop.txt', 'port=5432\nPASSWORD=hunter2\n');
    const asked = look({ verb: 'read', path });
    const allow = [{ path, sha256: asked.sha256! }];
    const read = look({ verb: 'read', path, allow });
    expect(read.text).toBe(`port=5432\n${HIDDEN_LINE}\n`);
    expect(read.sha256).toBe(asked.sha256);
    expect(look({ verb: 'search', query: '5432', path: 'Asked', allow }).matches).toEqual(expect.arrayContaining([{ path, line: 1, text: 'port=5432' }]));

    put('shop.txt', 'port=5433\nPASSWORD=hunter3\n');
    const again = look({ verb: 'read', path, allow });
    expect(again).toMatchObject({ needsYes: true });
    expect(again.sha256).not.toBe(asked.sha256);
    expect(again).not.toHaveProperty('text');
  });

  it('opens only the file the yes named, not another with the same words', () => {
    const first = put('one.txt', 'password: see the safe\nalpha\n');
    const second = put('two.txt', 'password: see the safe\nalpha\n');
    const asked = look({ verb: 'read', path: first });
    expect(look({ verb: 'read', path: second, allow: [{ path: first, sha256: asked.sha256! }] })).toMatchObject({ needsYes: true });
  });

  it('does not name a closed file for words only its hidden lines hold', () => {
    put('hidden.txt', 'PASSWORD=zebracorn42\nport 80\n');
    expect(look({ verb: 'search', query: 'zebracorn42', path: 'Asked' })).toMatchObject({ matches: [], closed: [] });
  });

  it('asks about a mention far into a very large file, across the pieces it is read in', () => {
    const path = put('big.log', `${'all quiet here\n'.repeat(60_000)}${'x'.repeat(1_048_576 - 15 * 60_000 - 4)}password\n`);
    expect(look({ verb: 'read', path })).toMatchObject({ needsYes: true });
  });

  it('asks about a capital outside English that the pieces of a large file cut in two', () => {
    // The two bytes of the Ñ fall one on each side of the first MiB
    const path = put('cut.log', `${'x'.repeat(1_048_576 - 10)} CONTRASEÑA\n`);
    expect(look({ verb: 'read', path })).toMatchObject({ needsYes: true });
  });

  it('reads a file that mentions none, and a harmless word that only holds the letters', () => {
    const path = put('plain.txt', 'port 5432\nthe spinning compass passed the keyboard\n');
    expect(look({ verb: 'read', path })).toMatchObject({ text: 'port 5432\nthe spinning compass passed the keyboard\n' });
  });
});
