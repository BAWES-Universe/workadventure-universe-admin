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

export interface Observation {
  id: string;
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
