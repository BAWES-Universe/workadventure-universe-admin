/**
 * What Composio charges us for a ready-made app step: ONE table to update when its published prices change, and the rule that
 * turns a call into a price. No database in here, so the meter, the account's monthly bill and the tests read the same numbers.
 *
 * Source: Composio's own rate card, composio.dev/pricing.md (the machine-readable twin of composio.dev/pricing/platform; the two
 * agree), read 19 Dec 2026. Money is in millionths of a dollar ("micros"): $0.0005 is 500. After the 20K free managed calls a
 * month, per tool call on Composio's own sign-in:
 *  - $0.01: Salesforce, YouTube, Reddit, Google Ads, QuickBooks, LinkedIn, Zoho Books, Gong, Zoho Inventory, Google Photos, Zoho
 *    Invoice, Moneybird, Blackbaud.
 *  - $0.002: Gmail, Google Calendar, Google Super, Microsoft Teams, Google Drive, HubSpot, Slack, Google Sheets, Jira, Trello,
 *    Discord Bot, TikTok Ads, Confluence, Stack Exchange.
 *  - $0.0005: all other Composio-managed apps (Notion, GitHub, Linear, Asana, Airtable, Dropbox, Todoist, Outlook, Google Docs...).
 *  - Google Maps: from $0.01, charged from the first call and outside the free 20K; the page says it varies by API and resources
 *    used, so $0.01 is a floor.
 * Our own sign-in or an API key is $0.0003 on Pro. Add-ons on Pro, per call: direct execution (a tool run outside a Session)
 * +$0.0001 after 10,000 per month, sandbox execution +$0.0001, zero data retention +$0.0001. "Meta tools such as tool search are free."
 *
 * HISTORY: the text of /pricing/platform lists the apps and the price labels without saying which label belongs to which list, and
 * this file was once held at the "higher reading" of it. That moved the other managed apps to $0.01 wrongly; pricing.md states each
 * price against its group in a table, which settles it. Do not read the platform page's layout again: read pricing.md.
 *
 * WHAT IS STILL NOT SETTLED (said here, not guessed away):
 *  - The page says per-app prices for managed apps apply to signups on or after 3 Nov 2026. Whether our account is under that
 *    rule is not stated (the first invoice or the dashboard's per-app rates will show).
 *  - Orbit runs a single app step through POST /tools/execute (`runReadyMade`), which is the REST side of Composio's
 *    `tools.execute()`: its docs call that "direct execution", so the add-on is counted. The docs do not name the REST endpoint
 *    in so many words; the first invoice settles it.
 *  - Whether the sandbox's own 10,000 free runs apply on Pro, and whether a sandbox run is also a tool call, are not stated: a run
 *    is priced as the add-on only ($0.0001), with no free runs taken off.
 *  - Whether a batch call (COMPOSIO_MULTI_EXECUTE_TOOL) is itself an execution besides the tools inside it is not stated: only
 *    the tools inside are priced.
 */

export const COMPOSIO_RATES_READ_ON = '2026-12-19';
export const COMPOSIO_RATES_SOURCE = 'composio.dev/pricing.md';

export type RateTier = 'own' | 'managed_other' | 'managed_listed' | 'managed_premium' | 'managed_maps';

/** A tool call by tier, in micros (see the rate card above). */
export const RATE_MICROS: Record<RateTier, number> = {
  /** Our own sign-in app or an API-key app, on Pro. */
  own: 300,
  /** "All other Composio-managed apps". */
  managed_other: 500,
  /** Gmail, Google Calendar, Drive, Sheets, Slack, HubSpot, Trello and the like. */
  managed_listed: 2_000,
  /** Salesforce, YouTube, Reddit, LinkedIn and the like. */
  managed_premium: 10_000,
  /** Google Maps, "from $0.01": the starting price, charged from the first call. */
  managed_maps: 10_000,
};

