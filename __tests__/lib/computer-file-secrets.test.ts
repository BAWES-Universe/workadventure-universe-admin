import { gzipSync } from 'node:zlib';
import { contentHoldsSecret, profileFolderOf, shownPath, textHoldsSecret } from '@/lib/computer-file-secrets';
import { rawTar } from '../helpers/computer-home';

const holds = (path: string, content: string | Buffer, pieces = 0) =>
  contentHoldsSecret(
    path,
    (async function* () {
      const data = Buffer.from(content);
      if (!pieces) return yield data;
      for (let at = 0; at < data.length; at += pieces) yield data.subarray(at, at + pieces);
    })(),
  );

// Made up, and put together here so no secret scanner takes this file for a leak
const digits = 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8s9T0';
const AWS = ['AKIA', 'IOSFODNN7EXAMPLQ'].join('');
const GITHUB = ['ghp_', digits.slice(0, 36)].join('');
const OPENAI = ['sk-', 'proj-', digits].join('');
const PRIVATE_KEY = `-----BEGIN ${'OPENSSH PRIVATE'} KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\n-----END ${'OPENSSH PRIVATE'} KEY-----\n`;

describe('paths that are never shown', () => {
  it.each([
    '.ssh/id_rsa',
    '.hermes/.env',
    '.hermes/config.yaml',
    '.config/universe-chromium/Default/Cookies',
    '.universe/relay.json',
    '.universe/jobs/abc.json',
    '.netrc',
    '.git-credentials',
    '.env',
    'project/.env',
    'project/.env.local',
    'project/.git/config',
    'a/b/.hidden/c.txt',
    'key.pem',
    'deep/er/server.PEM',
    'id_rsa',
    'keys/id_ed25519.pub',
    'cert.p12',
    'AuthKey_ABC.p8',
    'store.keystore',
    'vault.kdbx',
    'prod.env',
    'env',
    'app.env.production',
    'credentials.json',
    'application_default_credentials.json',
    'aws-credentials.csv',
    'credentials',
    'secrets.yaml',
    'client_secret_123.json',
    'my-service-account.json',
    'auth.json',
    'token.json',
    'cookies.txt',
    'cookies.json',
    'x_cookies.pkl',
    'Cookies',
    'profile/Login Data',
    'profile/Web Data',
    'profile/Local State',
    'logins.json',
    'key4.db',
    'storageState.json',
    'passwords.csv',
    'Chrome Passwords.csv',
    'my-passwords.txt',
    'telethon.session',
    'infra/terraform.tfstate',
    'secrets/openai',
    'private_keys/a.txt',
    'terraform.tfvars',
    'node_modules/x/index.js',
    'a/__pycache__/b.pyc',
  ])('%s', (path) => expect(shownPath(path)).toBe(false));

  it.each([
    '',
    '/etc/passwd',
    '//etc/passwd',
    '..',
    '../outside.txt',
    'a/../../b',
    'a/./b',
    'a//b',
    'a/',
    './a',
    '..\\..\\windows\\system32',
    'a\\..\\b',
    '\\etc',
    'C:/Windows',
    'c:\\x',
    'a\0b',
    'a\nb',
    'a\u007fb',
    'x'.repeat(1025),
  ])('refuses the way out %j', (path) => expect(shownPath(path)).toBe(false));

  it.each(['notes.md', 'shop-website/index.html', 'downloads/visa-receipt.pdf', 'src/env.ts', 'src/env.py', 'password-reset.html', 'reset_password.py', 'tokens.py', 'token_counter.js', 'auth.py', 'monkey.png', 'turkey.txt', 'cookies-recipe.md', 'environment.yml', 'slides.key.pdf', 'résumé ٢٠٢٦.docx', 'a..b/c...d'])(
    'keeps the person’s own %s',
    (path) => expect(shownPath(path)).toBe(true),
  );

  it('knows a browser profile by the file only a profile holds, wherever it was put', () => {
    expect(profileFolderOf('work/browser-data/Local State')).toBe('work/browser-data');
    expect(profileFolderOf('p/Default/Login Data')).toBe('p/Default');
    expect(profileFolderOf('ff/abc/key4.db')).toBe('ff/abc');
    expect(profileFolderOf('Local State')).toBeNull();
    expect(profileFolderOf('a/notes.md')).toBeNull();
  });
});

