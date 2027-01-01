/**
 * Whether an app accepts what an App sends, not only whether its address answers. The pretend app behaves as Google's Stitch did when
 * probed on 25 Dec 2026: it opens a session and lists its tools to anyone, and only a call is turned away without the right key under
 * the header Google reads.
 */
jest.mock('@/lib/mcp/outbound-guard', () => ({
  ...jest.requireActual('@/lib/mcp/outbound-guard'),
  isAllowedServerIp: jest.fn(async () => ({ allowed: true })),
  pinnedFetch: jest.fn(async (url: string, init?: RequestInit) => global.fetch(url, init)),
}));
jest.mock('@/lib/encryption', () => ({ decryptApiKey: (value: string) => value.replace(/^enc:/, '') }));

import { checkMcpApp, didNotAnswer } from '@/lib/mcp/check-app';

const fetchBefore = global.fetch;
afterEach(() => {
  global.fetch = fetchBefore;
});

const TOOLS = [
  { name: 'delete_project', annotations: { destructiveHint: true } },
  { name: 'get_screen', annotations: { readOnlyHint: true }, inputSchema: { type: 'object', properties: { id: {} }, required: ['id'] } },
  { name: 'list_projects', annotations: { readOnlyHint: true } },
];

type Sent = { headers: Record<string, string>; method: string; tool?: string };
function app(options: { listNeedsKey?: boolean; callNeedsKey?: boolean; header?: string; tools?: unknown[] } = {}) {
  const { listNeedsKey = false, callNeedsKey = true, header = 'X-Goog-Api-Key', tools = TOOLS } = options;
  const sent: Sent[] = [];
  const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  global.fetch = jest.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    if (init?.method === 'DELETE') return new Response(null, { status: 200 });
    const message = JSON.parse(String(init?.body));
    const headers = { ...(init?.headers as Record<string, string>) };
    sent.push({ headers, method: message.method, tool: message.params?.name });
    const known = headers[header] === 'good-key';
    if (message.method === 'initialize') return listNeedsKey && !known ? reply({ error: 'no' }, 401) : reply({ jsonrpc: '2.0', id: 'init', result: {} });
    if (message.method === 'tools/list') return reply({ jsonrpc: '2.0', id: '1', result: { tools } });
    if (message.method === 'tools/call') {
      if (callNeedsKey && !known) return reply({ jsonrpc: '2.0', id: 'call', result: { isError: true, content: [{ type: 'text', text: 'Request is missing required authentication credential.' }] } }, 401);
      return reply({ jsonrpc: '2.0', id: 'call', result: { content: [] } });
    }
    return new Response(null, { status: 202 });
  }) as unknown as typeof fetch;
  return sent;
}

const STITCH = { serverUrl: 'https://stitch.googleapis.com/mcp', authType: 'api-key', authConfig: 'enc:good-key' };
const calls = (sent: Sent[]) => sent.filter((one) => one.method === 'tools/call').map((one) => one.tool);

describe('what a Test may call, and what it makes of the answer', () => {
  const reads = (name: string) => ({ name, annotations: { readOnlyHint: true } });

  it('calls nothing whose name says it changes things, or does not say it reads, whatever its label says', async () => {
    const sent = app({ tools: [reads('delete_project'), reads('get_or_create_project'), reads('rotate_key'), reads('sync_everything')] });
    expect(await checkMcpApp(STITCH)).toMatchObject({ success: true, check: 'unchecked' });
    expect(calls(sent)).toEqual([]);
  });

  it.each(['list_workflow_runs', 'API-get-self', 'stitch_list_projects', 'listProjects', 'whoami'])('calls %s, which reads', async (name) => {
    const sent = app({ tools: [reads(name)] });
    await checkMcpApp(STITCH);
    expect(new Set(calls(sent))).toEqual(new Set([name]));
  });

  it('marks a refusal as met on a call only when something was called', async () => {
    app();
    expect(await checkMcpApp({ ...STITCH, keyHeader: 'X-API-Key' })).toMatchObject({ check: 'refused', onCall: true });

    // The second opening is turned away: the tool was never called
    app();
    const answer = global.fetch as unknown as (url: string, init?: RequestInit) => Promise<Response>;
    let openings = 0;
    global.fetch = jest.fn(async (url: string, init?: RequestInit) => {
      const message = init?.method === 'DELETE' ? null : JSON.parse(String(init?.body));
      const keyed = !!(init?.headers as Record<string, string>)['X-Goog-Api-Key'];
      if (message?.method === 'initialize' && keyed && ++openings > 1) return new Response('{"error":"no"}', { status: 401 });
      return answer(url, init);
    }) as unknown as typeof fetch;
    expect(await checkMcpApp(STITCH)).toMatchObject({ check: 'refused', onCall: false });
  });

  it('reads a refusal that sits past what is kept of the answer', async () => {
    const long = `${'context '.repeat(80)}Invalid API key`;
    app();
    const answer = global.fetch as unknown as (url: string, init?: RequestInit) => Promise<Response>;
    for (const body of [{ jsonrpc: '2.0', id: 'call', error: { code: -1, message: long } }, { message: long }]) {
      const status = 'jsonrpc' in body ? 200 : 400;
      global.fetch = jest.fn(async (url: string, init?: RequestInit) =>
        init?.method !== 'DELETE' && JSON.parse(String(init?.body)).method === 'tools/call'
          ? new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
          : answer(url, init)) as unknown as typeof fetch;
      const result = await checkMcpApp(STITCH);
      expect(result).toMatchObject({ check: 'refused' });
      expect(result.errorBody).not.toContain('Invalid API key');
    }
  });
});

