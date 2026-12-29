import { gzipSync } from 'node:zlib';
import { contentHoldsSecret, profileFolderOf, shownPath, textHoldsSecret } from '@/lib/computer-file-secrets';
import { randomBytes } from 'node:crypto';
import { PassThrough, Readable } from 'node:stream';
import { ZipStream } from '@/lib/zip-stream';
import { collect, plainTar, rawTar, zipOf } from '../helpers/computer-home';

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

describe('paths that are left out', () => {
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

describe('contents that are left out, whatever the file is called', () => {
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
    ['a cookie file written without the browser’s name', 'jar.dat', '# HTTP Cookie File\n.example.com\tTRUE\t/\n'],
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
    ['a Keynote presentation', 'deck.key', zipOf({ 'Index/Document.iwa': 'slides' })],
    ['a guide that talks about passwords', 'guide.md', 'Password: required\nThe password is incorrect? Reset it.\nYour password is kept in the vault.\nPassword: <your password>\npassword: str\nكلمة المرور مطلوبة\nكلمة المرور هي أساس الأمان في كل مكان\n'],
    ['code with screen words and field names', 'form.tsx', 'const t = { password: "Password", token: "csrf_token", secret: "Enter your secret" };\n<input type="password" autoComplete="current-password">\nif (password === confirm) {}\n'],
    ['words of an app’s screens', 'es.json', '{"password": "Contraseña"}'],
    ['the word bearer', 'a.txt', 'the bearer of this letter may pass'],
    ['a table of people', 'people.csv', 'name,email,city\na,b@c.d,e\n'],
    ['where a password is reset', 'guide.md', 'Forgot password: https://shop.test/reset\nReset password: www.shop.test/account\n'],
    ['the word as its own value', 'guide.md', 'password: Password\nPASSWORD: password\n'],
    ['what a sentence says of a password', 'guide.md', 'The password is important. The password is confidential.\nكلمة المرور هي مهمة.\n'],
    ['other kinds of pass', 'trip.md', 'Boarding pass: attached\nDay pass: adults\nTests\npass: true\n- pass: 1500\nlow_pass: 3000\n'],
    ['marks and results after a short label', 'marks.md', 'Pass: Grade C or above\n- pass: succeeded\n- **Pass:** Grade C or above\nPass: **Merit** and higher\nPass: failed.\npass: Skipped\nFinal pass: waiting for review\n'],
    ['links to where a password is reset, with an ordinary query or fragment', 'guide.md', 'Forgot password: https://site.test/forgot?lang=en\nReset password: https://site.test/help#reset\npassword: www.site.test/account?lang=en&step=2\nThe password is https://site.test/help#reset.\n'],
    ['the same in settings', 'app.json', '{"password": "https://site.test/forgot?lang=en&step=2"}'],
    ['password fields named in scripts', 'form.py', 'fields = {"password": "password", "new_password": "required"}\nRESET_PASSWORD = "reset"\nif password == "":\n    pass\n'],
    ['a shell script that asks for one', 'ask.sh', 'PASSWORD=$1\nPASSWORD="$(cat "$FILE")"\nread -rs -p "Password: " PASSWORD\nASK_PASSWORD=always\nPASSWORD=changeme\n'],
  ])('keeps %s', async (_what, path, content) => expect(await holds(path, content)).toBe(false));

  it.each([
    ['a password with no digit', 'notes.md', 'Login\nPassword: correcthorse\n'],
    ['one in bold', 'notes.md', '**Password:** sunflower\n'],
    ['one said in a sentence', 'notes.txt', 'The password is Sunshine.\n'],
    ['one said about something', 'todo', 'the password for the office wifi is bluewhale\n'],
    ['one at the very end', 'a.txt', 'pwd = letmein'],
    ['one in Arabic with a colon', 'notes.md', 'كلمة المرور: زهرةالربيع\n'],
    ['one said in Arabic', 'ملاحظات.txt', 'كلمة السر للواي فاي هي bluewhale\n'],
    ['one in Arabic, in UTF-16', 'out.txt', Buffer.from('\ufeffكلمة المرور: sunflower\n', 'utf16le')],
    ['one in settings', 'app.yaml', 'db:\n  password: correcthorse\n'],
    ['one in a notebook’s code, its quotes escaped', 'work.ipynb', JSON.stringify({ cells: [{ source: ['password = "Hunter2abc"\n'] }] })],
    ['a key in a notebook’s code', 'work.ipynb', JSON.stringify({ cells: [{ source: ["client(api_key='9f8e7d6c5b4a3928')\n", 'config["client_secret"] = "s3cr3tv4lue99"'] }] })],
    ['a plain word in a notebook’s code', 'work.ipynb', JSON.stringify({ cells: [{ source: ['DB_PASSWORD = "correcthorse"'] }] })],
    ['a short label', 'notes.md', 'WiFi\nPass: sunflower\n'],
    ['a short label in a list', 'notes.txt', '- **Pass:** sunflower\n'],
    ['a short label after what it opens', 'notes.txt', 'the wifi pass: bluewhale'],
    ['a short label after a user', 'notes.txt', 'user: sara pass: bluewhale\n'],
    ['a short label with more on its line', 'notes.txt', 'the wifi pass: bluewhale for guests\n'],
    ['a short label with more on its line, under a sign-in', 'notes.md', 'Username: sara\nPass: sunflower until Friday\n'],
    ['a short label with a note in brackets', 'notes.md', 'Pass: sunflower (guests)\n'],
    ['a short label with a digit and more on its line', 'notes.md', 'Pass: sunflower7 until Friday\n'],
    ['a reset link that carries a token', 'guide.md', 'Reset password: https://host.test/reset?token=abcd1234efgh5678\n'],
    ['a link that carries a token after its #', 'guide.md', 'password: www.host.test/reset#abcd1234efgh5678\n'],
    ['a short label under an address of email', 'notes.txt', 'sara@gmail.com\nPass: sunflower until Friday\n'],
    ['a short label under a named mail service', 'notes.txt', 'Gmail: sara@gmail.com\nPass: sunflower for now\n'],
    ['a short label under an Arabic heading', 'notes.md', 'واي فاي المكتب\nPass: sunflower للضيوف\n'],
    ['a short label under a service’s name', 'notes.md', 'Netflix\nPass: sunflower for the family\n'],
    ['a link whose token is letters only', 'guide.md', 'Reset password: https://host.test/reset?token=qwertyuiopasdfgh\n'],
    ['a link with a password in its query', 'guide.md', 'password: https://host.test/in?user=sara&pass=sunflower\n'],
    ['a link whose token follows a comma', 'guide.md', 'password: https://host.test/r?tags=a,b&t=abcd1234efgh\n'],
    ['a link whose token comes far along', 'guide.md', `Reset password: https://host.test/${'help/'.repeat(60)}?t=abcd1234efgh5678\n`],
    ['a link whose token comes far along, in settings', 'app.json', `{"password": "https://host.test/${'help/'.repeat(60)}?t=abcd1234efgh5678"}`],
    ['a link too long to judge', 'guide.md', `password: https://host.test/${'a'.repeat(2100)}\n`],
    ['a quoted password holding a quote', 'db.py', 'password = "Hunter2\\"abc"\n'],
    ['a quoted password holding a quote near its start', 'db.py', 'password = "Hu\\"nter2abc"\n'],
    ['a quoted password holding a quote, then a space', 'db.py', 'password = "Hunter2\\"abc def"\n'],
    ['a plain word in a shell script', 'run.sh', 'export DB_PASSWORD=correcthorse\n'],
    ['a plain word quoted in a shell script', 'run.sh', "MYSQL_ROOT_PASSWORD='sunflower'\n"],
    ['a plain word in Python', 'db.py', 'DB_PASSWORD = "correcthorse"\n'],
    ['a plain word set by key', 'db.py', 'os.environ["DB_PASSWORD"] = "sunflower"\n'],
    ['a label with an ordinary word, unlike a sentence', 'notes.md', 'Password: Important\n'],
    ['a login in a password’s address', 'notes.md', 'password: https://sara:letmeinpls@host.test/\n'],
    ['a quoted password in code', 'db.py', 'PASSWORD = "Hunter2abc"\n'],
    ['one with a type', 'db.ts', "const password: string = 'sup3rSecretValue';\n"],
    ['a quoted key in code', 'client.js', 'const client = new Client({ apiKey: "9f8e7d6c5b4a3928" });\n'],
    ['one in a map', 'config.php', "<?php return ['password' => 'Tr0ub4dor&3'];\n"],
    ['one set by key', 'settings.py', 'config["client_secret"] = "s3cr3tv4lue99"\n'],
    ['one compared in code', 'check.go', 'if pwd == "Hunter2abc" {\n'],
    ['a quoted access key in code', 'aws.py', 'aws_secret_access_key = "wJalrXUtnF3MI/K7MDENG"\n'],
    ['one in UTF-16, high byte first', 'out.txt', Buffer.from('\ufeffPassword: sunflower\n', 'utf16le').swap16()],
  ])('leaves out %s', async (_what, path, content) => {
    expect(await holds(path, content)).toBe(true);
    expect(await holds(path, content, 7)).toBe(true);
  });

  // After a password's label a link is listed only when it is clearly harmless
  const link = (rest: string) => `https://host.test${rest}`;
  it.each([
    ['a password in the query', '/in?user=sara&password=sunflower'],
    ['a PIN', '/in?pin=482913'],
    ['a short code', '/in?code=Ab3x9Q'],
    ['a reset path that is a token', '/reset/MQ/c8abcd-1234efgh5678ijkl'],
    ...['pass', 'passwd', 'passcode', 'passphrase', 'pwd', 'otp', 'token', 'key', 'secret'].map((key) => [`a ${key} of any value`, `/in?${key}=a`]),
    ['a key nobody listed', '/in?lang=en&u=sara'],
    ['a long value under a harmless key', '/in?page=correcthorsebattery'],
    ['a harmless key beside an escaped one', '/in?lang=en\\u0026password=sunflower'],
    ['a value written in the path', '/in&password=sunflower'],
    ['a fragment that is not a word', '/help#Sunflower7'],
    ['a fragment that is a word of its own', '/forgot#sunflower'],
    ['a code as its path', '/Ab3x9Q'],
    ['a number in its path', '/reset/482913'],
    ['a short token in its path', '/r/1a2b3c4d'],
    ['a word under a page', '/forgot?page=hunter2'],
    ['a word under a language', '/forgot?lang=sunflower'],
    ['a fragment that carries a query', '/#/in?password=sunflower'],
  ])('leaves out a password’s link with %s', async (_what, rest) => {
    for (const [path, content] of [
      ['guide.md', `password: ${link(rest)}\n`],
      ['app.json', JSON.stringify({ password: link(rest) })],
    ]) {
      expect(await holds(path, content)).toBe(true);
      expect(await holds(path, content, 7)).toBe(true);
    }
  });

  it.each([
    ['a login with no password', 'guide.md', 'password: https://sara@host.test/forgot\n'],
    ['a login, in settings', 'app.json', '{"password": "https://sara@host.test/forgot"}'],
    ['an address that is not a web one', 'app.json', '{"password": "ftp://host.test/in?password=sunflower"}'],
    ['escaped slashes', 'app.json', '{"password": "https:\\/\\/host.test\\/in?password=sunflower"}'],
    ['a link in angle brackets', 'guide.md', 'password: <https://host.test/in?password=sunflower>\n'],
    ['a markdown link', 'guide.md', 'password: [sign in](https://host.test/in?pin=482913)\n'],
    ['a link in program code', 'db.py', 'PASSWORD = "https://host.test/in?user=sara&password=sunflower"\n'],
    ['a long link in program code', 'db.ts', `const password = 'https://host.test/${'help/'.repeat(60)}?pin=482913';\n`],
  ])('leaves out a password’s link: %s', async (_what, path, content) => {
    expect(await holds(path, content)).toBe(true);
    expect(await holds(path, content, 7)).toBe(true);
  });

  it.each([
    ['a language and a step', 'guide.md', `password: ${link('/forgot?lang=en&step=2')}\n`],
    ['a plain anchor', 'guide.md', `password: ${link('/help#reset')}\n`],
    ['a plain path', 'guide.md', `password: ${link('/forgot')}\n`],
    ['a locale and plain words in its path', 'guide.md', `password: ${link('/es-419/account/forgot_password/')}\n`],
    ['nothing but punctuation after it on its line', 'guide.md', `| Forgot password: ${link('/forgot')} |\nthen choose a new one\n`],
    ['a language and a step, in settings', 'app.json', JSON.stringify({ password: link('/forgot?lang=en&step=2') })],
    ['a plain anchor, in settings', 'app.json', JSON.stringify({ password: link('/#reset') })],
    ['a plain path, in settings', 'app.json', '{"password": "https:\\/\\/host.test\\/forgot"}'],
    ['a markdown link', 'guide.md', `Forgot password: [reset it](${link('/forgot?lang=en&amp;step=2')}).\n`],
    ['a plain link in program code', 'routes.ts', `const routes = { password: '${link('/forgot')}', page: 1 };\n`],
    ['a link with no password label', 'guide.md', `Sign up: ${link('/join?code=Ab3x9Q&ref=sara')}\n`],
  ])('keeps a link with %s', async (_what, path, content) => {
    expect(await holds(path, content)).toBe(false);
    expect(await holds(path, content, 7)).toBe(false);
  });

  it.each([
    ['after a comma', 'guide.md', `Password: ${link('/forgot')}, sunflower7\n`],
    ['after a space, a word alone', 'guide.md', `Password: ${link('/forgot')} sunflower\n`],
    ['after a link in angle brackets', 'guide.md', `Password: <${link('/forgot')}> sunflower7\n`],
    ['in a table', 'guide.md', `| password: ${link('/help#reset')} | sunflower7 |\n`],
    ['in settings', 'app.yaml', `password: "${link('/forgot')}" # sunflower7\n`],
    ['in a list in JSON', 'app.json', `{"password": "${link('/forgot')}", "sunflower7": 1}`],
    ['after a sentence’s link', 'notes.txt', `The password is ${link('/help')} or sunflower7\n`],
  ])('leaves out a password written after a harmless link, %s', async (_what, path, content) => {
    expect(await holds(path, content)).toBe(true);
    expect(await holds(path, content, 7)).toBe(true);
  });

  it.each([
    ['an element of XML', 'settings.xml', '<server><password>Hunter2xyz</password></server>\n'],
    ['an element with a prefix, an attribute and CDATA', 'a.config', '<db:Password kind="plain"><![CDATA[sunflower]]></db:Password>\n'],
    ['the value of a password input', 'login.html', '<input name="p" type="password" value="Hunter2xyz">\n'],
    ['an input with its value first', 'form.html', "<input value='sunflower' data-on=\"a > b\"\n  type=password />\n"],
    ['a JSON value in a list', 'users.json', '{"password": ["Hunter2xyz"]}'],
    ['a later value in a list', 'seed.json', '{"passwords": ["required", "Hunter2xyz"]}'],
    ['a JSON value on the next line', 'users.json', '{\n  "db_password":\n    "Hunter2xyz"\n}\n'],
    ['a link with a PIN on the next line', 'users.json', `{\n  "password":\n    "${link('/in?pin=482913')}"\n}\n`],
    ['a Python f-string', 'db.py', 'password = f"Hunter2{year}"\n'],
    ['a Python f-string with a type', 'db.py', "DB_PASSWORD: str = f'sunflower-{env}'\n"],
    ['a Python raw string', 'db.py', 'password = r"Hunter2xyz"\n'],
    ['a Python f-string in three quotes', 'db.py', 'password = f"""Hunter2xyz"""\n'],
    ['a table with a column of passwords alone', 'wifi.csv', 'network,password\nhome,sunflower\n'],
    ['a table with one column', 'list.csv', 'Password\nsunflower\n'],
    ['a table with a named column of passwords', 'hosts.tsv', 'host\t"DB Password"\tport\n'],
    ['a table of one line with no end', 'h.csv', 'host,db_password'],
  ])('leaves out %s', async (_what, path, content) => {
    expect(await holds(path, content)).toBe(true);
    expect(await holds(path, content, 7)).toBe(true);
  });

  it.each([
    ['elements with no password written', 'settings.xml', '<password></password>\n<password>${env.DB_PASSWORD}</password>\n<password>{{ pw }}</password>\n<password-policy>strong1</password-policy>\n'],
    ['inputs with no password written', 'login.html', '<input type="password" value="">\n<input type="password" placeholder="Password1" :value="form.pass2">\n<input type="text" value="Hunter2xyz">\n<input type="password" value={password1}>\n'],
    ['what an app says about a password, in a list', 'errors.json', '{"password": ["This field is required.", "required"]}'],
    ['a screen’s word on the next line', 'es.json', '{\n  "password":\n    "Contraseña"\n}\n'],
    ['a form’s rules in a list', 'form.ts', "const form = { password: ['', Validators.required] };\n"],
    ['f-strings that only fill in', 'db.py', 'password = f"{os.environ[\'DB_PASSWORD\']}"\npwd = f"{user}:{secrets.token_hex(16)}"\n'],
    ['a table that is about passwords and holds none', 'pages.csv', 'page,password_required,password_policy\n/a,yes,strong\n'],
  ])('keeps %s', async (_what, path, content) => {
    expect(await holds(path, content)).toBe(false);
    expect(await holds(path, content, 7)).toBe(false);
  });

  it('reads the text of a Word file as notes, a word split into runs read whole', async () => {
    const run = (text: string) => `<w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">${text}</w:t></w:r>`;
    const word = (...paragraphs: string[]) => zipOf({ '[Content_Types].xml': '<Types/>', 'word/document.xml': `<?xml version="1.0"?><w:document><w:body>${paragraphs.map((p) => `<w:p>${p}</w:p>`).join('')}</w:body></w:document>` });
    for (const held of [
      word(run('Password: ') + run('sun') + run('flower')),
      word(run('Wifi'), run('The password is Sunshine.')),
      word(run('Pass: ') + run('sunflower')),
      word(run('كلمة المرور: ') + run('زهرةالربيع')),
      word(run('password: &quot;correcthorse&quot;')),
      word(run('x '.repeat(100_000)), run('Password: sunflower')),
    ]) {
      expect(await holds('Plan.docx', held)).toBe(true);
      expect(await holds('backup.zip', zipOf({ 'Plan.docx': held }))).toBe(true);
    }
    expect(await holds('Plan.docx', word(run('The password is important.'), run('Password: ') + run('required')))).toBe(false);
    const table = '<w:tbl><w:tr><w:tc><w:p>' + run('Password:') + '</w:p></w:tc><w:tc><w:p>' + run('sunflower') + '</w:p></w:tc></w:tr></w:tbl>';
    expect(await holds('table.docx', zipOf({ 'word/document.xml': table }))).toBe(true);
  });

  it.each([
    ['one big file', () => ['big.txt', Buffer.alloc(8 * 1024 * 1024, 'a ')] as const],
    ['one big file in a zip', () => ['big.zip', zipOf({ 'a.txt': Buffer.alloc(8 * 1024 * 1024, randomBytes(3000).toString('base64')) }, 'stored')] as const],
    ['a Word file', () => ['big.docx', zipOf({ 'word/document.xml': Buffer.alloc(4 * 1024 * 1024, `<w:p><w:r><w:t>${randomBytes(3000).toString('hex')}</w:t></w:r></w:p>`) }, 'stored')] as const],
    ['many small files in a zip', () => ['many.zip', zipOf(Object.fromEntries(Array.from({ length: 4000 }, (_, at) => [`f${at}.txt`, 'words'])), 'stored')] as const],
  ])('lets the server get on with other work while it looks through %s', async (_what, made) => {
    const [name, content] = made();
    let turns = 0;
    let looking = true;
    const turn = () => {
      turns++;
      if (looking) setImmediate(turn);
    };
    setImmediate(turn);
    try {
      expect(await holds(name, content)).toBe(false);
    } finally {
      looking = false;
    }
    // One turn or more for each 64 KB looked at
    expect(turns).toBeGreaterThanOrEqual(30);
  });

  it('does not take a word cut by the edge of a piece for a password', async () => {
    for (let size = 1; size < 24; size++) {
      expect(await holds('guide.md', 'the password is required by the form\n', size)).toBe(false);
      expect(await holds('marks.md', 'Pass: Grade C or above\n- pass: succeeded\n', size)).toBe(false);
    }
  });

  it('looks inside a zip, at names and at what each file holds', async () => {
    for (const name of ['app/.env', 'home/.ssh/id_rsa', 'x/.hermes/config.yaml', 'x/credentials.json', 'x/.npmrc', 'profile/Login Data']) {
      expect(await holds('backup.zip', zipOf({ [name]: 'x' }))).toBe(true);
      expect(await holds('backup.zip', zipOf({ [name]: 'x' }), 11)).toBe(true);
    }
    for (const method of ['deflated', 'stored'] as const) {
      expect(await holds('backup.zip', zipOf({ 'a.txt': 'fine', 'app/settings.py': `k="${AWS}"` }, method))).toBe(true);
      expect(await holds('backup.zip', zipOf({ 'app/notes.md': 'password: correcthorse' }, method))).toBe(true);
      expect(await holds('backup.zip', zipOf({ 'app/.gitignore': 'x', '__MACOSX/._photo.jpg': 'x', 'app/index.js': 'x', 'empty/': '' }, method), 700)).toBe(false);
    }
    // A zip written as it streams (sizes after each file), as this server's own folder downloads are
    const sink = new PassThrough();
    const written = collect(sink);
    const writer = new ZipStream(sink);
    for (const name of ['a.txt', 'b.bin']) await writer.add(name, 200_000, 0, Readable.from([randomBytes(200_000)]));
    await writer.finish();
    expect(await holds('made.zip', await written, 9000)).toBe(false);
    // ...and a big packed file of plain work is opened to the end
    expect(await holds('big.tar.gz', rawTar([{ name: 'a.bin', data: randomBytes(3_000_000) }, { name: 'b.txt', data: 'words' }]), 65536)).toBe(false);
    expect(await holds('big.tar.gz', rawTar([{ name: 'a.bin', data: randomBytes(3_000_000) }, { name: 'b.txt', data: AWS }]), 65536)).toBe(true);
    // ...and at what is packed inside what is packed
    expect(await holds('outer.zip', zipOf({ 'inner.zip': zipOf({ 'a.py': `k="${AWS}"` }) }))).toBe(true);
    expect(await holds('outer.zip', zipOf({ 'inner.tar.gz': rawTar([{ name: 'app/.env', data: 'A=1' }]) }))).toBe(true);
    expect(await holds('outer.zip', zipOf({ 'inner.zip': zipOf({ 'a.py': 'x = 1' }) }))).toBe(false);
  });

  it('leaves out a zip it cannot check', async () => {
    const whole = zipOf({ 'a.txt': 'fine words' });
    expect(await holds('ok.zip', whole)).toBe(false);
    // Cut short, not a zip at all, bytes before or between what its directory names
    expect(await holds('cut.zip', whole.subarray(0, whole.length - 5))).toBe(true);
    expect(await holds('fake.zip', 'not a zip')).toBe(true);
    expect(await holds('front.zip', Buffer.concat([Buffer.from('MZ self extracting'), whole]))).toBe(true);
    expect(await holds('two.zip', Buffer.concat([zipOf({ 'hidden.txt': 'x' }), whole]))).toBe(true);
    // Locked with a password, or packed some other way
    const directory = whole.indexOf('PK\u0001\u0002');
    const locked = Buffer.from(whole);
    locked.writeUInt16LE(locked.readUInt16LE(directory + 8) | 1, directory + 8);
    expect(await holds('locked.zip', locked)).toBe(true);
    const other = Buffer.from(whole);
    other.writeUInt16LE(99, directory + 10);
    expect(await holds('other.zip', other)).toBe(true);
    // It says it is smaller than it is, or swells too far
    const lying = Buffer.from(whole);
    lying.writeUInt32LE(3, directory + 24);
    expect(await holds('lying.zip', lying)).toBe(true);
    expect(await holds('bomb.zip', zipOf({ 'zeros.bin': Buffer.alloc(20 * 1024 * 1024) }))).toBe(true);
  });

  it('knows a packed file by its first bytes, whatever it is called', async () => {
    const tar = plainTar([{ name: 'app/index.js', data: 'x' }, { name: 'app/.env', data: 'A=1' }]);
    const zip = zipOf({ 'app/settings.py': `k="${AWS}"` });
    const gz = gzipSync(`token ${GITHUB}\n`);
    for (const name of ['photo.jpg', 'notes.md', 'data', 'backup.tar']) {
      for (const packed of [tar, zip, gz, gzipSync(tar), gzipSync(zip)]) expect(await holds(name, packed, 300)).toBe(true);
    }
    expect(await holds('backup.tar', plainTar([{ name: 'app/settings.py', data: `k="${AWS}"` }]))).toBe(true);
    expect(await holds('backup.tar', plainTar([{ name: 'app/index.js', data: 'console.log(1)' }]))).toBe(false);
    expect(await holds('photo.jpg', zipOf({ 'a.txt': 'fine' }))).toBe(false);
    // A tar that stops being one part way through cannot be checked
    expect(await holds('half.tar', tar.subarray(0, 700))).toBe(true);
    expect(await holds('half.tar.gz', gzipSync(tar).subarray(0, 40))).toBe(true);
  });

  it('fails when the file itself cannot be read, and does not call that a secret', async () => {
    for (const start of [gzipSync(Buffer.alloc(5000, 'a ')), plainTar([{ name: 'a', data: 'x'.repeat(5000) }]), zipOf({ a: 'x' }), Buffer.alloc(5000, 'a ')]) {
      const broken = contentHoldsSecret(
        'a.bin',
        (async function* () {
          yield start.subarray(0, 600);
          throw new Error('the copy broke');
        })(),
      );
      await expect(broken).rejects.toThrow('the copy broke');
    }
  });

  it('opens a tar.gz and a .gz and looks at what is in them', async () => {
    expect(await holds('backup.tar.gz', rawTar([{ name: 'app/index.js', data: 'x' }, { name: 'app/.env', data: 'A=1' }]))).toBe(true);
    expect(await holds('backup.tgz', rawTar([{ name: 'app/settings.py', data: `k="${AWS}"` }]), 100)).toBe(true);
    expect(await holds('old.log.gz', gzipSync(`token ${GITHUB}\n`))).toBe(true);
    expect(await holds('backup.tar.gz', rawTar([{ name: 'app/index.js', data: 'console.log(1)' }]))).toBe(false);
    expect(await holds('backup.tar.gz', rawTar([{ name: 'app/login.py', data: 'password = request.form["password"]' }]))).toBe(false);
    expect(await holds('old.log.gz', gzipSync('nothing to see'))).toBe(false);
    // Not a gzip at all: nothing is found in it, and nothing hangs
    expect(await holds('broken.gz', Buffer.alloc(200_000, 1), 65536)).toBe(false);
  });

  it.each([['eyJ-'], ['eyJaaaaaaaaaa.eyJ'], ['password: '], ['password=https://a?'], ['the password for '], ['كلمة المرور '], ['password="'], ['sk-'], ['<password>'], ['<input '], ['<input "'], ['"password":['], ['password = f"{'], ['password: https://host.test/forgot ']])('stays quick on a big file of %j repeated', async (unit) => {
    const from = Date.now();
    await holds('notes.txt', unit.repeat(Math.ceil((1024 * 1024) / unit.length)));
    expect(Date.now() - from).toBeLessThan(5000);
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
