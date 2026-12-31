import { addressOf, blocksSharing, exampleRefusal, findInText, sameWayIn } from '@/lib/brick-template-secrets';

const kinds = (text: string) => findInText(text, 'instructions').map((finding) => `${finding.kind}:${finding.what}`);

describe('the secret check of the look before sharing', () => {
  it('finds keys, tokens and passwords the way people paste them', () => {
    expect(kinds('use sk-proj-abcdefghijklmnopqrstuvwxyz123456 for the API')).toEqual(['secret:an AI or API key']);
    expect(kinds('token ghp_abcdefghijklmnopqrstuvwxyz0123456789 works')).toEqual(['secret:a GitHub token']);
    expect(kinds('-----BEGIN RSA PRIVATE KEY-----')).toEqual(['secret:a private key']);
    // Built in two pieces so no fake key sits in the file for push protection to flag
    expect(kinds(`keys ${'AKIA'}${'ABCDEFGHIJKLMNOP'}`)).toEqual(['secret:an AWS key']);
    expect(kinds('Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345')).toEqual(['secret:a bearer token']);
    expect(kinds('connect to postgres://admin:hunter2pass@db.example.com/app')).toEqual(['secret:a link with a password in it']);
    expect(kinds('the password is Summer2026!x')).toEqual(['secret:a password or key written out']);
    expect(kinds('api key: abcd1234efgh5678')).toEqual(['secret:a password or key written out']);
    // Written as an assignment, a password needs no digit
    expect(kinds('password: correct-horse-battery-staple')).toEqual(['secret:a password or key written out']);
    expect(kinds('secret = correcthorsebatterystaple')).toEqual(['secret:a password or key written out']);
    expect(kinds('password is: Summer2026!x')).toEqual(['secret:a password or key written out']);
    expect(kinds('the api key is = abcd1234efgh5678')).toEqual(['secret:a password or key written out']);
    expect(kinds('password: CorrectHorse')).toEqual(['secret:a password or key written out']);
    expect(kinds('xoxb-123456789012-abcdefghij')).toEqual(['secret:a Slack token']);
    expect(kinds('eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U')).toEqual(['secret:a sign-in token']);
  });

  it('still finds a long mixed key that is not part of a link path', () => {
    expect(kinds('the key is Ab3dEf6hIj9lMn2pQr5tUv8xYz1BcDe4FgHi7Jk0')).toEqual(['secret:a long key-like string']);
  });

  it('finds a long value in a link query parameter named like a credential, and leaves other parameters alone', () => {
    const key = 'Ab3dEf6hIj9lMn2pQr5tUv8xYz1BcDe4FgHi7Jk0';
    expect(kinds(`Call https://api.example.com/data?key=${key} each hour`)).toEqual(['secret:a long key-like string']);
    expect(kinds(`Call https://api.example.com/data?city=Kuwait&access_token=${key}`)).toEqual(['secret:a long key-like string']);
    expect(kinds(`Call https://api.example.com/data?sig=${key}`)).toEqual(['secret:a long key-like string']);
  });

  it('finds a long value of a credential-named query parameter in any letters (all lowercase, or hex), and still leaves a path alone', () => {
    const hex = '0f3a9c1d7b2e4a6c8d0e1f2a3b4c5d6e7f8a9b0c';
    expect(kinds(`Call https://api.example.com/data?access_token=${hex}`)).toEqual(['secret:a long key-like string']);
    expect(kinds(`Call https://api.example.com/data?city=Kuwait&sig=${hex}`)).toEqual(['secret:a long key-like string']);
    expect(kinds(`Call https://api.example.com/data/${hex}`)).toEqual([]);
    expect(kinds(`Call https://api.example.com/data?city=${hex}`)).toEqual([]);
  });

  it('does not take a parameter for a credential because its name holds "key" or "token" inside another word, and still finds the ones named by those words', () => {
    // An ordinary search link: a long lowercase word is not a key
    expect(kinds('Open https://example.com/search?keyword=chickenandvegetablesoupwithfreshherbsrecipe')).toEqual([]);
    expect(kinds('Open https://example.com/list?monkey=chickenandvegetablesoupwithfreshherbsrecipe&tokenizer=chickenandvegetablesoupwithfreshherbsrecipe')).toEqual([]);
    const hex = '0f3a9c1d7b2e4a6c8d0e1f2a3b4c5d6e7f8a9b0c';
    // ("apiKey=" is also the written-out pattern's own: found either way)
    expect(kinds(`Call https://api.example.com/data?apiKey=${hex}`)).toHaveLength(1);
    expect(kinds(`Call https://api.example.com/data?X-Amz-Signature=${hex}`)).toEqual(['secret:a long key-like string']);
    expect(kinds(`Call https://api.example.com/data?sig=${hex}`)).toEqual(['secret:a long key-like string']);
  });

  it('says a secret once, under its most specific name', () => {
    const found = findInText('sk-proj-abcdefghijklmnopqrstuvwxyz123456abcdefghij', 'instructions');
    expect(found).toHaveLength(1);
    expect(found[0].what).toBe('an AI or API key');
  });

  it('shows where it was and the first characters only, never the whole value', () => {
    const [finding] = findInText('use sk-proj-abcdefghijklmnopqrstuvwxyz123456 now', 'routine 2');
    expect(finding).toEqual({ kind: 'secret', where: 'routine 2', what: 'an AI or API key', sample: 'sk-pro…' });
    expect(JSON.stringify(finding)).not.toContain('abcdefghijklmnop');
  });

  it('leaves ordinary instructions alone', () => {
    expect(kinds('You keep my family recipes. Ask me which one I want, then send it. The password is something I give you each time.')).toEqual([]);
    expect(kinds('Check https://example.com/recipes/pasta-with-tomato-sauce-and-basil every morning')).toEqual([]);
    expect(kinds('Check https://example.com/recipes/ChickenAndVegetableSoupForFamilyDinner2026 every morning')).toEqual([]);
    expect(kinds('Check [recipe](https://example.com/recipes/ChickenAndVegetableSoupForFamilyDinner2026) every morning')).toEqual([]);
    expect(kinds('Check (https://example.com/recipes/ChickenAndVegetableSoupForFamilyDinner2026), then reply')).toEqual([]);
    expect(kinds('Check https://example.com/recipes?page=ChickenAndVegetableSoupForFamilyDinner2026Today every morning')).toEqual([]);
    // A plain word after a keyword and a colon is prose, not a password
    expect(kinds('Ask for the password: required. The token: confidential. Keep the secret: remember it.')).toEqual([]);
    expect(kinds('The password is: required, and the token is confidential.')).toEqual([]);
    expect(kinds('Be brief and kind. Reply in English.')).toEqual([]);
    expect(findInText('', 'x')).toEqual([]);
    expect(findInText(null, 'x')).toEqual([]);
  });

  it('warns about an email address or a phone number without blocking', () => {
    const found = findInText('write to sara@example.com or call +965 5555 1234', 'instructions');
    expect(found.map((finding) => `${finding.kind}:${finding.what}`)).toEqual(['detail:an email address', 'detail:a phone number']);
    expect(blocksSharing(found)).toBe(false);
  });

  it('finds a phone number at the end of a sentence', () => {
    expect(kinds('For the shop call +965 5555 1234.')).toEqual(['detail:a phone number']);
  });

  it('blocks sharing only when a secret was found', () => {
    expect(blocksSharing([])).toBe(false);
    expect(blocksSharing(findInText('password: Summer2026!x', 'instructions'))).toBe(true);
  });
});

