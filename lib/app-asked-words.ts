import type { AskedReport } from '@/lib/provider-apps/asks';

/** The plain words of the "Apps people asked for" page, written once. Wording is only "Apps": never tool, MCP or connector, never the provider's name. */

const people = (value: number) => `${value.toLocaleString('en')} ${value === 1 ? 'person' : 'people'}`;

export const askedBy = people;

export const askedWords = {
  title: 'Apps people asked for',
  intro: 'Some Apps need a one-time sign-in setup by you before anyone can use them. Set one up and everyone who asked is told it’s ready.',
  needsSetupTitle: 'Need a one-time setup',
  unknownTitle: 'Not in the list at all',
  nothingAsked: 'Nobody has asked for an App yet.',
  nothingUnknown: 'No names asked for in the last 90 days.',
  needs: 'One-time sign-in setup',
  needsOther: 'Cannot be set up here yet',
  done: 'Set up',
  setUp: 'Set up',
  setUpAgain: 'Change',
  refresh: 'Read the list now',
  refreshing: 'Reading the list…',
  refreshFailed: 'Could not read the list. Try again in a moment.',
  refreshHeld: (listed?: number, kept?: number) =>
    `The list came back much shorter${typeof listed === 'number' && typeof kept === 'number' ? ` (${listed.toLocaleString('en')} Apps, against ${kept.toLocaleString('en')} kept)` : ''} than the one kept, so it was not used and nothing changed. If it stays short for 6 hours and 3 reads in a row, it is taken.`,
  refreshBusy: 'The list is being read already. Try again in a moment.',
  refreshDone: 'The list is up to date.',
  oneTime: 'Once, for everyone in Universe.',
  stepOpen: 'Open the App’s developer page and register Universe.',
  stepAddress: 'Paste this as the return address:',
  noAddress: 'The App’s provider did not say what address to register. Check the App’s developer page.',
  clientId: 'Client ID',
  clientSecret: 'Client secret',
  secretNote: 'Typed once and sent on. It is never shown again or kept by Universe.',
  save: 'Save and test',
  saving: 'Saving…',
  copy: 'Copy',
  copied: 'Copied',
  cannotHere: 'This App cannot be set up here yet.',
  saved: (told: number) => (told > 0 ? `Done. ${people(told)} who asked will be told it’s ready.` : 'Done. It is ready for everyone.'),
} as const;

/** "3 people · 1 still waiting"; once nobody is waiting, "all told" only when the Brick said each note went out, else how many were told so far. */
export function askedLine(row: Pick<AskedReport['needsSetup'][number], 'people' | 'waiting' | 'told'>): string[] {
  const waiting = row.waiting > 0 && row.waiting !== row.people ? `${row.waiting.toLocaleString('en')} still waiting` : '';
  const told = row.waiting === 0 ? (row.told >= row.people ? 'all told' : `${row.told.toLocaleString('en')} of ${row.people.toLocaleString('en')} told`) : '';
  return [people(row.people), waiting || told].filter(Boolean);
}
