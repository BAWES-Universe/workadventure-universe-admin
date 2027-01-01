/**
 * The pure rules of the provider's list of Apps (lib/provider-apps): groups, names, how each App connects, duplicates, search words, the
 * key fields read from the provider's answer, and the pricing and sorting rules that depend on them. No database and no provider.
 */
import sample from '../fixtures/provider-apps-sample.json';
import details from '../fixtures/provider-app-details.json';
import { groupsOf, GROUPS, GROUP_KEYS } from '@/lib/provider-apps/groups';
import { cleanName, cleanBlurb, connectOf, duplicatesOf, effectiveConnect, fullNameKeyOf, keySchemeOf, nameKeyOf, rowFrom, slugKeyOf } from '@/lib/provider-apps/values';
import { closeNames, editDistance, likeEscape, queryWords } from '@/lib/provider-apps/search';
import { APP_KEY, isAppKey } from '@/lib/provider-apps/key';
import { resolveFrom, pricedOwn, capExemptConnection } from '@/lib/provider-apps/resolve';
import { readAppDetail } from '@/lib/app-adapter/composio';
import { acceptSorterPick, asksFirstApp, movesMoneyOrPosts, sortAction } from '@/lib/app-actions/sort';
import { readyMadeSettingsSchema } from '@/lib/app-adapter/settings';
import { scrubKeyRequest } from '@/lib/sentry-private';
import { askKey } from '@/lib/app-demand';
import { tierOf } from '@/lib/composio-rates';

jest.mock('@/lib/db', () => ({ prisma: {} }));

const rows = (sample as unknown[]).map((item, index) => rowFrom(item, index)).filter((entry): entry is NonNullable<typeof entry> => entry !== null);
const row = (key: string) => rows.find((entry) => entry.key === key)!;

describe('groups', () => {
  it('has the 15 groups with plain names', () => {
    expect(GROUPS).toHaveLength(15);
    expect(GROUPS.map((group) => group.name)).toEqual(['Email & chat', 'Social media', 'Docs & files', 'Calendar', 'Sales & CRM', 'Marketing', 'Design & media', 'Projects', 'Money', 'Support', 'Data', 'Search', 'AI', 'Developer', 'Other']);
  });

  it('folds provider categories into groups, several when it fits, and Other when none', () => {
    expect(groupsOf(['email'])).toEqual(['email-chat']);
    expect(groupsOf(['email newsletters'])).toEqual(['email-chat', 'marketing']);
    expect(groupsOf(['social media accounts', 'social media marketing'])).toEqual(['social', 'marketing']);
    expect(groupsOf(['scheduling & booking'])).toEqual(['calendar']);
    expect(groupsOf(['payment processing', 'ecommerce'])).toEqual(['money']);
    expect(groupsOf(['proposal & invoice management'])).toEqual(['money']);
    expect(groupsOf(['ai agents', 'ai models'])).toEqual(['ai']);
    expect(groupsOf(['artificial intelligence'])).toEqual(['ai']);
    expect(groupsOf(['AI'])).toEqual(['ai']);
    expect(groupsOf(['web search', 'search engines'])).toEqual(['search']);
    expect(groupsOf(['web search', 'payment processing', 'social media'])).toEqual(['social', 'money', 'search']);
    expect(groupsOf(['aim trainers'])).toEqual(['other']);
    expect(groupsOf(['model context protocol'])).toEqual(['developer']);
    expect(groupsOf(['ads & conversion'])).toEqual(['marketing']);
    expect(groupsOf(['gaming', 'fitness'])).toEqual(['other']);
    expect(groupsOf([])).toEqual(['other']);
    expect(GROUP_KEYS).toContain('other');
  });

  it('matches short words as whole words only', () => {
    // "ads" is not in "downloads", "ai" is not in "email" or "maintain", "crm" is its own word
    expect(groupsOf(['downloads'])).toEqual(['other']);
    expect(groupsOf(['maintain'])).toEqual(['other']);
    expect(groupsOf(['crm'])).toEqual(['sales']);
  });
});

