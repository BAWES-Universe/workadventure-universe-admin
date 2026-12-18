/** What the owner is told, and must agree to in words, before `replace-pre-home` removes any computer. */
export const LOSS_STATEMENT = [
  'replace-pre-home REMOVES each verified pre-Home computer and makes a new one. This cannot be undone.',
  'Everything on those computers is lost: home folders, browser sign-ins, unsaved work and software installed on the machine.',
  'Stored job results and separate saved copies are kept, but they are not restored into the new machine.',
  'Computers with a running, waiting, paused or unfinished job are skipped and counted as deferred.',
].join('\n');

export const CONFIRM_PHRASE = 'replace pre-home computers';
export const CONFIRM_FLAG = '--confirm-loss';

/** True only for the flag, or for the phrase typed exactly. Anything else, or nothing, is a no. */
export async function confirmed(flags: string[], ask: (prompt: string) => Promise<string>): Promise<boolean> {
  if (flags.length > 1) return false;
  if (flags[0] === CONFIRM_FLAG) return true;
  if (flags.length === 1) return false;
  return (await ask(`Type "${CONFIRM_PHRASE}" to go on: `)).trim() === CONFIRM_PHRASE;
}
