import { dollars } from '@/lib/costs-words';
import type { AppRow, CostCompleteness } from '@/lib/app-demand';

/** The plain words of the "Apps: use and demand" page, written once. Wording is only "Apps": never tool, MCP or connector. */

const plural = (value: number, one: string, many: string) => `${value.toLocaleString('en')} ${value === 1 ? one : many}`;

export const kindWords = (kind: AppRow['kind']): string => (kind === 'instant' ? 'Instant' : 'Their own account');

/** "3,210 uses · 240 people · Instant" */
export function usesLine(app: Pick<AppRow, 'uses' | 'people' | 'kind'>): string[] {
  return [plural(app.uses, 'use', 'uses'), plural(app.people, 'person', 'people'), kindWords(app.kind)];
}

/** The share of ended runs that failed, as "4%" ("<1%" for a few, never a false "0%" when some failed), or null when no ending is known. */
export function failedWords(app: Pick<AppRow, 'ended' | 'failed'>): string | null {
  if (app.ended === 0) return null;
  if (app.failed === 0) return '0% failed';
  const share = (app.failed / app.ended) * 100;
  return share < 1 ? '<1% failed' : `${Math.round(share)}% failed`;
}

/** "$118.40 to us · 4% failed". An App with no priced run says so instead of "$0.00". */
export function costLine(app: Pick<AppRow, 'costMicros' | 'unpriced' | 'ended' | 'failed' | 'uses'>): string[] {
  // A total that leaves some runs out says so, the same as the sheet does: it is never shown as the whole cost
  const cost = app.costMicros === null ? (app.uses > 0 ? 'No price yet' : 'Not used yet') : app.unpriced > 0 ? `${dollars(app.costMicros)} to us so far` : `${dollars(app.costMicros)} to us`;
  return [cost, failedWords(app)].filter((part): part is string => !!part);
}

export const runsOnWords = (route: AppRow['route']): string => (route === 'universe' ? 'Runs on Universe' : 'Runs on Composio');

/** The App key GitHub has on this page (the same key the ready-made list uses). */
export const GITHUB_APP_KEY = 'github';

/** Universe's own GitHub App on the Apps page (game #2041): the words of GitHub's row and its sheet, written once. */
export const githubAppWords = {
  /** Under the GitHub row until the App is made, and after. The row itself still says what it runs on: people who connected GitHub before still use that connection. */
  rowHintBefore: 'Tap to set up Universe’s GitHub App',
  rowHintAfter: 'New connections use Universe’s GitHub App',
  title: 'Universe’s GitHub App',
  button: 'Set up Universe’s GitHub App',
  /** Before it is made. */
  notMade: 'GitHub runs on the current App connection today. Set up Universe’s GitHub App so people connect GitHub through Universe. You press Create once on GitHub’s page, and GitHub connections people already made keep running as they do now.',
  /** Once it is made. */
  madeStatus: 'Set up',
  made: 'People connect GitHub through it, and their Bricks work on GitHub as them.',
  openOnGitHub: 'Open on GitHub',
  /** Under "Runs on" once it is made: the choice below is for the older connections only. */
  runsOnOnly: 'Only for GitHub connections people made before.',
  /** The Universe choice's line once it is made, instead of "no version of our own yet". */
  universeLine: 'New connections use Universe’s GitHub App above.',
} as const;

/** The detail line of an App's sheet: "412 uses · 96 people · 4% failed, all refunded". */
export function sheetLine(app: AppRow): string {
  const failed = failedWords(app);
  const refunded = app.failed > 0 ? (app.allFailedRefunded ? 'all refunded' : null) : null;
  return [plural(app.uses, 'use', 'uses'), plural(app.people, 'person', 'people'), failed && (refunded ? `${failed}, ${refunded}` : failed)].filter((part): part is string => !!part).join(' · ');
}

/** A route's cost: unknown is never shown as $0.00, and a partly known cost says so. */
function routeCost(side: { costMicros: number | null; unpriced: number }): string {
  if (side.costMicros === null) return 'No price yet';
  return side.unpriced > 0 ? `${dollars(side.costMicros)} so far, ${plural(side.unpriced, 'run has', 'runs have')} no price yet` : dollars(side.costMicros);
}

