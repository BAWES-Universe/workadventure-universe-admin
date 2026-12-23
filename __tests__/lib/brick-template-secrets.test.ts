import { blocksSharing, findInText } from '@/lib/brick-template-secrets';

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