describe('contents that are never shown, whatever the file is called', () => {
  it.each([
    ['a private key', 'notes.txt', PRIVATE_KEY],
    ['a PuTTY key', 'x.dat', 'PuTTY-User-Key-File-3: ssh-ed25519\n'],
    ['an AWS key id', 'deploy.py', `KEY = "${AWS}"\n`],
    ['a GitHub token', 'readme.md', `use ${GITHUB} to push\n`],
    ['an OpenAI key', 'main.js', `const k = '${OPENAI}'\n`],
    ['a Slack token', 'a.txt', ['xox', 'b-1234567890-abcdefghij'].join('')],
    ['a Google key', 'a.html', ['AIza', digits.slice(0, 35)].join('')],
    ['a JSON web token', 'response.json', `{"a":"${['eyJ', 'hbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.SflKxwRJSMeKKF2QT4'].join('')}"}`],
    ['a bearer header in a script', 'run.sh', `curl -H "Authorization: Bearer ${digits}" x\n`],
    ['a login in an address', 'clone.sh', `git clone https://bot:${'s3cretPassw0rd'}@github.com/a/b\n`],
    ['a cookie file', 'saved.dat', '# Netscape HTTP Cookie File\n.example.com\tTRUE\t/\n'],
    ['cookies a driver saved', 'state-of-play.json', '{"cookies":[{"name":"sid","domain":".x.com","httpOnly": true}]}'],
    ['a password written in notes', 'notes.md', 'Site login\nPassword: Hunter2abc!\n'],
    ['a key in settings', 'config.yaml', 'model:\n  api_key: 9f8e7d6c5b4a39281706\n'],
    ['a password export', 'export.csv', 'name,url,username,password\nx,https://x,me,pw\n'],
    ['a cookie database under another name', 'data.bin', Buffer.from('SQLite format 3\0\0\0junk CREATE TABLE cookies(host TEXT)')],
    ['a .key file that is not a presentation', 'server.key', 'random bytes here'],
    ['a token in a UTF-16 file', 'out.txt', Buffer.from(`\ufefftoken ${GITHUB}\n`, 'utf16le')],
    ['another app’s password export', 'vault.csv', 'folder,login_uri,login_username,login_password\na,b,c,d\n'],
  ])('%s', async (_what, path, content) => {
    expect(await holds(path, content)).toBe(true);
    // ...also when it arrives in small pieces, across their seams
    expect(await holds(path, content, 7)).toBe(true);
  });

  it('finds a key far into a big file, across the seam of two pieces', async () => {
    const content = Buffer.concat([Buffer.alloc(3 * 65536 - 10, 'a '), Buffer.from(` ${GITHUB} `)]);
    expect(await holds('log.txt', content, 65536)).toBe(true);
  });

  it.each([
    ['code that reads a password', 'login.py', 'password = request.form["password"]\ntoken = get_token()\n'],
    ['a placeholder in a guide', 'README.md', 'Set api_key: your-key-here-123 and password: ${DB_PASS}\nsk-xxxxxxxxxxxxxxxxxxxxxxxxxxxxx\n'],
    ['an address with no login', 'a.md', 'see https://example.com:8080/path@2x.png\n'],
    ['a token count', 'usage.json', '{"total_tokens": 123456789, "max_token": 4096}'],
    ['plain notes', 'notes.md', 'Bring the passport. The secret is good flour.\n'],
    ['a Keynote presentation', 'deck.key', Buffer.from('PK\u0003\u0004 slides')],
    ['the word bearer', 'a.txt', 'the bearer of this letter may pass'],
    ['a table of people', 'people.csv', 'name,email,city\na,b@c.d,e\n'],
  ])('keeps %s', async (_what, path, content) => expect(await holds(path, content)).toBe(false));

  it('looks inside a zip’s list of names', async () => {
    const zipWith = (name: string) => {
      const head = Buffer.alloc(46);
      head.writeUInt32LE(0x02014b50, 0);
      head.writeUInt16LE(Buffer.byteLength(name), 28);
      return Buffer.concat([Buffer.from('PK\u0003\u0004'), Buffer.alloc(40), head, Buffer.from(name)]);
    };
    for (const name of ['app/.env', 'home/.ssh/id_rsa', 'x/.hermes/config.yaml', 'x/credentials.json', 'x/.npmrc', 'profile/Login Data']) {
      expect(await holds('backup.zip', zipWith(name))).toBe(true);
      expect(await holds('backup.zip', zipWith(name), 11)).toBe(true);
    }
    for (const name of ['app/.gitignore', '__MACOSX/._photo.jpg', 'app/index.js']) expect(await holds('backup.zip', zipWith(name))).toBe(false);
  });

  it('opens a tar.gz and a .gz and looks at what is in them', async () => {
    expect(await holds('backup.tar.gz', rawTar([{ name: 'app/index.js', data: 'x' }, { name: 'app/.env', data: 'A=1' }]))).toBe(true);
    expect(await holds('backup.tgz', rawTar([{ name: 'app/settings.py', data: `k="${AWS}"` }]), 100)).toBe(true);
    expect(await holds('old.log.gz', gzipSync(`token ${GITHUB}\n`))).toBe(true);
    expect(await holds('backup.tar.gz', rawTar([{ name: 'app/index.js', data: 'console.log(1)' }]))).toBe(false);
    expect(await holds('old.log.gz', gzipSync('nothing to see'))).toBe(false);
    // Not a gzip at all: nothing is found in it, and nothing hangs
    expect(await holds('broken.gz', Buffer.alloc(200_000, 1), 65536)).toBe(false);
  });

  it.each([['eyJ-'], ['sk-'], ['x://a:'], ['1//0-'], ['password=password='], ['-----BEGIN '], ['SG.'], ['bearer ']])('stays quick on a file made to slow it down (%j repeated)', (unit) => {
    const from = Date.now();
    textHoldsSecret(unit.repeat(Math.ceil(70_000 / unit.length)), 'notes.txt');
    expect(Date.now() - from).toBeLessThan(1000);
  });

  it('stays quick on a large text', () => {
    const big = 'the quick brown fox: http://example.com/a?b=c token password secret\n'.repeat(60_000);
    const from = Date.now();
    expect(textHoldsSecret(big, 'big.txt')).toBe(false);
    expect(Date.now() - from).toBeLessThan(3000);
  });
});
