/** What an error report never carries (lib/sentry-browser.ts for the browser, lib/sentry-credentials.ts for both). */
import { scrubBrowserEvent } from '@/lib/sentry-browser';
import { withoutCredentials, withoutCredentialText, withoutQuotedSecrets } from '@/lib/sentry-credentials';

describe('text in an event', () => {
  it('loses tokens, sign-in codes, bearer values and email addresses, and keeps the rest', () => {
    expect(withoutCredentialText('https://o.test/x?accessToken=abc.def&page=2#id_token=ghi')).toBe(
      'https://o.test/x?accessToken=[Filtered]&page=2#id_token=[Filtered]',
    );
    expect(withoutCredentialText('code=OAUTHCODE&state=1')).toBe('code=[Filtered]&state=1');
    expect(withoutCredentialText('{"apiKey":"sk-live-1","name":"a"}')).toBe('{"apiKey":"[Filtered]","name":"a"}');
    expect(withoutCredentialText('sent Bearer abcdefgh12345678')).toBe('sent Bearer [Filtered]');
    expect(withoutCredentialText('no user mona.k+1@example.co.uk here')).toBe('no user [email] here');
    expect(withoutCredentialText('/api/users?search=mona%40example.com')).toBe('/api/users?search=[email]');
    // Not an address: a package and its version, an icon file
    expect(withoutCredentialText('next@16.0.7 and pin@2x.5')).toBe('next@16.0.7 and pin@2x.5');
  });
});

describe('a server event', () => {
  it('loses the headers and cookies that sign a caller in', () => {
    const event = withoutCredentials({
      request: {
        url: 'https://o.test/api/bots/1',
        headers: { authorization: 'Bearer SERVICE', cookie: 'session=abc', 'user-agent': 'node' },
        cookies: { session: 'abc' },
      },
      contexts: { trace: { data: { 'http.request.header.x_api_key': 'k', tokensUsed: 12 } } },
    });
    expect(event.request.headers).toEqual({ authorization: '[Filtered]', cookie: '[Filtered]', 'user-agent': 'node' });
    expect(event.request.cookies).toBe('[Filtered]');
    expect(event.contexts.trace.data).toEqual({ 'http.request.header.x_api_key': '[Filtered]', tokensUsed: 12 });
  });
});

describe('text written another way', () => {
  it('cleans a String object and a Bearer scheme in any case, and still sends the report', () => {
    const event = withoutCredentials({ message: new String('refused bEARER abcdefgh12345678') as string });
    expect(event.message).toBe('refused bEARER [Filtered]');
  });
});

describe('a number under a secret name', () => {
  it('is filtered unless the name counts tokens', () => {
    const event = withoutCredentials({ extra: { password: 12345678, apiToken: 42, input_tokens: 900, tokenCount: 7 } });
    expect(event.extra).toEqual({ password: '[Filtered]', apiToken: '[Filtered]', input_tokens: 900, tokenCount: 7 });
  });
});