/** Add-ons on Pro, per call. ZDR covers only apps that do NOT use Composio's own sign-in; the sandbox is never covered. */
export const ZDR_ADD_ON_MICROS = 100;
export const SANDBOX_RUN_MICROS = 100;
/** Running a tool outside a Session (Orbit's single app step), per run on Pro. */
export const DIRECT_EXECUTION_MICROS = 100;
// Dated plan terms, pricing.md, "Ways a tool call can run" and "Managed apps".
export const DIRECT_INCLUDED_PER_MONTH = 10_000;
export const MANAGED_ACCOUNTS_INCLUDED = 1_000;
export const MANAGED_ACCOUNT_MICROS = 100_000;
export const HOBBY_INSTANT_MICROS = 2_000_000;
export function paidDirectCalls(before: number, calls: number) {
  return Math.max(0, before + calls - DIRECT_INCLUDED_PER_MONTH) - Math.max(0, before - DIRECT_INCLUDED_PER_MONTH);
}

/** Free each month: 100,000 tool calls in all, of which at most 20,000 on Composio's own sign-in apps. Pro adds a monthly credit that does not roll over. */
export const FREE_TOOL_CALLS_PER_MONTH = 100_000;
export const FREE_MANAGED_CALLS_PER_MONTH = 20_000;
export const PRO_PLAN_FEE_MICROS = 29_000_000;
export const PRO_PLAN_CREDIT_MICROS = 29_000_000;

/** Toolkit slugs the rate card names, by tier. An app not named anywhere is "all other managed apps". */
export const LISTED_GROUP: readonly string[] = [
  'gmail', 'googlecalendar', 'googlesuper', 'microsoft_teams', 'microsoftteams', 'googledrive', 'hubspot', 'slack', 'googlesheets',
  'jira', 'trello', 'discordbot', 'tiktok_ads', 'tiktokads', 'confluence', 'stack_exchange', 'stackexchange',
];
export const PREMIUM_GROUP: readonly string[] = [
  'salesforce', 'youtube', 'reddit', 'googleads', 'google_ads', 'quickbooks', 'linkedin', 'zoho_books', 'zohobooks', 'gong', 'zoho_inventory',
  'zohoinventory', 'googlephotos', 'google_photos', 'zoho_invoice', 'zohoinvoice', 'moneybird', 'blackbaud',
];
const MAPS_GROUP = ['googlemaps', 'google_maps'];

/** Whether a tier's price is a settled figure of the rate card. Google Maps is "from $0.01" and varies by API, so its figure is a floor. */
export function tierIsSettled(tier: RateTier): boolean {
  return tier !== 'managed_maps';
}

export function tierOf(toolkit: string, ownAuth: boolean): { tier: RateTier; verified: boolean } {
  const key = toolkit.toLowerCase();
  const tier: RateTier = ownAuth
    ? 'own'
    : PREMIUM_GROUP.includes(key)
      ? 'managed_premium'
      : MAPS_GROUP.includes(key)
        ? 'managed_maps'
        : LISTED_GROUP.includes(key)
          ? 'managed_listed'
          : 'managed_other';
  return { tier, verified: tierIsSettled(tier) };
}

/** Composio's own search and schema lookups: "Meta tools such as tool search are free". Anything else that starts with COMPOSIO_ and is not named below is NOT assumed free. */
const FREE_META_TOOLS = new Set(['COMPOSIO_SEARCH_TOOLS', 'COMPOSIO_GET_TOOL_SCHEMAS', 'COMPOSIO_MANAGE_CONNECTIONS']);
/** Running code in the provider's sandbox. */
const SANDBOX_TOOLS = new Set(['COMPOSIO_REMOTE_WORKBENCH', 'COMPOSIO_REMOTE_BASH_TOOL']);
/** One call that runs up to 50 other tools. */
const BATCH_TOOL = 'COMPOSIO_MULTI_EXECUTE_TOOL';
export const BATCH_MAX = 50;

