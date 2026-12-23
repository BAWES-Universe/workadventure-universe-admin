import type { DecisionSlotId } from './types';

/**
 * What people see is two jobs. Community pages is one job over two checks that stay separate underneath (the text of a page, and its
 * pictures), each with its own model in use, its own test and its own results.
 */
export const JOB_IDS = ['community', 'voice'] as const;
export type JobId = (typeof JOB_IDS)[number];
export const JOBS: Record<JobId, readonly DecisionSlotId[]> = {
  community: ['discover-check', 'picture-check'],
  voice: ['voice-check'],
};
export const isJobId = (value: unknown): value is JobId => typeof value === 'string' && (JOB_IDS as readonly string[]).includes(value);