describe('a parameter name written in % codes', () => {
  it('is read as the plain one, and a long line costs no more than its length', () => {
    const clean = withoutCredentialText('/x?access%5Ftoken=ENCSECRET&page=2 /x?%6Bey=ENCSECRET a?n=1%26api%2Dkey%3DENCSECRET%26page%3D2 /x?page%5Fsize=20');
    expect(clean).toBe('/x?access%5Ftoken=[Filtered]&page=2 /x?%6Bey=[Filtered] a?n=1%26api%2Dkey%3D[Filtered]%26page%3D2 /x?page%5Fsize=20');
    const started = Date.now();
    withoutCredentialText('?a%41='.repeat(20_000) + '%26'.repeat(30_000) + '?token%5F=x&'.repeat(10_000));
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

describe('a parameter after an encoded #', () => {
  it('is filtered like one after a plain #', () => {
    const clean = withoutCredentialText('next=%2Fx%23access_token%3DHASHSECRET%26page%3D2 next=%2Fx%23%74oken%3DHASHSECRET');
    expect(clean).toBe('next=%2Fx%23access_token%3D[Filtered]%26page%3D2 next=%2Fx%23%74oken%3D[Filtered]');
  });
});

it.each([
  ['/x?user[access%5Ftoken]=ENCSECRET', '/x?user[access%5Ftoken]=[Filtered]'],
  ['/x?user[access_token]=ENCSECRET', '/x?user[access_token]=[Filtered]'],
  [String.raw`{"password":"a?x%5Ftoken=b\"ENCSECRET"}`, '{"password":"[Filtered]"}'],
  [String.raw`{"password":"a?token=b\"ENCSECRET"}`, '{"password":"[Filtered]"}'],
])('leaves nothing of the secret in %s', (text, expected) => {
  expect(withoutCredentialText(text)).toBe(expected);
});

describe('an encoded & inside a secret', () => {
  it('goes with the rest of it, and only ends it before another pair written the same way', () => {
    const clean = withoutCredentialText(
      '/x?password=ONE%26TWOSECRET&next=1 /x?access%5Ftoken=ONE%26TWOSECRET /x?token=ONE%26a%3DTWOSECRET n=%2Fx%3Ftoken%3DONE%26TWOSECRET n=%2Fx%3Fpass%77ord%3DONE%26TWOSECRET%26page%3D2',
    );
    expect(clean).toBe('/x?password=[Filtered]&next=1 /x?access%5Ftoken=[Filtered] /x?token=[Filtered] n=%2Fx%3Ftoken%3D[Filtered] n=%2Fx%3Fpass%77ord%3D[Filtered]%26page%3D2');
  });

  it('takes a quoted value after a name written in codes', () => {
    expect(withoutCredentialText('/x?pass%77ord="TWO SECRET"&b=2')).toBe('/x?pass%77ord="[Filtered]"&b=2');
    expect(withoutCredentialText("/x?%74oken='TWOSECRET' end")).toBe("/x?%74oken='[Filtered]' end");
    expect(withoutCredentialText('/x?%74oken=ONE%26pass%77ord="TWO SECRET" end')).toBe('/x?%74oken=[Filtered]"[Filtered]" end');
    expect(withoutCredentialText('n=%2Fx%3Ftoken%3D"TWO SECRET" end')).toBe('n=%2Fx%3Ftoken%3D"[Filtered]" end');
    // Before the query is cut off an address (sentry-request): the cut takes the name along
    expect(withoutQuotedSecrets('/x?pass%77ord="TWO SECRET"')).toBe('/x?pass%77ord="[Filtered]"');
    expect(withoutCredentialText(String.raw`/x?pass%77ord=\"TWOSECRET\"`)).toBe(String.raw`/x?pass%77ord=\"[Filtered]\"`);
    for (const [from, to] of [
      ['/x?password="it\'s secret"&b=2', '/x?password="[Filtered]"&b=2'],
      ["/x?password='say \"hi\" secret'&b=2", "/x?password='[Filtered]'&b=2"],
      ['/x?pass%77ord="it\'s secret"&b=2', '/x?pass%77ord="[Filtered]"&b=2'],
      ["/x?pass%77ord='say \"hi\" secret'&b=2", "/x?pass%77ord='[Filtered]'&b=2"],
      ['password="ONE\' token="TWOSECRET" end', 'password="[Filtered]" end'],
      ['/x?pass%77ord="ONE\' token="TWOSECRET" end', '/x?pass%77ord="[Filtered]" end'],
      ["/x?pass%77ord='a\" token=/x?code='TWOSECRET b'", "/x?pass%77ord='[Filtered]'"],
      ["token='a\" user=/x?code='TWOSECRET b'", "token='[Filtered]'"],
      ['password="it\'s a secr', 'password="[Filtered]'],
      ['/x?pass%77ord="it\'s a secr', '/x?pass%77ord="[Filtered]'],
    ])
      expect(withoutCredentialText(from)).toBe(to);
  });

  it('never takes the name of a secret that is written with a space or quotes', () => {
    expect(withoutCredentialText('/x?code=ONE%26authorization=Bearer TWOSECRET end')).toBe('/x?code=[Filtered] [Filtered] end');
    expect(withoutCredentialText('/x?code=ONE%26password="TWO SECRET" end')).toBe('/x?code=[Filtered]"[Filtered]" end');
  });
});

describe('the browser', () => {
  it('cleans the breadcrumbs with the event', () => {
    const event = scrubBrowserEvent({
      breadcrumbs: [
        { category: 'navigation', data: { from: '/login?token=abc', to: '/af/PASSPASS/1/index.html' } },
        { category: 'ui.click', message: "invited o'neil@example.com and سارة.k@example.com" },
        { category: 'fetch', data: { url: 'https://mona:FRONT!BACK@o.test/x' } },
      ],
    });
    expect(event.breadcrumbs).toEqual([
      { category: 'navigation', data: { from: '/login', to: '/af/[pass]/1/index.html' } },
      { category: 'ui.click', message: 'invited [email] and [email]' },
      { category: 'fetch', data: { url: 'https://o.test/x' } },
    ]);
  });

  it('sends no private file pass, token or address with an error', () => {
    const sent = JSON.stringify(
      scrubBrowserEvent({
        request: { url: 'https://o.test/af/PASSPASS/1/index.html?authToken=TOKENTOKEN' },
        exception: { values: [{ value: 'Could not invite mona@example.com' }] },
        breadcrumbs: [{ category: 'fetch', data: { url: '/api/x?token=OTHERTOKEN' } }],
      }),
    );
    for (const secret of ['PASSPASS', 'TOKENTOKEN', 'OTHERTOKEN', 'mona@example.com']) expect(sent).not.toContain(secret);
    expect(sent).toContain('Could not invite');
  });
});

describe('the other ways a credential is written', () => {
  it('are caught, and a very long line costs no more than its length', () => {
    const event = withoutCredentials({
      message: ["authorization: 'BARESECRET'", JSON.stringify(JSON.stringify({ token: 'ESCAPEDSECRET' })), 'next=%2Fx%3Ftoken%3DENCODEDSECRET%26page%3D2'].join(' '),
    });
    for (const secret of ['BARESECRET', 'ESCAPEDSECRET', 'ENCODEDSECRET']) expect(event.message).not.toContain(secret);
    expect(event.message).toContain('page%3D2');
    const started = Date.now();
    withoutCredentials({ a: 'a'.repeat(100_000), b: 'token'.repeat(20_000), c: '"token'.repeat(2_000), d: 'a@'.repeat(50_000) });
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

it.each([
  ['{"password":12345678,"page":2}', '{"password":[Filtered],"page":2}'],
  [String.raw`{\"api_key\": -12.5e3}`, String.raw`{\"api_key\": [Filtered]}`],
  ['{"input_tokens":900,"tokenCount":7}', '{"input_tokens":900,"tokenCount":7}'],
  ['Authorization: Basic dXNlcjpwYXNz', 'Authorization: [Filtered]'],
  ['Authorization: Digest username="u", response="SECRET"', 'Authorization: [Filtered]'],
  ['authorization: abcdef0123456789 end', 'authorization: [Filtered] end'],
  ['authorization: Bearer abcdefgh12345678 end', 'authorization: Bearer [Filtered] end'],
  ['cookie: session=COOKIESECRET; other=TWO', 'cookie: [Filtered]'],
  ['Set-Cookie: sid=COOKIESECRET', 'Set-Cookie: [Filtered]'],
  ['Authorization: Bot BOTSECRET.Cl2FMQ.Zn', 'Authorization: [Filtered]'],
  ['authorization: AWS4-HMAC-SHA256 Credential=ID/x, Signature=SIGSECRET', 'authorization: [Filtered]'],
  ['cookie: a=1; sid="COOKIESECRET"; b=2', 'cookie: [Filtered]'],
  ['the cookie: not found', 'the cookie: not found'],
])('leaves nothing of the secret in %s', (message, expected) => {
  expect(withoutCredentials({ message }).message).toBe(expected);
});