describe('checkMcpApp', () => {
  it('sends a key for a Google address under the header Google reads, and finds it accepted by one call that only reads', async () => {
    const sent = app();
    expect(await checkMcpApp(STITCH)).toMatchObject({ success: true, check: 'accepted', proof: 'call', toolCount: 3 });
    // The one that needs nothing typed in and changes nothing, never another
    expect(new Set(calls(sent))).toEqual(new Set(['list_projects']));
    // The look without the key sends none
    expect(sent.some((one) => one.method === 'tools/list' && !one.headers['X-Goog-Api-Key'])).toBe(true);
    expect(sent.every((one) => !one.headers['X-API-Key'])).toBe(true);
  });

  it('says refused, not connected, when the list opens and the call is turned away', async () => {
    app();
    const result = await checkMcpApp({ ...STITCH, keyHeader: 'X-API-Key' });
    expect(result).toMatchObject({ success: false, check: 'refused', status: 401, toolCount: 3, error: 'The app refused the key' });
    expect(result.errorBody).toContain('missing required authentication credential');
  });

  it('keeps the key out of what the app said', async () => {
    app({ header: 'X-Other' });
    const result = await checkMcpApp({ ...STITCH, authConfig: 'enc:secret-key-123' });
    expect(JSON.stringify(result)).not.toContain('secret-key-123');
  });

  it('finds the key accepted from the list alone when the list needs it and nothing can be called, and says that is all it saw', async () => {
    const sent = app({ listNeedsKey: true, tools: [TOOLS[0]] });
    expect(await checkMcpApp(STITCH)).toMatchObject({ success: true, check: 'accepted', proof: 'list' });
    expect(calls(sent)).toEqual([]);
  });

  it('calls with the key behind a closed list too: a door that takes any key does not make a wrong one right', async () => {
    const sent = app({ listNeedsKey: true });
    // The door only looks for something under the header; the call checks what it is
    const door = global.fetch;
    global.fetch = (async (url: string, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string> | undefined;
      const method = init?.method === 'DELETE' ? '' : JSON.parse(String(init?.body)).method;
      if (method !== 'tools/call' && headers?.['X-Goog-Api-Key']) return door(url, { ...init, headers: { ...headers, 'X-Goog-Api-Key': 'good-key' } });
      return door(url, init);
    }) as unknown as typeof fetch;
    expect(await checkMcpApp({ ...STITCH, authConfig: 'enc:wrong' })).toMatchObject({ success: false, check: 'refused' });
    expect(await checkMcpApp(STITCH)).toMatchObject({ success: true, check: 'accepted', proof: 'call' });
    expect(calls(sent).length).toBeGreaterThan(0);
  });

  it('says refused when the door turns the key away', async () => {
    app({ listNeedsKey: true });
    expect(await checkMcpApp({ ...STITCH, authConfig: 'enc:wrong' })).toMatchObject({ success: false, check: 'refused', status: 401 });
  });

  it('cannot tell when the list is open and nothing only reads: nothing is called', async () => {
    const sent = app({ tools: [TOOLS[0], TOOLS[1], { name: 'search', inputSchema: {} }] });
    expect(await checkMcpApp(STITCH)).toMatchObject({ success: true, check: 'unchecked' });
    expect(calls(sent)).toEqual([]);
  });

  it('takes a refusal met while opening again without the key as the key being needed', async () => {
    app({ callNeedsKey: false });
    const answer = global.fetch as unknown as (url: string, init?: RequestInit) => Promise<Response>;
    let openings = 0;
    global.fetch = jest.fn(async (url: string, init?: RequestInit) => {
      const message = init?.method === 'DELETE' ? null : JSON.parse(String(init?.body));
      const keyed = !!(init?.headers as Record<string, string>)['X-Goog-Api-Key'];
      // The first look without the key lists; the one that would call is turned away at the door
      if (message?.method === 'initialize' && !keyed && ++openings > 1) return new Response('{"error":"no"}', { status: 401 });
      return answer(url, init);
    }) as unknown as typeof fetch;
    expect(await checkMcpApp(STITCH)).toMatchObject({ success: true, check: 'accepted', proof: 'call' });
  });

  it('cannot tell when the call works for anyone too', async () => {
    app({ callNeedsKey: false });
    expect(await checkMcpApp(STITCH)).toMatchObject({ success: true, check: 'unchecked' });
  });

  it('has nothing to check for an app that is sent no sign-in', async () => {
    const sent = app();
    expect(await checkMcpApp({ serverUrl: STITCH.serverUrl, authType: 'none', authConfig: null })).toMatchObject({ success: true, check: 'not-needed' });
    expect(calls(sent)).toEqual([]);
  });

  it.each(['bearer', 'oauth'])('removes only an Authorization override for an anonymous %s comparison', async (authType) => {
    const sent = app({ tools: [] });
    const authConfig = authType === 'oauth' ? 'enc:{"accessToken":"token"}' : 'enc:token';
    await checkMcpApp({ ...STITCH, authType, authConfig, keyHeader: 'X-Tenant', headers: { aUtHoRiZaTiOn: 'override', 'X-Tenant': 'space' } });
    const requests = sent.filter(({ method }) => method === 'initialize');
    expect(requests).toHaveLength(2);
    expect(requests[0].headers).toHaveProperty('aUtHoRiZaTiOn', 'override');
    expect(requests[1].headers).toHaveProperty('X-Tenant', 'space');
    expect(Object.keys(requests[1].headers).map((key) => key.toLowerCase())).not.toContain('authorization');
  });

  it('leaves a header the person set for the key in place of the saved one', async () => {
    const sent = app();
    await checkMcpApp({ ...STITCH, authConfig: 'enc:old', headers: { 'x-goog-api-key': 'good-key' } });
    expect(sent[0].headers['x-goog-api-key']).toBe('good-key');
    expect(sent[0].headers['X-Goog-Api-Key']).toBeUndefined();
  });

  it.each([
    ['inside an answer that is otherwise fine, when it opens', 'initialize', 200],
    ['inside an answer that is otherwise fine, when it lists', 'tools/list', 200],
    ['with a server error’s status', 'initialize', 500],
    ['with a server error’s status, on the call', 'tools/call', 500],
  ])('says refused when the app says the key is wrong %s', async (_name, at, status) => {
    app({ callNeedsKey: false });
    const open = global.fetch;
    global.fetch = (async (url: string, init?: RequestInit) => {
      const message = init?.method === 'DELETE' ? null : JSON.parse(String(init?.body));
      if (message?.method !== at) return open(url, init);
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'Invalid API key' } }), { status, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;
    expect(await checkMcpApp(STITCH)).toMatchObject({ success: false, check: 'refused' });
  });

  it.each(['Invalid token', 'Token expired', 'Invalid key', 'API key not found', 'Not authorized', 'Access denied'])('says refused when the door answers "%s"', async (words) => {
    global.fetch = (async () => new Response(JSON.stringify({ jsonrpc: '2.0', id: 'init', error: { code: -32000, message: words } }), { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;
    expect(await checkMcpApp(STITCH)).toMatchObject({ success: false, check: 'refused' });
  });

  it('does not call a server fault about its own sign-in a refused key', async () => {
    global.fetch = (async () => new Response('database authentication failed', { status: 500 })) as unknown as typeof fetch;
    const result = await checkMcpApp(STITCH);
    expect(result.success).toBe(false);
    expect(result.check).toBeUndefined();
  });

  it.each(['Invalid key: limit', 'Invalid key in record', 'Invalid token < in JSON at position 0'])('does not take "%s" for a refused key', async (words) => {
    global.fetch = (async () => new Response(JSON.stringify({ jsonrpc: '2.0', id: 'init', error: { code: -32000, message: words } }), { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;
    const result = await checkMcpApp(STITCH);
    expect(result.success).toBe(false);
    expect(result.check).toBeUndefined();
  });

  it('does not mark the key refused when the one call meets a fault about the app’s own sign-in', async () => {
    app({ callNeedsKey: false });
    const open = global.fetch;
    global.fetch = (async (url: string, init?: RequestInit) => {
      const message = init?.method === 'DELETE' ? null : JSON.parse(String(init?.body));
      if (message?.method !== 'tools/call') return open(url, init);
      return new Response('database authentication failed', { status: 500 });
    }) as unknown as typeof fetch;
    expect(await checkMcpApp(STITCH)).toMatchObject({ success: true, check: 'unchecked' });
  });

  it.each([
    ['<title>acme.com | 521: Web server is down</title>', true],
    ['<p>Please sign in</p>', false],
  ])('judges a long gateway page on all of it, not on the part that is kept (%s)', async (late, down) => {
    const page = `<!DOCTYPE html><head><style>${'.a{color:red}'.repeat(60)}</style>${late}<p>Service Unavailable</p></head>`;
    global.fetch = (async () => new Response(page, { status: 503, headers: { 'content-type': 'text/html' } })) as unknown as typeof fetch;
    const result = await checkMcpApp(STITCH);
    expect(result.errorBody).not.toContain(late);
    expect(didNotAnswer(result)).toBe(down);
  });

  const rpc = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  /** The pretend app, with one request answered another way. */
  function but(instead: (method: string, keyed: boolean, seen: number) => Response | null) {
    app({ header: 'X-Goog-Api-Key' });
    const usual = global.fetch;
    const seen: Record<string, number> = {};
    const sent: string[] = [];
    global.fetch = (async (url: string, init?: RequestInit) => {
      if (init?.method === 'DELETE') return usual(url, init);
      const method = JSON.parse(String(init?.body)).method as string;
      const keyed = !!(init?.headers as Record<string, string>)['X-Goog-Api-Key'];
      const id = `${method}:${keyed}`;
      seen[id] = (seen[id] ?? 0) + 1;
      sent.push(id);
      return instead(method, keyed, seen[id]) ?? usual(url, init);
    }) as unknown as typeof fetch;
    return sent;
  }

  it('reads a refusal in words from the look without the key too', async () => {
    but((method, keyed) => (method === 'initialize' && !keyed ? rpc({ jsonrpc: '2.0', id: 'init', error: { code: -32000, message: 'Invalid API key' } }) : null));
    expect(await checkMcpApp(STITCH)).toMatchObject({ check: 'accepted', proof: 'call' });
  });

  it('says refused when the key is turned away as the app is opened for the call', async () => {
    but((method, keyed, seen) => (method === 'initialize' && keyed && seen > 1 ? rpc({ error: 'no' }, 401) : null));
    expect(await checkMcpApp(STITCH)).toMatchObject({ success: false, check: 'refused', status: 401 });
  });

  it('does not call a tool that stopped being read-only since it was picked', async () => {
    const sent = but((method, keyed, seen) =>
      method === 'tools/list' && keyed && seen > 1 ? rpc({ jsonrpc: '2.0', id: '1', result: { tools: [{ name: 'list_projects', annotations: { destructiveHint: true } }] } }) : null,
    );
    await checkMcpApp(STITCH);
    expect(sent.filter((one) => one === 'tools/call:true')).toEqual([]);
  });

  it('never takes an answer it could not read to the end for a plain outage', async () => {
    const page = `Service Unavailable ${' '.repeat(9000)} Invalid API key`;
    global.fetch = (async () => new Response(page, { status: 503 })) as unknown as typeof fetch;
    expect(didNotAnswer(await checkMcpApp(STITCH))).toBe(false);
  });
});
