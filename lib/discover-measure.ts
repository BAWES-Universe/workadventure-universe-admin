import { afterAction, optedOut, recordArtifact, serverOptedOut } from './artifact-analytics/record';

type Subject = { kind: 'artifact' | 'brick_template'; subjectId: string; version: number };
type Privacy = Pick<Headers, 'get'>;

// Every value comes from a resolved card or committed write. Keep names, query text, target URLs,
// request objects and copy contents out of both the analytics payload and the deferred closure.
function queue(action: 'impression' | 'open' | 'star' | 'made', { kind, subjectId, version }: Subject, userId: string | null, privateVisit: boolean) {
  const at = Date.now();
  afterAction(() => recordArtifact({ name: 'discover_activity', action, kind, artifactId: subjectId, version }, userId, at, privateVisit));
}

// Impressions, opens and saves come from the game's server, so the browser's choice is what that server says it saw.
export function recordDiscovery(action: 'impression' | 'open', subject: Subject, userId: string | null, headers: Privacy) {
  queue(action, subject, userId, serverOptedOut(headers));
}

export function recordStar(subject: Subject, userId: string, headers: Privacy) {
  queue('star', subject, userId, serverOptedOut(headers));
}

export function recordTemplateUse(subjectId: string, version: number, userId: string, headers: Privacy) {
  // "Create Brick" is called by the browser itself, so its own headers are here.
  queue('made', { kind: 'brick_template', subjectId, version }, userId, optedOut(headers));
}