describe('the secret check on code, and on very large text', () => {
  it('asked only for secrets, answers with the first one and looks for nothing else', () => {
    expect(findInText('a@b.co '.repeat(20), 'published', { secretsOnly: true })).toEqual([]);
    const found = findInText('a@b.co password: Zx9qLm4TvB7n and sk-proj-abcdefghijklmnopqrstuvwxyz123456', 'published', { secretsOnly: true });
    expect(found).toHaveLength(1);
    expect(found[0].kind).toBe('secret');
  });

  const code = (text: string) => findInText(text, 'published', { code: true }).filter((finding) => finding.kind === 'secret').map((finding) => finding.what);

  it('takes a name set to something worked out for code, not a key', () => {
    for (const line of [
      'const secret = Math.floor(Math.random()*100)+1', 'let password = generatePassword(16)',
      'const password = document.getElementById("pw").value', 'const token = this.nextToken()', '{ "token": this.current }',
    ]) expect(code(line)).toEqual([]);
  });

  it('still finds a value written out in quotes, and keys by their shape', () => {
    for (const line of ['const password = "hunter2hunter2"', "{ 'token': 'abc12345def' }", 'secret: `correct-horse-staple`']) {
      expect(code(line)).toEqual(['a password or key written out']);
    }
    expect(code('const k = sk-proj-abcdefghijklmnopqrstuvwxyz123456')).toEqual(['an AI or API key']);
  });

  it('is not held by a password line followed by a long run of spaces', () => {
    const started = Date.now();
    findInText('password is' + ' '.repeat(100_000) + '(', 'published');
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it.each([
    ['dotted runs', 'a.'], ['key starts', 'sk-'], ['token starts', 'eyJ-'], ['spaced digits', '1 '], ['link starts', 'a://'],
  ])('reads half a million characters of %s without holding the server', (_name, unit) => {
    const text = unit.repeat(Math.ceil(500_000 / unit.length)) + 'x ' + 'Abcdefghij1234567890Abcdefghij1234567890Xy '.repeat(2_000);
    const started = Date.now();
    findInText(text, 'published');
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});

it('in code, still knows a comment or a string that opened far back', () => {
  const found = (text: string) => findInText(text, 'published', { code: true }).some((finding) => finding.kind === 'secret');
  const far = 'x'.repeat(2_010);
  for (const text of [`/* ${far}\n password: CorrectHorse`, `const h = \`${far}\n password: CorrectHorse\``, `// ${far} password: CorrectHorse`, `const s = "${far} password: CorrectHorse"`]) {
    expect(found(text)).toBe(true);
  }
  // A "/*" inside a string opens nothing, however far the code goes on
  expect(found(`const accept = "*/*";\n${'a();\n'.repeat(600)}const token = this.nextToken();`)).toBe(false);
});

it('finds a sign-in written into a link however long it is', () => {
  for (const link of [`https://${'u'.repeat(300)}:pw@example.org/`, `https://user:${'p'.repeat(600)}@example.org/`]) {
    expect(blocksSharing(findInText(link, 'published'))).toBe(true);
  }
});

it('in code, still finds what is written in a comment or inside a longer string', () => {
  const found = (text: string) => findInText(text, 'published', { code: true }).some((finding) => finding.kind === 'secret');
  for (const text of ['// token: MTk4NjIyNDgzNDcx.Cl2FMQ.ZnCjmQkWqPdTyLx', '// password: CorrectHorseBattery', '/* the\n password: CorrectHorseBattery */', 'const n = "Admin password: SunshineForever"', 'const q = "secret=qwertyuiopasdfghjklzxcv"', 'const h = `\n  Password: SunshineForever\n`',
    'const note = "Admin password: Sunshine2024!";', 'el.innerHTML = `<p>Password: Hunter2pass9</p>`', '// api key: 9f8a7b6c5d4e3f2a', 'password: Hunter2pass9']) {
    expect(found(text)).toBe(true);
  }
  for (const text of ['const u = "http://x"; const token = this.next();', '{"password": input.value}', 'const a = \'it\\\'s\'; secret = this.secret2',
    'const secret = Math.random();', 'const token = this.nextToken();', 'token = tokens[index]', 'password = passwordInput.value', 'const token = currentToken;', 'secret = makeSecret2(1)']) {
    expect(found(text)).toBe(false);
  }
});

describe('an example link a maker adds', () => {
  it('may be an ordinary https page', () => {
    for (const link of [
      'https://github.com/ace-step/ACE-Step',
      'https://github.com/ace-step/ACE-Step/blob/1a2b3c4d5e6f7a8b9c0d1a2b3c4d5e6f7a8b9c0d/README.md#run-it',
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=30s',
      'https://example.com/guides/ChickenAndVegetableSoup2026',
      'https://example.com/search?keyword=songs',
    ]) {
      expect([link, exampleRefusal(link)]).toEqual([link, null]);
    }
  });

  it('must start with https', () => {
    for (const link of ['http://example.com', 'javascript:alert(1)', 'data:text/html,x', 'example.com/page', '']) {
      expect(exampleRefusal(link)).toBe('a link that does not start with https://');
    }
  });

  it('is refused with a sign-in or anything that looks like a key in it', () => {
    expect(exampleRefusal('https://sara:hunter2@example.com/')).toBe('a link with a sign-in in it');
    expect(exampleRefusal('https://sara@example.com/')).toBe('a link with a sign-in in it');
    for (const link of [
      'https://example.com/?key=abc123',
      'https://example.com/run?user=1&access_token=x9',
      'https://example.com/run?apiKey=short',
      'https://example.com/cb#access_token=x9',
      'https://example.com/?api%5Fkey=abc',
      'https://example.com/hooks/T0AbCdEf12/Zq8RtY2uIoP4aSdF6gHjK8lZxCvBnM1qW',
    ]) {
      expect([link, exampleRefusal(link)]).toEqual([link, 'a link with a key in it']);
    }
    expect(exampleRefusal(`https://example.com/?x=ghp_${'a'.repeat(36)}`)).toBe('a GitHub token');
    expect(exampleRefusal(`https://example.com/sk%2D${'a1'.repeat(12)}`)).toBe('an AI or API key');
  });
});

describe('an example link that carries its key in its address', () => {
  // Made up, and put together here so that nothing in this file reads as a real key
  const mixed = (length: number) => 'aB3dE5gH7jK9mN2pQ4sT6vW8yZ1cF0hL'.repeat(3).slice(0, length);
  const hex = (length: number) => '9f8e7d6c5b4a3f2e1d0c'.repeat(5).slice(0, length);
  const uuid = ['1b4e28ba', '2fa1', '11d2', '883f', '0016d3cca427'].join('-');

  it('is refused', () => {
    for (const link of [
      `https://example.com/services/T0A1B2C3D/B0E4F5G6H/${mixed(24)}`,
      `https://example.com/api/hooks/123456789012345678/${mixed(30)}-${mixed(12)}_${mixed(20)}`,
      `https://example.com/bot123456789:${mixed(16)}-${mixed(18)}/getMe`,
      `https://example.com/s/${uuid}/mcp`,
      `https://example.com/mcp/${hex(64)}`,
      `https://example.com/mcp/${hex(32)}/sse`,
      `https://example.com/mcp/${mixed(36).toLowerCase()}`,
      `https://example.com/document/d/1${mixed(20)}-${mixed(12)}_${mixed(8)}/edit`,
      `https://${hex(32)}.example.com/`,
      `https://example.com/page#/open/${uuid}`,
      ...['pass', 'passcode', 'jwt', 'session', 'sessionid', 'sessionId', 'code', 'tokens', 'hapikey', 'key[]', 'user[token]', 'user%5Btoken%5D'].map((name) => `https://example.com/?${name}=x9`),
    ]) {
      expect([link, exampleRefusal(link)]).toEqual([link, 'a link with a key in it']);
    }
  });

  it('leaves ordinary pages alone', () => {
    for (const link of [
      `https://github.com/ace-step/ACE-Step/tree/${hex(40)}/docs`,
      `https://github.com/ace-step/ACE-Step/commit/${hex(40)}`,
      'https://huggingface.co/ACE-Step/ACE-Step-v1-3.5B',
      'https://docs.example.com/how-to-run-your-own-music-server-2026',
      'https://example.com/?postcode=12345&passengers=2',
    ]) {
      expect([link, exampleRefusal(link)]).toEqual([link, null]);
    }
  });

  it('is told apart by host and path, whatever the scheme, the query or a last slash', () => {
    expect(addressOf('https://Songs.example.test/mcp/?x=1#y')).toBe('songs.example.test/mcp');
    expect(addressOf('http://songs.example.test/mcp')).toBe('songs.example.test/mcp');
    expect(addressOf('not a link')).toBeNull();
  });
});

describe('example links measured against many made-up keys', () => {
  // A fixed seed: the same keys every run, made here so nothing in this file reads as a real one
  let seed = 7;
  const next = (below: number) => {
    seed = (seed * 48271) % 2147483647;
    return Math.floor((seed / 2147483647) * below);
  };
  const SMALL = 'abcdefghijklmnopqrstuvwxyz';
  const DIGITS = '0123456789';
  const MIXED = SMALL + SMALL.toUpperCase() + DIGITS;
  const make = (alphabet: string, length: number) => Array.from({ length }, () => alphabet[next(alphabet.length)]).join('');
  const passing = (link: () => string) => Array.from({ length: 1000 }, link).filter((one) => exampleRefusal(one) === null).length / 1000;

  it.each([
    ['22 mixed characters', MIXED, 22, 0.04],
    ['24 mixed characters', MIXED, 24, 0.015],
    ['32 mixed characters', MIXED, 32, 0.005],
    ['24 hex characters', `${DIGITS}abcdef`, 24, 0.005],
    ['24 small letters and digits', SMALL + DIGITS, 24, 0.03],
    ['32 small letters and digits', SMALL + DIGITS, 32, 0.005],
    ['26 capitals and digits', `${SMALL.toUpperCase()}234567`, 26, 0.05],
    ['32 capitals and digits', `${SMALL.toUpperCase()}234567`, 32, 0.02],
  ])('refuses nearly every private address of %s', (_shape, alphabet, length, most) => {
    expect(passing(() => `https://example.com/s/${make(alphabet, length)}/mcp`)).toBeLessThanOrEqual(most);
  });

  it('refuses every address that is itself the key, whatever its parts look like', () => {
    for (const link of [
      `https://hooks.slack.com/services/T${make(DIGITS, 8)}/B${make(DIGITS, 8)}/${make(SMALL, 24)}`,
      'https://hooks.zapier.com/hooks/catch/123456/abcdefg/',
      'https://maker.ifttt.com/trigger/ring/with/key/abc',
      'https://api.telegram.org/bot123:abc/getMe',
      'https://discord.com/api/webhooks/1/abc',
      'https://ptb.discordapp.com./api/v10/webhooks/1/abc',
    ]) {
      expect([link, exampleRefusal(link)]).toEqual([link, 'a link with a key in it']);
    }
  });

  it('refuses nearly every key carried in the site’s name', () => {
    expect(passing(() => `https://${make(`${DIGITS}abcdef`, 20)}.example.com/`)).toBeLessThanOrEqual(0.005);
    expect(passing(() => `https://${make(SMALL + DIGITS, 24)}.example.com/how`)).toBeLessThanOrEqual(0.05);
  });

  it('refuses a temporary private address, whatever its name', () => {
    for (const link of ['https://abc.m.pipedream.net/', 'https://my-words.trycloudflare.com/x', 'https://abc.ngrok.io/', 'https://abc.ngrok-free.app./']) {
      expect([link, exampleRefusal(link)]).toEqual([link, 'a temporary private address']);
    }
    expect(exampleRefusal('https://ngrok.com/docs')).toBeNull();
  });

  it('refuses a short value named or placed as a credential', () => {
    const names = ['authkey', 'apitoken', 'secretkey', 'clientsecret', 'refreshtoken', 'sessiontoken', 'privatekey', 'licensekey', 'rlkey', 'passphrase', 'bearer', 'sid', 'PHPSESSID', 'keys', 'secrets', 'otp', 'creds'];
    for (const link of [...names.map((name) => `https://example.com/?${name}=x9`), 'https://example.com/token/abc12345', 'https://example.com/api-key/abc12345', 'https://example.com/token/ab12-cd34-ef56-gh78', `https://example.com/raw/${make(`${DIGITS}abcdef`, 64)}`, `https://github.com/a/b?tree=${make(`${DIGITS}abcdef`, 64)}`]) {
      expect([link, exampleRefusal(link)]).toEqual([link, 'a link with a key in it']);
    }
  });

  it('leaves model pages, articles and code pages alone', () => {
    const hash = '9f8e7d6c5b4a3f2e1d0c9f8e7d6c5b4a3f2e1d0c';
    for (const link of [
      'https://huggingface.co/Qwen/Qwen2.5-Coder-32B-Instruct-GGUF',
      'https://huggingface.co/mistralai/Mixtral-8x7B-Instruct-v0.1',
      'https://huggingface.co/unsloth/DeepSeek-R1-0528-Qwen3-8B',
      'https://huggingface.co/Qwen/Qwen3-30B-A3B-Instruct-2507',
      'https://en.wikipedia.org/wiki/2024_Summer_Olympics_opening_ceremony',
      'https://blog.example.com/How-To-Run-ACE-Step-In-2026',
      'https://example.com/MyApp-Windows-x64-Installer-2026.exe',
      `https://github.com/a/b/commits/${hash}`,
      `https://github.com/a/b/blame/${hash}/README.md`,
      `https://github.com/a/b/pull/1/files#diff-${hash}${hash.slice(0, 24)}R10`,
      'https://example.com/keys/getting-started',
      'https://x.com/someone/status/1840000000000000000',
      `https://medium.com/@someone/how-to-run-your-own-music-server-${hash.slice(0, 12)}`,
      'https://www.youtube.com/playlist?list=PLrAXtmErZgOeiKm4sgNOknGvNjby9efdf',
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PLrAXtmErZgOeiKm4sgNOknGvNjby9efdf&index=2',
      'https://example.com/token/getting-started-2026',
      'https://example.com/key/وصفات-الطبخ-2026',
      `https://medium.com/@someone/how-to-run-ai-in-2026-${hash.slice(0, 12)}`,
      'https://مدرسة-الطبخ-الكويتية.com/',
      'https://وزارة-الأتصالات.مصر/',
      'https://my-app-git-main-team.vercel.app/how-to',
    ]) {
      expect([link, exampleRefusal(link)]).toEqual([link, null]);
    }
  });

  it('takes a place inside an app’s address as that address', () => {
    expect(sameWayIn('h.test/s/ab', 'h.test/s/ab/mcp')).toBe(true);
    expect(sameWayIn('h.test/s/ab/mcp/x', 'h.test/s/ab/mcp')).toBe(true);
    expect(sameWayIn('h.test/mcp-guide', 'h.test/mcp')).toBe(false);
    expect(sameWayIn('h.test/how-to', 'h.test')).toBe(false);
    expect(sameWayIn('h.test', 'h.test')).toBe(true);
    expect(addressOf('https://h.test./S/ab')).toBe('h.test/s/ab');
  });
});
