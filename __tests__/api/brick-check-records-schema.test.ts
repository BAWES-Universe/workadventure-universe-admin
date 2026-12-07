/**
 * A run's report, and the delivery mark above all, is never refused because of what it listed: a `raised` or `held` that is null, or is not a list,
 * counts as nothing listed. Synthetic values only; needs no database.
 */
jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn(async () => null) }));
jest.mock('@/lib/tool-signin', () => ({ syncToolSignInNotices: jest.fn(async () => undefined) }));

import { raisedSchema } from '@/lib/brick-check-records';
import { deliveredSchema, runReportSchema } from '@/lib/brick-items';

const one = { source: 'demo', ref: 'item-0001', state: 'seen' };

describe('what a run lists is never a reason to refuse its report', () => {
  it('reads null, a string and an object as nothing listed', () => {
    for (const value of [null, 'item-0001', { source: 'demo' }, 7]) {
      expect(raisedSchema.safeParse(value)).toEqual({ success: true, data: [] });
    }
  });

  it('still leaves out what is not an id and keeps the rest', () => {
    const parsed = raisedSchema.safeParse([one, { source: 'demo', ref: 'https://example.test/a' }, 'nope']);
    expect(parsed).toEqual({ success: true, data: [one] });
  });

  it('accepts a run report with raised or held null', () => {
    const parsed = runReportSchema.safeParse({ state: 'done', attempt: 1, raised: null, held: null, complete: true });
    expect(parsed.success).toBe(true);
    const kept = parsed.success ? parsed.data : null;
    expect(kept?.raised ?? []).toEqual([]);
    expect(kept?.held ?? []).toEqual([]);
  });

  it('accepts a delivery mark with raised null', () => {
    expect(deliveredSchema.safeParse({ eventId: 'evt-1', report: { outcome: 'spoke', result: 'said it', raised: null } }).success).toBe(true);
  });

  it('still keeps a real list on the report', () => {
    const parsed = runReportSchema.safeParse({ state: 'done', attempt: 1, raised: [one], held: [] });
    expect(parsed.success && parsed.data.raised).toEqual([one]);
  });
});
