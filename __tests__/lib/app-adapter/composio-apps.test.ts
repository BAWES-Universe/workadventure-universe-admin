import { createComposioAdapter, forgetKeyAuthConfigs, forgetManagedAuthConfigs } from '@/lib/app-adapter/composio';
import { AdapterError } from '@/lib/app-adapter';

/** The provider's list of Apps and the key and setup calls, against a pretend server. */
const answer = (body: unknown, status = 200, headers: Record<string, string> = {}) => ({ ok: status < 400, status, json: async () => body, headers: { get: (name: string) => headers[name.toLowerCase()] ?? null } }) as unknown as Response;

describe('reading the provider’s list of Apps', () => {
  const calls: { url: string; init: RequestInit }[] = [];
  const make = (replies: Response[]) =>
    createComposioAdapter({
      apiKey: 'secret-key',
      authConfigFor: async () => null,
      sleep: async () => undefined,
      fetchImpl: (async (url: string, init: RequestInit) => {
        calls.push({ url, init });
        const next = replies.shift();
        if (!next) throw new Error('no more replies');
        return next;
      }) as unknown as typeof fetch,
    });
  beforeEach(() => {
    calls.length = 0;
    forgetKeyAuthConfigs();
    forgetManagedAuthConfigs();
  });

  it('reads every page with the cursor, 1,000 at a time, with the key in the header only', async () => {
    const adapter = make([answer({ items: [{ slug: 'a' }, { slug: 'b' }], next_cursor: 'c2' }), answer({ items: [{ slug: 'c' }], next_cursor: 'c3' }), answer({ items: [{ slug: 'd' }], next_cursor: null })]);
    expect(await adapter.providerApps!()).toEqual([{ slug: 'a' }, { slug: 'b' }, { slug: 'c' }, { slug: 'd' }]);
    expect(calls.map((call) => call.url)).toEqual([
      'https://backend.composio.dev/api/v3.1/toolkits?limit=1000',
      'https://backend.composio.dev/api/v3.1/toolkits?limit=1000&cursor=c2',
      'https://backend.composio.dev/api/v3.1/toolkits?limit=1000&cursor=c3',
    ]);
    expect((calls[0].init.headers as Record<string, string>)['x-api-key']).toBe('secret-key');
    expect(calls.every((call) => !call.url.includes('secret-key'))).toBe(true);
  });

  it('fails the whole read when any page fails, so a cut list is never taken for all of them', async () => {
    const adapter = make([answer({ items: [{ slug: 'a' }], next_cursor: 'c2' }), answer({ error: 'x' }, 500)]);
    await expect(adapter.providerApps!()).rejects.toBeInstanceOf(AdapterError);
    await expect(make([answer({ nothing: true })]).providerApps!()).rejects.toThrow('no list of Apps');
  });

  it('stops at a page that points back, and at too many pages', async () => {
    await expect(make([answer({ items: [], next_cursor: 'same' }), answer({ items: [], next_cursor: 'same' })]).providerApps!()).rejects.toThrow('points back');
    const endless = Array.from({ length: 21 }, (_, index) => answer({ items: [], next_cursor: `c${index}` }));
    await expect(make(endless).providerApps!()).rejects.toThrow('more pages');
  });

  it('reads how an App signs in, and says null for one the provider does not have', async () => {
    const adapter = make([answer({ auth_config_details: [{ mode: 'API_KEY', fields: { connected_account_initiation: { required: [{ name: 'generic_api_key', displayName: 'API Key', is_secret: true }], optional: [] } } }] }), answer({ error: 'x' }, 404), answer({ error: 'x' }, 500)]);
    expect(await adapter.providerAppDetail!('serpapi')).toMatchObject({ keyScheme: 'API_KEY', keyFields: [{ name: 'generic_api_key', secret: true, required: true }] });
    expect(calls[0].url).toBe('https://backend.composio.dev/api/v3.1/toolkits/serpapi');
    expect(await adapter.providerAppDetail!('nothing')).toBeNull();
    await expect(adapter.providerAppDetail!('broken')).rejects.toBeInstanceOf(AdapterError);
  });

  it('makes our own key setup once for an App and scheme, and connects the person’s account with their fields as typed', async () => {
    const adapter = make([
      answer({ items: [] }),
      answer({ auth_config: { id: 'ac_key' } }),
      answer({ id: 'ca_1', status: 'ACTIVE' }),
      // The second person: the setup is remembered, so only the account is made
      answer({ id: 'ca_2', status: 'INITIATED' }),
    ]);
    expect(await adapter.connectWithKey!({ person: 'p1', toolkit: 'serpapi', scheme: 'API_KEY', fields: { generic_api_key: 'KEY-1' } })).toEqual({ providerAccountId: 'ca_1', active: true });
    expect(calls[0].url).toBe('https://backend.composio.dev/api/v3.1/auth_configs?toolkit_slug=serpapi&is_composio_managed=false&limit=50');
    expect(JSON.parse(String(calls[1].init.body))).toEqual({ toolkit: { slug: 'serpapi' }, auth_config: { type: 'use_custom_auth', authScheme: 'API_KEY', credentials: {} } });
    expect(calls[2].url).toBe('https://backend.composio.dev/api/v3.1/connected_accounts');
    expect(JSON.parse(String(calls[2].init.body))).toEqual({ auth_config: { id: 'ac_key' }, connection: { user_id: 'p1', state: { authScheme: 'API_KEY', val: { generic_api_key: 'KEY-1' } } } });
    expect(await adapter.connectWithKey!({ person: 'p2', toolkit: 'serpapi', scheme: 'API_KEY', fields: { generic_api_key: 'KEY-2' } })).toEqual({ providerAccountId: 'ca_2', active: false });
    expect(calls).toHaveLength(4);
    // The setup made holds no secret of Universe's
    expect(JSON.stringify(JSON.parse(String(calls[1].init.body)))).not.toMatch(/KEY-/);
  });

  it('finds a key setup that is there instead of making another, only of the same scheme and not the provider’s own', async () => {
    const adapter = make([answer({ items: [{ id: 'ac_other', auth_scheme: 'OAUTH2' }, { id: 'ac_off', auth_scheme: 'API_KEY', status: 'DISABLED' }, { id: 'ac_found', auth_scheme: 'API_KEY', status: 'ENABLED' }] }), answer({ id: 'ca_9', status: 'ACTIVE' })]);
    await adapter.connectWithKey!({ person: 'p', toolkit: 'telegram', scheme: 'API_KEY', fields: { generic_api_key: 'k' } });
    expect(JSON.parse(String(calls[1].init.body)).auth_config).toEqual({ id: 'ac_found' });
  });

  it('looks a kept key setup up again when the provider no longer takes it, and sends the fields again only to a different one', async () => {
    const adapter = make([
      answer({ items: [{ id: 'ac_old', auth_scheme: 'API_KEY' }] }),
      answer({ id: 'ca_1', status: 'ACTIVE' }),
      // The kept setup was removed at the provider
      answer({ error: { message: 'Auth config not found' } }, 404),
      answer({ items: [{ id: 'ac_new', auth_scheme: 'API_KEY' }] }),
      answer({ id: 'ca_2', status: 'ACTIVE' }),
      // The next person: the new setup is the one kept
      answer({ id: 'ca_3', status: 'ACTIVE' }),
    ]);
    await adapter.connectWithKey!({ person: 'p1', toolkit: 'serpapi', scheme: 'API_KEY', fields: { generic_api_key: 'k1' } });
    expect(await adapter.connectWithKey!({ person: 'p2', toolkit: 'serpapi', scheme: 'API_KEY', fields: { generic_api_key: 'k2' } })).toEqual({ providerAccountId: 'ca_2', active: true });
    expect(JSON.parse(String(calls[4].init.body)).auth_config).toEqual({ id: 'ac_new' });
    await adapter.connectWithKey!({ person: 'p3', toolkit: 'serpapi', scheme: 'API_KEY', fields: { generic_api_key: 'k3' } });
    expect(calls).toHaveLength(6);
    expect(JSON.parse(String(calls[5].init.body)).auth_config).toEqual({ id: 'ac_new' });
  });

  it('does not send the fields twice when the kept key setup is still the one: it was the key that was refused', async () => {
    const adapter = make([
      answer({ items: [{ id: 'ac_k', auth_scheme: 'API_KEY' }] }),
      answer({ id: 'ca_1', status: 'ACTIVE' }),
      answer({ error: {} }, 422),
      answer({ items: [{ id: 'ac_k', auth_scheme: 'API_KEY' }] }),
    ]);
    await adapter.connectWithKey!({ person: 'p1', toolkit: 'serpapi', scheme: 'API_KEY', fields: { generic_api_key: 'k1' } });
    await expect(adapter.connectWithKey!({ person: 'p2', toolkit: 'serpapi', scheme: 'API_KEY', fields: { generic_api_key: 'bad' } })).rejects.toMatchObject({ status: 422 });
    expect(calls.filter((call) => call.url.endsWith('/connected_accounts'))).toHaveLength(2);
  });

  it('looks a kept managed sign-in setup up again when the provider no longer takes it', async () => {
    const adapter = make([
      answer({ items: [{ id: 'ac_m1' }] }),
      answer({ redirect_url: 'https://login.example/a', connected_account_id: 'ca_1' }),
      answer({ error: {} }, 400),
      answer({ items: [{ id: 'ac_m2' }] }),
      answer({ redirect_url: 'https://login.example/b', connected_account_id: 'ca_2' }),
    ]);
    await adapter.startConnect({ person: 'p1', toolkit: 'gmail', returnUrl: 'https://orbit.example/back', authConfigId: null });
    expect(await adapter.startConnect({ person: 'p2', toolkit: 'gmail', returnUrl: 'https://orbit.example/back', authConfigId: null })).toMatchObject({ providerAccountId: 'ca_2' });
    expect(JSON.parse(String(calls[4].init.body)).auth_config_id).toBe('ac_m2');
  });

  it('never puts the typed fields in an error, whatever the provider answers', async () => {
    const adapter = make([answer({ items: [{ id: 'ac_k', auth_scheme: 'API_KEY' }] }), answer({ error: { message: 'bad key KEY-SECRET-9' } }, 422)]);
    const failure = await adapter.connectWithKey!({ person: 'p', toolkit: 'serpapi', scheme: 'API_KEY', fields: { generic_api_key: 'KEY-SECRET-9' } }).catch((error) => error);
    expect(failure).toBeInstanceOf(AdapterError);
    expect(failure.status).toBe(422);
    expect(String(failure.message)).not.toContain('KEY-SECRET-9');
    expect(JSON.stringify(failure)).not.toContain('KEY-SECRET-9');
  });

  it('makes a sign-in setup from a developer app’s client id and secret, and answers only its id', async () => {
    const adapter = make([answer({ auth_config: { id: 'ac_buffer' } })]);
    expect(await adapter.makeOAuthConfig!({ toolkit: 'buffer', clientId: 'CID', clientSecret: 'CSECRET' })).toEqual({ authConfigId: 'ac_buffer' });
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ toolkit: { slug: 'buffer' }, auth_config: { type: 'use_custom_auth', authScheme: 'OAUTH2', credentials: { client_id: 'CID', client_secret: 'CSECRET' } } });
    await expect(make([answer({ auth_config: {} })]).makeOAuthConfig!({ toolkit: 'buffer', clientId: 'a', clientSecret: 'b' })).rejects.toThrow('no sign-in setup');
    const failure = await make([answer({ error: { message: 'CSECRET' } }, 400)]).makeOAuthConfig!({ toolkit: 'buffer', clientId: 'a', clientSecret: 'CSECRET' }).catch((error) => error);
    expect(JSON.stringify(failure) + String(failure.message)).not.toContain('CSECRET');
  });

  it('checks a setup is on, and removes one made a moment ago without ever throwing', async () => {
    expect(await make([answer({ id: 'ac_1', status: 'ENABLED' })]).authConfigIsOn!('ac_1')).toBe(true);
    expect(await make([answer({ id: 'ac_1', status: 'DISABLED' })]).authConfigIsOn!('ac_1')).toBe(false);
    expect(await make([answer({ id: 'ac_other', status: 'ENABLED' })]).authConfigIsOn!('ac_1')).toBe(false);
    calls.length = 0;
    const adapter = make([answer({ success: true })]);
    await adapter.dropAuthConfig!('ac_1');
    expect(calls[0]).toMatchObject({ url: 'https://backend.composio.dev/api/v3.1/auth_configs/ac_1', init: { method: 'DELETE' } });
    await expect(make([]).dropAuthConfig!('ac_1')).resolves.toBeUndefined();
  });

  it('removes a connected account and says whether it is gone, so a failure is tried again', async () => {
    calls.length = 0;
    await expect(make([answer({ success: true })]).endConnectedAccount!('ca_1')).resolves.toBe(true);
    expect(calls[0]).toMatchObject({ url: 'https://backend.composio.dev/api/v3.1/connected_accounts/ca_1', init: { method: 'DELETE' } });
    // Only the stored sign-in is removed: taking it back at the app too could end other connections of the same person there
    expect(calls[0].url).not.toContain('revoke_on_delete');
    // Already gone is gone
    await expect(make([answer({ error: {} }, 404)]).endConnectedAccount!('ca_1')).resolves.toBe(true);
    // A refusal says which, so one that needs a person is told from one to try again
    for (const status of [400, 401, 403, 500]) await expect(make([answer({ error: {} }, status)]).endConnectedAccount!('ca_1')).rejects.toMatchObject({ status });
    // Not reached at all
    await expect(make([]).endConnectedAccount!('ca_1')).rejects.toThrow();
  });

  it('lists one person’s accounts at one App, page after page, and never another’s', async () => {
    calls.length = 0;
    const item = (id: string, userId = 'p1', slug = 'gmail', createdAt: string | null = '2026-12-01T00:00:00Z') => ({ id, user_id: userId, toolkit: { slug }, created_at: createdAt });
    const adapter = make([answer({ items: [item('ca_1'), item('ca_other', 'p2'), item('ca_app', 'p1', 'slack')], next_cursor: 'c2' }), answer({ items: [item('ca_2', 'p1', 'gmail', null)] })]);
    await expect(adapter.listAccounts!({ person: 'p1', toolkit: 'gmail' })).resolves.toEqual([
      { id: 'ca_1', createdAt: Date.parse('2026-12-01T00:00:00Z') },
      { id: 'ca_2', createdAt: null },
    ]);
    expect(calls.map((call) => call.url)).toEqual([
      'https://backend.composio.dev/api/v3.1/connected_accounts?user_ids=p1&toolkit_slugs=gmail&limit=100',
      'https://backend.composio.dev/api/v3.1/connected_accounts?user_ids=p1&toolkit_slugs=gmail&limit=100&cursor=c2',
    ]);
    await expect(make([answer({})]).listAccounts!({ person: 'p1', toolkit: 'gmail' })).rejects.toThrow();
  });

  it('signs a person in to a self-registering App through a setup of its own kind with no credentials, when the provider has no managed one', async () => {
    const adapter = make([
      answer({ items: [] }),
      answer({ error: { slug: 'Auth_Config_DefaultAuthConfigNotFound' } }, 404),
      answer({ items: [{ id: 'ac_old', auth_scheme: 'OAUTH2' }] }),
      answer({ auth_config: { id: 'ac_dcr' } }, 201),
      answer({ redirect_url: 'https://login.example/x', connected_account_id: 'ca_1', expires_at: '2026-12-03T00:00:00Z' }),
      // The next person: the setup is remembered
      answer({ redirect_url: 'https://login.example/y', connected_account_id: 'ca_2', expires_at: '2026-12-03T00:00:00Z' }),
    ]);
    const started = await adapter.startConnect({ person: 'p1', toolkit: '_21risk_mcp', returnUrl: 'https://orbit.example/back', authConfigId: null });
    expect(started).toMatchObject({ redirectUrl: 'https://login.example/x', providerAccountId: 'ca_1' });
    expect(JSON.parse(String(calls[3].init.body))).toEqual({ toolkit: { slug: '_21risk_mcp' }, auth_config: { type: 'use_custom_auth', authScheme: 'DCR_OAUTH', credentials: {} } });
    expect(JSON.parse(String(calls[4].init.body))).toMatchObject({ auth_config_id: 'ac_dcr', user_id: 'p1' });
    await adapter.startConnect({ person: 'p2', toolkit: '_21risk_mcp', returnUrl: 'https://orbit.example/back', authConfigId: null });
    expect(calls).toHaveLength(6);
    expect(JSON.parse(String(calls[5].init.body))).toMatchObject({ auth_config_id: 'ac_dcr', user_id: 'p2' });
  });

  it('finds the self-registering setup that is there instead of making another, and fails on any other failure to make a managed one', async () => {
    const found = make([answer({ items: [] }), answer({ error: {} }, 404), answer({ items: [{ id: 'ac_dcr_old', auth_scheme: 'DCR_OAUTH', status: 'ENABLED' }] }), answer({ redirect_url: 'https://login.example/x', connected_account_id: 'ca_1' })]);
    await found.startConnect({ person: 'p', toolkit: 'notion_mcp', returnUrl: 'https://orbit.example/back', authConfigId: null });
    expect(JSON.parse(String(calls[3].init.body))).toMatchObject({ auth_config_id: 'ac_dcr_old' });
    await expect(make([answer({ items: [] }), answer({ error: {} }, 500)]).startConnect({ person: 'p', toolkit: 'other_mcp', returnUrl: 'https://orbit.example/back', authConfigId: null })).rejects.toBeInstanceOf(AdapterError);
  });

  it('runs a tool of an App that needs no sign-in with no account named, and refuses any other run without one', async () => {
    const adapter = make([answer({ successful: true, data: { ok: 1 }, log_id: 'l1' })]);
    expect(await adapter.use({ person: 'p', toolkit: 'hackernews', tool: 'HACKERNEWS_GET_ITEM', arguments: {}, providerAccountId: null, callId: 'c', noAccount: true })).toMatchObject({ ok: true });
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ user_id: 'p', arguments: {} });
    await expect(make([]).use({ person: 'p', toolkit: 'gmail', tool: 'GMAIL_X', arguments: {}, providerAccountId: null, callId: 'c' })).rejects.toThrow('connected account');
  });
});
