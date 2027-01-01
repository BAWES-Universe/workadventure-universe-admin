// What may be said about a failure. A program's own words can carry rows, names and addresses, so they are never
// logged, stored or sent: only a fixed cause and, where there is one, the table's name.

/** An error whose words are ours. */
export class Safe extends Error {}

/** What a destination's lock answers when asked to delete or change something it holds. */
export const LOCK_REFUSED = 'a lock on the destination refused it';
/** tar fills what is missing from such a file with zeros and carries on. */
export const SHRANK = 'a file shrank while it was read';

const CAUSES = [
  [/no space left on device/i, 'no space left on device'],
  [/file shrank by/i, SHRANK],
  [/wrong password|unable to open (repository )?key|ciphertext verification failed/i, 'wrong password'],
  [/ObjectLockedByBucketPolicy/i, LOCK_REFUSED],
  [/password authentication failed|NOAUTH|WRONGPASS|AccessDenied|access denied|InvalidAccessKeyId|SignatureDoesNotMatch|403 Forbidden/i, 'sign-in refused'],
  [/connection refused|could not connect|could not translate host|no route to host|connection reset|network is unreachable|i\/o timeout|server closed the connection/i, 'could not connect'],
  [/server version mismatch/i, 'server version mismatch'],
  [/lock timeout|could not obtain lock|canceling statement due to lock/i, 'lock timeout'],
  [/statement timeout/i, 'timed out'],
  [/permission denied/i, 'permission denied'],
  [/repository is already locked|unable to create lock/i, 'the copies are locked by another run'],
  [/directory not found|no such file or directory/i, 'not found'],
  [/violates|invalid input syntax/i, 'a row was refused'],
];

export function cause(stderr) {
  const text = stderr
    .split('\n')
    .filter((line) => !/^\s*(DETAIL|CONTEXT|QUERY|LINE|STATEMENT|HINT|Command was)\b/i.test(line))
    .join('\n');
  const found = CAUSES.find(([pattern]) => pattern.test(text))?.[1] ?? 'it failed';
  const table = /(?:COPY failed for table|of relation|for relation|on relation|for table|on table) "([A-Za-z_][A-Za-z0-9_ ]{0,62})"/.exec(text)?.[1];
  return table ? `${found} (table ${table})` : found;
}

/** The words for any error. One that is not ours says only its kind and where it happened. */
export function describe(error) {
  if (error instanceof Safe) return error.message;
  const at = /([\w.-]+\.mjs:\d+)/.exec(error?.stack ?? '')?.[1];
  return `unexpected error (${error?.code ?? error?.name ?? 'unknown'}${at ? ` at ${at}` : ''})`;
}
