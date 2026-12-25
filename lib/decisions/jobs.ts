import type { DecisionSlotId } from './types';

/**
 * What people see is two jobs. Community pages is the Discover check of a page's words: pictures are not checked (decided 23 Dec 2026),
 * so the engine's Picture check is given nothing and no model is set up for it.
 */
export const JOB_IDS = ['community', 'voice'] as const;
export type JobId = (typeof JOB_IDS)[number];
export const JOBS: Record<JobId, readonly DecisionSlotId[]> = {
  community: ['discover-check'],
  voice: ['voice-check'],
};
export const isJobId = (value: unknown): value is JobId => typeof value === 'string' && (JOB_IDS as readonly string[]).includes(value);