/** What the last days cost us on each route, for the sheet. */
export function byRouteLine(app: AppRow): string | null {
  const parts: string[] = [];
  for (const [route, label] of [['composio', 'Composio'], ['universe', 'Universe']] as const) {
    const side = app.byRoute[route];
    if (side.uses > 0) parts.push(`${routeCost(side)} on ${label} (${plural(side.uses, 'use', 'uses')})`);
  }
  return parts.length > 0 ? parts.join(' · ') : null;
}

export const askedLine = (row: { times: number; people: number }): string => `${plural(row.times, 'time', 'times')} · by ${plural(row.people, 'person', 'people')}`;

export const dayWords = (iso: string): string => new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });

/** The label under the headline cost: a total that is a part of the cost says so, and one built on estimates says that. Never the plain label for a part. */
export function costTotalLabel(cost: CostCompleteness): string {
  if (cost.state === 'incomplete') return 'cost to us so far';
  if (cost.state === 'correcting') return 'cost to us (being corrected)';
  return cost.state === 'estimated' ? 'cost to us (partly estimated)' : 'cost to us';
}

/** What the headline leaves out or has estimated, in words, or null when it is whole and measured. */
export function costTotalNote(cost: CostCompleteness): string | null {
  const parts: string[] = [];
  if (cost.unpriced > 0) parts.push(`${plural(cost.unpriced, 'use has', 'uses have')} no price yet`);
  if (cost.notCounted > 0) parts.push(`${plural(cost.notCounted, 'run is', 'runs are')} not in this total yet (still being settled)`);
  const fixing = cost.mismatched > 0 ? `${plural(cost.mismatched, 'run is', 'runs are')} counted at a figure that differs from the provider’s own, and will be corrected` : null;
  // Runs that are counted at a wrong figure are in the total, so they never make it "only part of it": that is said of the ones that are not in it
  if (parts.length > 0) return `The cost so far is only part of it: ${parts.join(' and ')}.${fixing ? ` Also, ${fixing}.` : ''}`;
  if (fixing) return `${fixing[0].toUpperCase()}${fixing.slice(1)}.`;
  if (cost.estimated > 0) return `${plural(cost.estimated, 'use is', 'uses are')} priced with our estimate until the provider’s own figure is in.`;
  return null;
}

/** What an App's sheet says about its own sign-in, which is chosen on the App's page (connectWords). */
export const signInWords = {
  /** Under "Runs on" while the own sign-in is picked: the choice there is for the older connections only. */
  runsOnOnly: (app: string) => `Only for ${app} connections people made before.`,
  note: (app: string) => `New sign-ins go straight to ${app}, and people see “No Universe fee. ${app} may charge you.” People who already connected ${app} keep the connection they have. You can move it back any time.`,
  backNote: (app: string) => `New sign-ins use Composio again. People who signed in on ${app}’s own page keep that connection. You can move it back any time.`,
} as const;