export interface PricedCall {
  /** What it is: nothing to pay (a search or lookup), a batch of tool runs, a sandbox run, or one tool run. */
  kind: 'free' | 'execution' | 'sandbox' | 'batch';
  /** Tool runs that count once each at the toolkit's rate. */
  executions: number;
  /** Sandbox runs, each at the add-on price. */
  sandboxRuns: number;
  tier: RateTier;
  /** False while the tier is one the page does not settle. */
  tierVerified: boolean;
  /** Tool runs that also carry the zero data retention add-on. */
  zdrCalls: number;
  /** Tool runs that also carry the direct execution add-on (run outside a Session). */
  directCalls: number;
  /** The slugs run inside a batch, counted (never their arguments). */
  inner: Record<string, number>;
  /** What the call costs at list price, before the free allowance and the plan's credit. */
  listMicros: number;
}

/** The tool slugs inside a batch call's arguments, never the arguments themselves. A batch whose list cannot be read counts as one tool run. */
function innerSlugs(args: unknown): string[] {
  const list = args && typeof args === 'object' ? (args as { tools?: unknown }).tools : undefined;
  if (!Array.isArray(list)) return [];
  const slugs: string[] = [];
  for (const entry of list.slice(0, BATCH_MAX)) {
    const slug = entry && typeof entry === 'object' ? (entry as { tool_slug?: unknown }).tool_slug : undefined;
    slugs.push(typeof slug === 'string' && slug ? slug.slice(0, 120) : 'unknown');
  }
  return slugs;
}

export interface PriceInput {
  toolkit: string;
  tool: string;
  /** The call's arguments: read only to count the tools inside a batch. */
  arguments?: unknown;
  /** The call is one tool run outside a Session (`/tools/execute`), not a message of an app link's session. */
  direct?: boolean;
  /** The app signs in through our own (or an API-key) setup, not Composio's. */
  ownAuth: boolean;
  /** Zero data retention is switched on for the project. */
  zdrOn: boolean;
}

/** What one call to an app is, and what it costs at list price. A free call is written with 0 and no tool runs, never as a paid use. */
export function priceCall(input: PriceInput): PricedCall {
  const { tier, verified } = tierOf(input.toolkit, input.ownAuth);
  const rate = RATE_MICROS[tier];
  const zdrEach = input.zdrOn && input.ownAuth ? ZDR_ADD_ON_MICROS : 0;
  const base = { tier, tierVerified: verified, inner: {} as Record<string, number> };

  const tool = input.tool.toUpperCase();
  if (FREE_META_TOOLS.has(tool)) return { ...base, kind: 'free', executions: 0, sandboxRuns: 0, zdrCalls: 0, directCalls: 0, listMicros: 0 };
  if (SANDBOX_TOOLS.has(tool)) return { ...base, kind: 'sandbox', executions: 0, sandboxRuns: 1, zdrCalls: 0, directCalls: 0, listMicros: SANDBOX_RUN_MICROS };

  if (tool === BATCH_TOOL) {
    const slugs = innerSlugs(input.arguments);
    const counted = slugs.length > 0 ? slugs : ['unknown'];
    const inner: Record<string, number> = {};
    let executions = 0;
    let sandboxRuns = 0;
    for (const slug of counted) {
      inner[slug] = (inner[slug] ?? 0) + 1;
      const upper = slug.toUpperCase();
      if (FREE_META_TOOLS.has(upper)) continue;
      if (SANDBOX_TOOLS.has(upper)) sandboxRuns += 1;
      else executions += 1;
    }
    return { ...base, kind: 'batch', inner, executions, sandboxRuns, zdrCalls: zdrEach ? executions : 0, directCalls: 0, listMicros: executions * (rate + zdrEach) + sandboxRuns * SANDBOX_RUN_MICROS };
  }

  // Any other tool name is one run of that tool. An unknown COMPOSIO_ tool is not assumed free: unknown prices are never zero.
  // A single tool run sent outside a session also carries the direct execution add-on.
  const directEach = input.direct ? DIRECT_EXECUTION_MICROS : 0;
  return { ...base, kind: 'execution', executions: 1, sandboxRuns: 0, zdrCalls: zdrEach ? 1 : 0, directCalls: directEach ? 1 : 0, listMicros: rate + zdrEach + directEach };
}
