import { AsyncLocalStorage } from 'node:async_hooks';
import type { ArtifactRules, Asker } from '@/lib/artifacts';

/** Only the app access check sees the previous scopes before the write, including on a successful retry.
 * Reuse that snapshot. A separate lookup could see another request's change or delay the action. */
interface Before {
  userId: string | null;
  owner: boolean;
  inChat: boolean;
  openScope: string;
  changeScope: string;
  latestVersion?: number;
  publishedVersion?: number | null;
  followsLatest?: boolean;
}

/**
 * What this request itself wrote, noted by the service at the moment its write succeeded. Reading the App again afterwards can show another
 * request's later change (a second publish, a reversal), so a sharing, publication or withdrawal is described from this, never from the reload.
 */
export type Commit =
  | { kind: 'share'; version: number; fromScope: string; toScope: string; fromChange: string; toChange: string }
  | { kind: 'publish'; version: number }
  | { kind: 'unpublish'; version: number };

export interface Observation {
  id: string;
  committed?: Commit;
  /** The request carried Do Not Track or Global Privacy Control: nothing is sent to PostHog for it. */
  optedOut?: boolean;
  before?: Before;
}

export const checks = new AsyncLocalStorage<Observation>();

export function observeCheck(app: ArtifactRules & { id?: string; latestVersion?: number; publishedVersion?: number | null; followsLatest?: boolean }, who: Asker) {
  const scope = checks.getStore();
  if (!scope || scope.id !== app.id) return;
  scope.before = {
    userId: who.userId,
    owner: app.ownerId !== null && app.ownerId === who.userId,
    inChat: who.inChat && app.chatRef !== null,
    openScope: app.openScope,
    changeScope: app.changeScope,
    latestVersion: app.latestVersion,
    publishedVersion: app.publishedVersion,
    followsLatest: app.followsLatest,
  };
}

/** Called by the service right after its own write lands. Nothing is noted for a request that wrote nothing. */
export function observeCommit(id: string, commit: Commit) {
  const scope = checks.getStore();
  if (scope && scope.id === id) scope.committed = commit;
}