describe('names, keys and descriptions', () => {
  it('drops a trailing MCP and tidies spaces, never leaving a name empty', () => {
    expect(cleanName('Metricool MCP')).toBe('Metricool');
    expect(cleanName('Metricool Mcp')).toBe('Metricool');
    expect(cleanName('  Google   Calendar ')).toBe('Google Calendar');
    expect(cleanName('MCP')).toBe('MCP');
    expect(cleanName('Mcpanda')).toBe('Mcpanda');
  });

  it('accepts keys that start with an underscore, in every check', () => {
    for (const key of ['_1password', '_2chat', '_2chat_mcp', 'gmail', 'google-calendar']) expect(APP_KEY.test(key)).toBe(true);
    for (const key of ['', 'Gmail', '-x', 'a b', 'x'.repeat(61), '../x']) expect(isAppKey(key)).toBe(false);
    expect(readyMadeSettingsSchema.safeParse({ apps: { _1password: { enabled: false } } }).success).toBe(true);
    expect(rowFrom({ slug: '_1password', name: '1Password', meta: {} }, 0)?.key).toBe('_1password');
  });

  it('keeps the provider key as the key, and cleans the shown name', () => {
    const app = row('metricool_mcp');
    expect(app.name).toBe('Metricool');
    expect(app.mcpName).toBe(true);
    expect(row('metricool_mcp').nameKey).toBe('metricool');
    expect(slugKeyOf('google_calendar')).toBe('googlecalendar');
  });

  it('uses the same name key as the asks for Apps by name', () => {
    for (const name of ['Google Calendar', 'Café Crème', '  Slack ', 'A'.repeat(80)]) expect(nameKeyOf(name.replace(/\s+/g, ' ').trim())).toBe(askKey(name.replace(/\s+/g, ' ').trim()));
  });

  it('cuts a description to 300 characters at a word, and never names the provider', () => {
    const long = `${'word '.repeat(100)}end`;
    const cut = cleanBlurb(long);
    expect(cut.length).toBeLessThanOrEqual(300);
    expect(cut.endsWith('…')).toBe(true);
    expect(cleanBlurb('Send mail with Composio today')).not.toMatch(/composio/i);
    expect(cleanBlurb('  short   one ')).toBe('short one');
  });

  it('reads the logo only from the logo host, over https', () => {
    expect(row('gmail').logoUrl).toBe('https://logos.composio.dev/api/gmail');
    const other = rowFrom({ slug: 'x', name: 'X', meta: { logo: 'https://evil.example/logo.png' } }, 0)!;
    expect(other.logoUrl).toBeNull();
    for (const logo of ['http://logos.composio.dev/a', 'https://user:pw@logos.composio.dev/a', 'https://logos.composio.dev:8443/a', 'not a link', '']) {
      expect(rowFrom({ slug: 'x', name: 'X', meta: { logo } }, 0)!.logoUrl).toBeNull();
    }
  });

  it('measures the logo address as it is written down, not as the provider sent it', () => {
    // 200 accented letters are 231 characters as sent and about 1,200 once written with %-escapes: too long to keep, so no logo
    const sent = `https://logos.composio.dev/api/${'é'.repeat(200)}`;
    expect(sent.length).toBeLessThanOrEqual(500);
    expect(rowFrom({ slug: 'x', name: 'X', meta: { logo: sent } }, 0)!.logoUrl).toBeNull();
    const fits = rowFrom({ slug: 'x', name: 'X', meta: { logo: `https://logos.composio.dev/api/${'é'.repeat(20)}` } }, 0)!.logoUrl;
    expect(fits).toBe(new URL(`https://logos.composio.dev/api/${'é'.repeat(20)}`).toString());
    expect(fits!.length).toBeLessThanOrEqual(500);
  });

  it('does not take the provider’s deprecated object for a flag, and leaves out what is not an App', () => {
    expect(rowFrom({ slug: 'old', name: 'Old', meta: {}, deprecated: { toolkitId: 'x' } }, 0)).not.toBeNull();
    expect(rowFrom(null, 0)).toBeNull();
    expect(rowFrom({ name: 'No key' }, 0)).toBeNull();
    expect(rowFrom({ slug: 'Bad Key', name: 'x' }, 0)).toBeNull();
    // The provider's own App about itself is not one for people
    expect(rowFrom({ slug: 'composio', name: 'Composio', no_auth: true, meta: {} }, 0)).toBeNull();
  });

  it('counts the actions the provider states, and never a made up number', () => {
    expect(rowFrom({ slug: 'a', name: 'A', meta: { tools_count: 61 } }, 0)!.actionsCount).toBe(61);
    expect(rowFrom({ slug: 'a', name: 'A', meta: { tools_count: -1 } }, 0)!.actionsCount).toBe(0);
    expect(rowFrom({ slug: 'a', name: 'A', meta: {} }, 0)!.actionsCount).toBe(0);
    // Past what the database keeps: not a real count
    expect(rowFrom({ slug: 'a', name: 'A', meta: { tools_count: 2_147_483_647 } }, 0)!.actionsCount).toBe(2_147_483_647);
    expect(rowFrom({ slug: 'a', name: 'A', meta: { tools_count: 2_147_483_648 } }, 0)!.actionsCount).toBe(0);
  });

  it('takes control characters (NUL above all) out of every text the provider sends', () => {
    const app = rowFrom({ slug: 'a', name: 'Bad\u0000 Name\u0007', auth_schemes: ['API_\u0000KEY', '\u0000'], composio_managed_auth_schemes: ['\u0000'], meta: { description: 'Line\u0000 one\u001F', categories: [{ name: 'pay\u0000ment' }, '\u0000'] } }, 0)!;
    const all = JSON.stringify(app);
    expect(all).not.toMatch(/\\u000|\\u001|\\u007f/i);
    expect(app).toMatchObject({ name: 'Bad Name', blurb: 'Line one', categories: ['payment'], groups: ['money'], authSchemes: ['API_KEY'], connect: 'key' });
  });

  it('replaces half of a character on its own (a lone surrogate) in every text the provider sends, and keeps a whole emoji', () => {
    const high = '\uD83D';
    const low = '\uDE00';
    const app = rowFrom({ slug: 'a', name: `Bad${high} Name 😀`, auth_schemes: [`API_KEY${low}`], composio_managed_auth_schemes: [], meta: { description: `Line${low} one${high}`, categories: [{ name: `pay${high}ment` }, `x${low}`] } }, 0)!;
    // As the database is sent it: no escaped half of a character anywhere in the JSON
    expect(JSON.stringify(app)).not.toMatch(/\\ud[89ab][0-9a-f]{2}(?!\\ud[c-f])|\\ud[c-f][0-9a-f]{2}/i);
    expect(app.name).toBe('Bad\uFFFD Name 😀');
    expect(app.nameKey).toBe('bad\uFFFD name 😀');
    expect(app.blurb).toBe('Line\uFFFD one\uFFFD');
    expect(app.categories).toEqual(['pay\uFFFDment', 'x\uFFFD']);
    expect(app.authSchemes).toEqual(['API_KEY\uFFFD']);
  });

  it('never cuts a character in half (an emoji is two units)', () => {
    const name = cleanName(`${'a'.repeat(254)}😀😀`);
    expect(Array.from(name)).toHaveLength(255);
    expect(name.endsWith('😀')).toBe(true);
    const blurb = cleanBlurb(`${'x'.repeat(298)}😀😀😀`);
    expect(blurb).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    expect(blurb).not.toMatch(/(^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/);
    expect(Array.from(blurb).length).toBeLessThanOrEqual(300);
    // 300 emoji are 300 characters (600 units): kept whole
    expect(cleanBlurb('😀'.repeat(300))).toBe('😀'.repeat(300));
  });
});

describe('how each App connects', () => {
  it('no sign-in is none, a managed sign-in is one tap, a key is a key, anything else needs setup', () => {
    expect(row('hackernews').connect).toBe('none');
    expect(row('gmail').connect).toBe('signIn');
    expect(row('stripe').connect).toBe('signIn');
    expect(row('serpapi').connect).toBe('key');
    expect(row('telegram').connect).toBe('key');
    expect(row('_1password').connect).toBe('key');
    expect(row('buffer').connect).toBe('setup');
    expect(row('twitter').connect).toBe('setup');
    expect(row('shopify').connect).toBe('setup');
  });

  it('makes a self-registering App one tap (the live check made its sign-in setup with no credentials), before a key', () => {
    expect(row('0xarchive_mcp').connect).toBe('signIn');
    expect(row('notion_mcp').connect).toBe('signIn');
    expect(row('memelord_mcp').connect).toBe('signIn');
    expect(row('rillet').connect).toBe('signIn');
    expect(connectOf({ noAuth: false, managed: [], authSchemes: ['DCR_OAUTH'] })).toBe('signIn');
    // No self-registering scheme: a key App stays a key App, and an OAuth-only one needs a setup
    expect(connectOf({ noAuth: false, managed: [], authSchemes: ['API_KEY', 'OAUTH2'] })).toBe('key');
    expect(connectOf({ noAuth: false, managed: [], authSchemes: ['OAUTH2'] })).toBe('setup');
  });

  it('picks the key scheme: an API key, then a bearer token, then a login', () => {
    expect(keySchemeOf(['BASIC', 'API_KEY'])).toBe('API_KEY');
    expect(keySchemeOf(['BASIC', 'BEARER_TOKEN'])).toBe('BEARER_TOKEN');
    expect(keySchemeOf(['BASIC'])).toBe('BASIC');
    expect(keySchemeOf(['OAUTH2'])).toBeNull();
  });

  it('makes a super admin’s own sign-in setup one tap, and leaves a key App a key App', () => {
    expect(effectiveConnect('setup', true)).toBe('signIn');
    expect(effectiveConnect('setup', false)).toBe('setup');
    // An App that needs no sign-in stays that, and a key App stays a key App, whatever setup is saved
    expect(effectiveConnect('none', true)).toBe('none');
    expect(effectiveConnect('key', true)).toBe('key');
    expect(effectiveConnect('key', true)).toBe('key');
    expect(effectiveConnect('none', false)).toBe('none');
  });
});

describe('one App shown for one name', () => {
  it('shows the better way to connect, then the one that is not an MCP one', () => {
    const hidden = duplicatesOf(rows);
    // github (one tap) beats github_mcp (key); notion and linear (one tap, provider-managed) tie with their self-registering twins, so the non-MCP one shows
    expect(hidden.get('github_mcp')).toBe('github');
    expect(hidden.get('notion_mcp')).toBe('notion');
    expect(hidden.get('linear_mcp')).toBe('linear');
    expect(hidden.has('github')).toBe(false);
    // 2chat: a key App and its twin that signs in with one tap (self-registering): the easier one shows, even though it is the MCP one
    expect(hidden.get('_2chat')).toBe('_2chat_mcp');
    expect(hidden.has('_2chat_mcp')).toBe(false);
  });

  it('groups by the whole name, so two long names that only start the same are two Apps', () => {
    const long = 'A very long name for an App that goes on past sixty characters of text';
    expect(nameKeyOf(`${long} one`)).toBe(nameKeyOf(`${long} two`));
    expect(fullNameKeyOf(`${long} one`)).not.toBe(fullNameKeyOf(`${long} two`));
    const a = { key: 'la', nameKey: fullNameKeyOf(`${long} one`), connect: 'signIn', mcpName: false, providerOrder: 1 };
    const b = { key: 'lb', nameKey: fullNameKeyOf(`${long} two`), connect: 'signIn', mcpName: false, providerOrder: 2 };
    expect(duplicatesOf([a, b]).size).toBe(0);
  });

  it('prefers the non-MCP one when both connect the same way, then the earlier in the provider’s order', () => {
    const a = { key: 'zz_mcp', nameKey: 'zz', connect: 'key', mcpName: true, providerOrder: 1 };
    const b = { key: 'zz', nameKey: 'zz', connect: 'key', mcpName: false, providerOrder: 9 };
    expect(duplicatesOf([a, b]).get('zz_mcp')).toBe('zz');
    const c = { key: 'yy_a', nameKey: 'yy', connect: 'signIn', mcpName: false, providerOrder: 5 };
    const d = { key: 'yy_b', nameKey: 'yy', connect: 'signIn', mcpName: false, providerOrder: 2 };
    expect(duplicatesOf([c, d]).get('yy_a')).toBe('yy_b');
    expect(duplicatesOf([a]).size).toBe(0);
  });

  it('shows one the provider’s list still holds before one it dropped, whatever the dropped one was', () => {
    const gone = { key: 'xx', nameKey: 'xx', connect: 'signIn', mcpName: false, providerOrder: 1, missing: true };
    const live = { key: 'xx_mcp', nameKey: 'xx', connect: 'key', mcpName: true, providerOrder: 9, missing: false };
    expect(duplicatesOf([gone, live]).get('xx')).toBe('xx_mcp');
    expect(duplicatesOf([gone, live]).has('xx_mcp')).toBe(false);
    // Both dropped: the usual order
    expect(duplicatesOf([gone, { ...live, missing: true }]).get('xx_mcp')).toBe('xx');
  });

  it('is stable whatever order the rows come in', () => {
    const forward = duplicatesOf(rows);
    const backward = duplicatesOf([...rows].reverse());
    expect([...forward].sort()).toEqual([...backward].sort());
  });
});

describe('search words', () => {
  it('reads what was typed as lower case words without accents', () => {
    expect(queryWords('  Google   Calendär ')).toEqual({ phrase: 'google calendar', tokens: ['google', 'calendar'] });
    expect(queryWords('a b c d e f g').tokens).toHaveLength(5);
    expect(queryWords('').tokens).toEqual([]);
  });

  it('keeps wildcards in what was typed as plain text', () => {
    expect(likeEscape('100%_done\\')).toBe('100\\%\\_done\\\\');
  });

  it('counts edits, with a swap of two letters as one', () => {
    expect(editDistance('calender', 'calendar', 2)).toBe(1);
    expect(editDistance('gogle', 'google', 2)).toBe(1);
    expect(editDistance('slcak', 'slack', 2)).toBe(1);
    expect(editDistance('abc', 'xyzxyz', 1)).toBeGreaterThan(1);
  });

  it('forgives typos in a name, nearest first, and not in a very short word', () => {
    const names = rows.map((entry) => ({ key: entry.key, nameKey: entry.nameKey }));
    expect(closeNames('gogle calender', names)).toEqual(['googlecalendar']);
    expect(closeNames('slcak', names)).toContain('slack');
    expect(closeNames('notoin', names)[0]).toBe('notion');
    expect(closeNames('zx', names)).toEqual([]);
    expect(closeNames('qqqqqq', names)).toEqual([]);
  });
});

describe('what the provider says about signing in', () => {
  it('reads the fields a person types for an App with their own key', () => {
    const detail = readAppDetail(details.serpapi as never);
    expect(detail.keyScheme).toBe('API_KEY');
    expect(detail.keyFields).toEqual([expect.objectContaining({ name: 'generic_api_key', label: 'API Key', secret: true, required: true })]);
    expect(detail.canSetUpOAuth).toBe(false);
    expect(detail.oauthCallbackUrl).toBeNull();
  });

  it('reads the provider’s own callback address for a sign-in setup, never an Orbit one', () => {
    const detail = readAppDetail(details.buffer as never);
    expect(detail.canSetUpOAuth).toBe(true);
    expect(detail.keyScheme).toBeNull();
    expect(detail.oauthCallbackUrl).toBe('https://backend.composio.dev/api/v1/auth-apps/add');
    expect(detail.oauthCallbackUrl).not.toMatch(/orbit|apps\/return/);
  });

  it('reads what else a setup needs beside the client ID and secret (an App that also wants a bearer token), and nothing for the usual App', () => {
    expect(readAppDetail(details.buffer as never).setupFields).toEqual([]);
    const twitter = readAppDetail((details as unknown as Record<string, never>).twitter);
    expect(twitter.canSetUpOAuth).toBe(true);
    expect(twitter.setupFields).toEqual([{ name: 'generic_id', label: 'Application Bearer Token', secret: true, hint: expect.stringContaining('Bearer Token') }]);
  });

  it('reads the setup from the OAuth 2 mode even when OAuth 1 is listed first, and from nothing when there is none', () => {
    const creation = (required: string[], redirect: string) => ({ auth_config_creation: { required: required.map((name) => ({ name, displayName: name, required: true })), optional: [{ name: 'oauth_redirect_uri', default: redirect }] } });
    const detail = readAppDetail({
      auth_config_details: [
        { mode: 'OAUTH1', fields: creation(['consumer_key', 'consumer_secret', 'one_only'], 'https://one.example/cb') },
        { mode: 'OAUTH2', fields: creation(['client_id', 'client_secret', 'two_only'], 'https://two.example/cb') },
      ],
    });
    expect(detail.canSetUpOAuth).toBe(true);
    expect(detail.oauthCallbackUrl).toBe('https://two.example/cb');
    expect(detail.setupFields.map((field) => field.name)).toEqual(['two_only']);
    const onlyOne = readAppDetail({ auth_config_details: [{ mode: 'OAUTH1', fields: creation(['consumer_key'], 'https://one.example/cb') }] });
    expect(onlyOne).toMatchObject({ canSetUpOAuth: false, oauthCallbackUrl: null, setupFields: [] });
  });

  it('survives an answer it cannot read', () => {
    expect(readAppDetail({})).toEqual({ keyScheme: null, keyFields: [], oauthCallbackUrl: null, canSetUpOAuth: false, setupFields: [], guideUrl: null });
    expect(readAppDetail({ auth_config_details: 'x', docs_url: 'http://insecure.example' }).guideUrl).toBeNull();
  });
});

describe('what a use costs', () => {
  const listed = (connect: string, authConfigId?: string) => resolveFrom('x', { key: 'x', name: 'X', connect, groups: ['other'], authSchemes: [], blurb: '', logoUrl: null, actionsCount: 0 } as never, authConfigId ? { authConfigId } : undefined)!;

  it('prices a key App and a super admin’s own setup at the own rate, and a managed App at the managed rate', () => {
    expect(pricedOwn(listed('key'), 'key')).toBe(true);
    expect(pricedOwn(listed('signIn', 'ac_1'), 'setup')).toBe(true);
    expect(pricedOwn(listed('signIn'), 'signIn')).toBe(false);
    expect(pricedOwn(listed('none'), 'none')).toBe(false);
    expect(pricedOwn(null, null)).toBe(false);
    expect(tierOf('serpapi', pricedOwn(listed('key'), 'key')).tier).toBe('own');
    expect(tierOf('gmail', pricedOwn(listed('signIn'), 'signIn')).tier).toBe('managed_listed');
    // How the connection was made wins over the App as it is now
    expect(pricedOwn(listed('signIn', 'ac_1'), 'signIn')).toBe(false);
    expect(pricedOwn(listed('signIn'), 'setup')).toBe(true);
    expect(pricedOwn(listed('signIn'), 'key')).toBe(true);
    expect(pricedOwn(listed('key'), 'signIn')).toBe(false);
    // A connection that recorded nothing was a sign-in: own only while a super admin's setup stands, never a key, even for an App that is a key App now
    expect(pricedOwn(listed('signIn', 'ac_1'), null)).toBe(true);
    expect(pricedOwn(listed('signIn'), null)).toBe(false);
    expect(pricedOwn(listed('key'), null)).toBe(false);
    expect(capExemptConnection(null)).toBe(false);
    expect(capExemptConnection('signIn')).toBe(false);
    expect(capExemptConnection('key')).toBe(true);
  });

  it('turns an App off or renames it from what a super admin set, without a row for an App the provider does not list', () => {
    expect(resolveFrom('k', null, undefined)).toBeNull();
    expect(resolveFrom('k', null, { name: 'Mine' })).toMatchObject({ name: 'Mine', connect: 'signIn', enabled: true, fromProvider: false });
    expect(listed('signIn')).toMatchObject({ enabled: true });
    expect(resolveFrom('x', { key: 'x', name: 'X', connect: 'key', groups: [], authSchemes: [] } as never, { enabled: false, name: 'Renamed' })).toMatchObject({ enabled: false, name: 'Renamed' });
  });
});

describe('money and public posting ask first (D2)', () => {
  it('knows the words, whole words only', () => {
    for (const slug of ['STRIPE_CREATE_CHARGE', 'STRIPE_REFUND_PAYMENT', 'WISE_CREATE_TRANSFER', 'X_CREATE_POST', 'TWITTER_CREATION_OF_A_TWEET', 'META_ADS_CREATE_CAMPAIGN', 'SHOP_GET_ORDER', 'DEX_SWAP_TOKENS', 'EXCHANGE_WITHDRAW_FUNDS', 'EXCHANGE_PLACE_TRADE', 'SHOP_START_CHECKOUT', 'BANK_LIST_TRANSACTIONS', 'BANK_TRANSACT']) {
      expect(movesMoneyOrPosts(slug)).toBe(true);
    }
    for (const slug of ['GMAIL_FETCH_EMAILS', 'STRIPE_GET_BALANCE', 'ORDERLY_GET_THING', 'SHOP_POSTAGE_RATES', 'NOTION_SEARCH']) expect(movesMoneyOrPosts(slug)).toBe(false);
  });

  it('counts INVOICE only when the action makes or sends one', () => {
    expect(movesMoneyOrPosts('XERO_CREATE_INVOICE')).toBe(true);
    expect(movesMoneyOrPosts('XERO_SEND_INVOICE')).toBe(true);
    expect(movesMoneyOrPosts('XERO_GET_INVOICE')).toBe(false);
    expect(movesMoneyOrPosts('XERO_LIST_INVOICES')).toBe(false);
  });

  it('never lets a read-only tag beat the word in a money or social App', () => {
    expect(sortAction('stripe', 'STRIPE_GET_CHARGE', ['readOnlyHint'], ['money'])).toEqual({ heading: 'changesThings', source: 'name' });
    expect(sortAction('twitter', 'TWITTER_GET_POST', ['readOnlyHint'], ['social', 'marketing'])).toEqual({ heading: 'changesThings', source: 'name' });
    expect(sortAction('shopify', 'SHOPIFY_LIST_ORDERS', ['readOnlyHint'], ['money'])).toMatchObject({ heading: 'changesThings' });
    // A pure look-up in the same App stays a look-up
    expect(sortAction('stripe', 'STRIPE_GET_BALANCE', ['readOnlyHint'], ['money'])).toEqual({ heading: 'looksUp', source: 'tag' });
    // Not a money or social App: the tag stands
    expect(sortAction('blog', 'BLOG_GET_POST', ['readOnlyHint'], ['docs'])).toEqual({ heading: 'looksUp', source: 'tag' });
    expect(sortAction('blog', 'BLOG_GET_POST', ['readOnlyHint'])).toEqual({ heading: 'looksUp', source: 'tag' });
  });

  it('never loosens a stricter heading, and keeps the existing send and delete words', () => {
    expect(sortAction('stripe', 'STRIPE_DELETE_CHARGE', ['readOnlyHint'], ['money'])).toEqual({ heading: 'deletesOrSends', source: 'name' });
    expect(sortAction('stripe', 'STRIPE_CREATE_CHARGE', ['destructiveHint'], ['money'])).toMatchObject({ heading: 'deletesOrSends' });
    expect(sortAction('stripe', 'STRIPE_CREATE_CHARGE', ['createHint'], ['money'])).toMatchObject({ heading: 'changesThings' });
  });

  it('holds the sorter’s pick to it as well', () => {
    expect(acceptSorterPick('stripe', 'STRIPE_GET_CHARGE', 'looksUp', ['money'])).toBe('changesThings');
    expect(acceptSorterPick('stripe', 'STRIPE_MAKE_CHARGE', 'makesNew', ['money'])).toBe('changesThings');
    expect(acceptSorterPick('stripe', 'STRIPE_GET_BALANCE', 'looksUp', ['money'])).toBe('looksUp');
    expect(acceptSorterPick('blog', 'BLOG_GET_POST', 'looksUp', ['docs'])).toBe('looksUp');
    expect(acceptSorterPick('blog', 'BLOG_GET_POST', 'looksUp')).toBe('looksUp');
  });

  it('is only the money and social media groups', () => {
    expect(asksFirstApp(['money'])).toBe(true);
    expect(asksFirstApp(['docs', 'social'])).toBe(true);
    expect(asksFirstApp(['docs'])).toBe(false);
    expect(asksFirstApp(undefined)).toBe(false);
  });
});

describe('keys are kept out of error reports', () => {
  const event = () => ({ request: { url: 'https://orbit.example/api/me/apps/ready-made', data: '{"fields":{"generic_api_key":"sk-secret"}}', cookies: { a: 'b' }, headers: { authorization: 'x' }, query_string: 'a=1' } });

  it('takes the body, cookies and headers out of a report about connecting an App, and about a super admin’s setup', () => {
    for (const url of ['https://orbit.example/api/me/apps/ready-made', 'https://orbit.example/api/me/apps/ready-made?x=1', 'https://orbit.example/api/admin/provider-apps/buffer/setup']) {
      const scrubbed = scrubKeyRequest({ request: { ...event().request, url } });
      expect(JSON.stringify(scrubbed)).not.toMatch(/sk-secret|authorization/);
    }
  });

  it('takes them out of a report about a person’s own GitHub key too', () => {
    for (const url of ['https://orbit.example/api/me/apps/github/key', 'https://orbit.example/api/me/apps/github/repo-key?x=1']) {
      const scrubbed = scrubKeyRequest({ request: { url, data: '{"key":"sk-secret"}', headers: { authorization: 'x' } } });
      expect(JSON.stringify(scrubbed)).not.toMatch(/sk-secret|authorization/);
    }
  });

  it('leaves a report about another route alone', () => {
    const other = scrubKeyRequest({ request: { ...event().request, url: 'https://orbit.example/api/me/apps/directory' } });
    expect(JSON.stringify(other)).toMatch(/sk-secret/);
    const similar = scrubKeyRequest({ request: { ...event().request, url: 'https://orbit.example/api/me/apps/ready-made-things' } });
    expect(JSON.stringify(similar)).toMatch(/sk-secret/);
  });
});
