/**
 * "Ran in 2 parts": the parts are only said when every one of them is on the record.
 */
import { pausedWords } from '@/lib/computer-job-steps';
import { pausedNote } from '@/lib/task-receipt-words';
import { runParts } from '@/lib/task-receipts-values';

const at = (minute: number) => new Date(Date.UTC(2026, 10, 23, 10, minute));
const pause = (from: number, to: number, over: Partial<{ why: string; countedFrom: Date | null; pricedUntil: Date | null; seconds: number }> = {}) => ({ why: 'person', countedFrom: at(from), at: at(to), pricedUntil: null, seconds: (to - from) * 60, ...over });
const job = (from: number, to: number, seconds = (to - from) * 60) => ({ countedFrom: at(from), endedAt: at(to), pricedUntil: null, secondsRun: seconds });
const part = (from: number, to: number) => ({ from: at(from).toISOString(), to: at(to).toISOString() });

describe('runParts', () => {
  it('says each stretch: the ones before a pause and the one after the last', () => {
    expect(runParts(job(40, 52), [pause(2, 13)])).toEqual([part(2, 13), part(40, 52)]);
    expect(runParts(job(40, 52), [pause(2, 13), pause(20, 25)])).toEqual([part(2, 13), part(20, 25), part(40, 52)]);
  });

  it('ends a part where its priced time ended', () => {
    expect(runParts({ ...job(40, 52, 10 * 60), pricedUntil: at(50) }, [pause(2, 13, { pricedUntil: at(11), seconds: 9 * 60 })])).toEqual([part(2, 11), part(40, 50)]);
  });

  it('says nothing for one part: no pause, or cancelled while paused', () => {
    expect(runParts(job(2, 13), [])).toBeUndefined();
    expect(runParts(job(2, 30, 0), [pause(2, 13)])).toBeUndefined();
    // A pause that counted no time is not a part
    expect(runParts(job(40, 52), [pause(2, 13, { seconds: 0 })])).toBeUndefined();
  });

  it('says nothing when a gap was not a pause, or a start is not on the record', () => {
    expect(runParts(job(40, 52), [pause(2, 13), pause(20, 25, { why: 'machine' })])).toBeUndefined();
    expect(runParts(job(40, 52), [pause(2, 13, { countedFrom: null })])).toBeUndefined();
    expect(runParts({ ...job(40, 52), countedFrom: null }, [pause(2, 13)])).toBeUndefined();
  });

  it('says nothing when a part spans more clock time than was counted: a wake or a lost machine is never shown as run time', () => {
    // Counted from readiness, not from the claim: a span that holds three uncounted minutes is not said
    expect(runParts(job(40, 52, 9 * 60), [pause(2, 13)])).toBeUndefined();
    // A machine that went down inside the first stretch writes no pause row: 11 minutes on the clock, 6 counted
    expect(runParts(job(40, 52), [pause(2, 13, { seconds: 6 * 60 })])).toBeUndefined();
    // Rounding is not a gap
    expect(runParts(job(40, 52, 12 * 60 - 1), [pause(2, 13)])).toEqual([part(2, 13), part(40, 52)]);
  });
});

describe('pausedNote', () => {
  it('fits an older game’s 120 characters for every cause, and never ends mid-word', () => {
    for (const why of ['person', 'allowance', 'rule']) {
      const note = pausedNote(pausedWords(why));
      expect(note.length).toBeLessThanOrEqual(120);
      expect(note.endsWith('.')).toBe(true);
    }
    expect(pausedNote(pausedWords('person'))).toContain('Carrying on adds to this same receipt.');
  });
});