/** The page of one App: "How should people's accounts connect?" */
export const connectWords = {
  open: 'How people’s accounts connect',
  people: (n: number) => (n === 0 ? 'Nobody has connected it yet' : n === 1 ? '1 person uses it' : `${n.toLocaleString('en')} people use it`),
  newApp: 'New App, not connected yet',
  working: 'Working',
  notWorking: 'Not working',
  question: (app: string) => `How should people’s ${app} accounts connect?`,
  same: (app: string) => `People do the same either way: tap Connect, sign in to their own ${app} once, done.`,
  straight: (app: string) => `Straight to ${app}`,
  straightLine: (app: string) => `Uses ${app}’s own MCP link. No company in between.`,
  costsNothing: 'Costs Universe nothing',
  nothingToRenew: 'Nothing for you to set up or renew',
  changes: 'Reads, adds and changes',
  reads: 'Reads only',
  composio: 'Through Composio',
  composioLine: 'The company that connects most of our Apps. For Apps with no MCP link, or when theirs works less well.',
  eachUse: 'Each use costs Universe a small amount',
  usesThisMonth: (n: number) => `${n.toLocaleString('en')} ${n === 1 ? 'use' : 'uses'} this month`,
  noFee: 'No Universe fee for the people using it',
  checked: (when: string) => `Checked ${when}`,
  checking: 'Checking…',
  keep: (n: number) =>
    n === 0
      ? 'This is for new connections, and you can switch back any time.'
      : `${n === 1 ? 'The 1 person already connected keeps what they have' : `The ${n.toLocaleString('en')} people already connected keep what they have`}. This is for new ones, and you can switch back any time.`,
  linkLabel: (app: string) => `${app}’s website or MCP link`,
  useLink: 'Check and use it',
  found: (app: string) => `We found this link. Check it is ${app}’s own, then use it.`,
  useFound: 'Use this link',
  elsewhere: (host: string) => `The sign-in page is on one site and each sign-in finishes at another: ${host}. Use it only if you trust that.`,
  codesFor: (link: string) => `These codes are for ${link}.`,
  codesGoTo: (host: string) => `Universe sends them to ${host}.`,
  checkFailed: 'Could not check the link.',
  checkAgain: 'Check again',
  changeLink: 'Change the link',
  noLink: (app: string) => `No MCP link on that website. Paste the MCP link from ${app}’s help pages.`,
  noSignIn: (app: string) => `We couldn’t find a sign-in at this address. Check it in ${app}’s help pages.`,
  takesKey: (app: string) => `${app}’s link asks for a key, not a sign-in. People can add it with “Add a custom App”.`,
  notPublic: 'That isn’t a public web address. Check it and try again.',
  insecure: 'This address isn’t secure. Others could read what is sent to it, including sign-ins.',
  useAnyway: 'Use it anyway',
  failed: 'Could not save. Try again.',
  loadFailed: 'Could not load this App.',
  tryAgain: 'Try again',
  notFound: 'People don’t connect their own account to this App.',
  endedTitle: (app: string) => `${app} stopped accepting Universe’s codes`,
  endedLine: (app: string) => `New sign-ins to ${app} fail until new codes are added.`,

  registerTitle: (app: string) => `${app} wants Universe to register first`,
  registerLine: 'A few Apps do. You do it once, for everyone. People still just tap Connect.',
  brickTitle: (brick: string) => `${brick} can do this with you`,
  brickLine: (app: string) => `It opens ${app}’s page and fills in the form. You sign in and press Create.`,
  brickStart: (brick: string) => `Start with ${brick}`,
  /** Put in the chat with their Brick, unsent. The codes stay on the screen: they are never written into a chat. */
  askBrick: (given: { app: string; developerUrl: string | null; name: string; logo: string | null; returnAddress: string | null; page: string | null }) =>
    [
      `Help me register Universe with ${given.app}, so people can connect their ${given.app} accounts.`,
      given.developerUrl ? `Open ${given.developerUrl} on your computer and start a new sign-in (OAuth) app.` : `Find ${given.app}’s page for developers, open it on your computer and start a new sign-in (OAuth) app.`,
      'Fill in the form:',
      `Name: ${given.name}`,
      given.logo && `Logo: ${given.logo}`,
      given.returnAddress && `Return address: ${given.returnAddress}`,
      'Stop before Create. I’ll sign in and press it myself.',
      `Don’t write the Client ID or secret in this chat: leave them on the screen and I’ll paste them into Orbit${given.page ? `: ${given.page}` : '.'}`,
    ]
      .filter(Boolean)
      .join('\n'),
  yourself: 'Or do it yourself',
  openPage: (app: string) => `Open ${app}’s page for developers`,
  findPage: (app: string) => `It is usually linked from ${app}’s help pages.`,
  open_: 'Open',
  pasteThere: 'Paste these there',
  pasteThereLine: 'Universe’s name, logo and return address',
  copyAll: 'Copy all',
  copied: 'Copied',
  codes: (app: string) => `Paste back the two codes ${app} gives you`,
  codesLine: (app: string) => `${app} calls them Client ID and Client secret`,
  paste: 'Paste',
  clientId: 'Client ID',
  clientSecret: 'Client secret',
  save: 'Save',
  keepReadyMade: 'Keep using Composio for now',
  ends: (app: string) => `If ${app} ever ends those codes, Orbit tells you and links back here. Nobody has to remember a date.`,
} as const;

/** The search over every App, used or not. */
export const findWords = {
  label: 'Search Apps',
  placeholder: 'Search any App',
  found: 'Found',
  none: 'No App with that name.',
  failed: 'Could not search. Try again.',
  looking: 'Looking…',
} as const;
