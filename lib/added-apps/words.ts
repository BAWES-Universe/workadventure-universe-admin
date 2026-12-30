import type { AddedAccess } from '@/lib/added-apps/values';

/** The words of "Added by us" on the super admin's Apps page, as the pictures Khalid said yes to have them (23 Dec; the address box 25 Dec). */
export const addedWords = {
  label: 'the Apps you added',
  title: 'Added by us',
  add: 'Add an App',
  edit: 'Edit',
  everyone: 'Everyone’s Bricks can offer it.',
  address: 'App website or MCP link',
  addressExample: 'linear.app',
  either: 'With a website, Universe looks for the MCP link and shows it to you before using it.',
  looking: 'Looking for its MCP link…',
  found: (name: string) => `Found ${name}’s MCP link`,
  useLink: 'Use this link',
  useTyped: 'Use the address as typed',
  checkKey: (host: string) => `Check the key with ${host}`,
  finishes: (host: string) => `Sign-ins finish at ${host}.`,
  elsewhere: (host: string) => `The sign-in page is on one site and each sign-in finishes at another: ${host}. Use it only if you trust that.`,
  notFound: 'No MCP link on this website',
  notFoundLine: 'The App may not have one yet, or only shows it after you sign in there. Paste the MCP link if you have it.',
  notPublic: 'That isn’t a public web address. Check it and try again.',
  lookFailed: 'We couldn’t look. Try again.',
  checking: 'Checking the address…',
  checkFailed: 'We couldn’t check it. Try again.',
  checkAgain: 'Check again',
  recheck: 'Check what it can do again',
  name: 'Name',
  company: 'Company (shown with the price)',
  blurb: 'Best for (Bricks read this to choose)',
  how: 'How people use it',
  ways: { signin: 'They sign in on its page', own_key: 'They add their own key', universe: 'With Universe’s key' } satisfies Record<AddedAccess, string>,
  nothingToConnect: 'Nothing to connect.',
  wayFixed: 'To change this, remove the App and add it again.',
  advanced: 'Advanced',
  advancedLine: 'Client ID, only if it gives you one',
  clientId: 'Client ID',
  clientSecret: 'Client secret',
  key: 'Universe’s key',
  keyLine: 'Kept in Orbit and never shown again.',
  keySaved: 'Saved',
  price: 'Price per use, from their Instant Apps credit',
  priceAfter: 'What it can do shows here once the address is reached.',
  priceLine:
    'You set these. People pay only when it works, and a paid action asks them first. Raise a price and it asks again. If the App costs more than this, Universe pays the difference. $0 is free, with no limit per person.',
  badPrice: 'Type each price as dollars, like 0.40, up to 100.',
  remove: 'Remove',
  removeYes: 'Yes, remove',
  removePaid: (name: string) => `${name} stops for everyone who uses it.`,
  removeOwn: (name: string) => `${name} leaves the list. People who already connected it keep their own connection.`,
  cancel: 'Cancel',
  save: 'Save',
  saving: 'Saving…',
  removing: 'Removing…',
  saveFailed: 'Could not save. Try again.',
  changed: 'This App changed while it was open. Close this and open it again.',
  addedAlready: 'This App was already added. Close this and change it from the list.',
  noSignIn: 'This App has no sign-in, so a Client ID can’t be saved for it.',
  /** The last line of a row. */
  used: (access: AddedAccess | 'none', actions: readonly { priceMicros: number }[]): string => {
    if (access === 'signin') return 'They sign in on its page';
    if (access === 'own_key') return 'Each person’s own key';
    if (access === 'none') return 'Nothing to sign in to';
    return actions.some((action) => action.priceMicros > 0) ? 'Universe’s key · paid per use' : 'Universe’s key · free';
  },
  /** Under the address, once it answered. */
  reached: (access: AddedAccess, found: { actions: readonly unknown[]; signIn: boolean; needsKey: boolean }): string => {
    if (found.signIn) return 'Reached. People sign in on its page.';
    if (found.needsKey) return 'Reached. It asks for a key.';
    const count = found.actions.length;
    return `Reached. It can do ${count} ${count === 1 ? 'thing' : 'things'}.`;
  },
};
