// A source that suddenly has far less than it had is more likely broken or emptied than tidied up. Its copy is held:
// it does not count as a good one, nothing older is removed for it, and Orbit is told until it recovers or an admin
// accepts it. Accepting covers what was held at that moment, never a fall that happens afterwards.
import { statfs } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { Safe } from './errors.mjs';

/** Below this many, a fall in share means nothing: only falling to none does. */
export const SMALL = 10;

export function dropped(before, now, percent) {
  if (!before) return false;
  if (now === 0) return true;
  return before >= SMALL && ((before - now) / before) * 100 > percent;
}

/** Why this count is held, or null. `copies` are the source's earlier ones, oldest first: { state, count, time, heldAt }. */
export function judge(copies, count, settings) {
  const last = copies.filter((copy) => copy.state === 'good').at(-1);
  if (!last || !dropped(last.count, count, settings.dropPercent)) return null;
  // What was held when the admin accepted is the level they saw. NaN (never accepted) matches nothing
  const acceptedAt = Date.parse(settings.dropsAcceptedAt);
  // An older snapshot with no held time cannot be covered. A fresh held copy can be accepted as usual.
  const accepted = copies
    .filter((copy) => copy.state === 'held' && Date.parse(copy.heldAt) > Date.parse(last.time) && Date.parse(copy.heldAt) <= acceptedAt)
    .sort((a, b) => Date.parse(a.heldAt) - Date.parse(b.heldAt)).at(-1);
  if (accepted && !dropped(accepted.count, count, settings.dropPercent)) return null;
  return `held, far less than before: ${last.count} then, ${count} now`;
}

/**
 * Readable copies are written to `dir`. If that is the system's own disk, a large dump could fill it and stop the live
 * databases, so it must be a volume of its own, whose size is then the most the job can ever take.
 */
export async function separateSpace(dir = tmpdir(), system = '/') {
  const [work, root] = await Promise.all([statfs(dir), statfs(system)]);
  // Two views of one disk report the same size, block size and number of files
  if (work.blocks === root.blocks && work.bsize === root.bsize && work.files === root.files) {
    throw new Safe(`no run: ${dir} is on the system's own disk. Give it a separate volume with a size limit`);
  }
}

/** Fails before the work space is filled rather than after. */
export async function roomFor(needed, dir = tmpdir()) {
  const { bavail, bsize } = await statfs(dir);
  const free = bavail * bsize;
  const mb = (bytes) => Math.ceil(bytes / 1_000_000);
  if (free < needed) throw new Safe(`no space left for this copy: it needs ${mb(needed)} MB of temporary space and there is ${mb(free)} MB`);
}

/** A dump, its copy read back and the restored test database all take room. A full disk would stop the live ones. */
export const enoughSpace = (databaseBytes, dir) => roomFor(3 * databaseBytes, dir);
