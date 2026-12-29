import { researchRoute } from '@/lib/instant/values';
import { routineTitle, skippedRuns } from '@/lib/usage-waits';

const run = {due:'2026-12-19T02:23:00Z',kind:'schedule',zone:'Europe/London',cadence:{type:'every' as const,minutes:60}};
it('counts the scheduled times before the recovery, never the resumed run',()=>{
  const end = new Date('2026-12-19T05:23:00Z');
  expect(routineTitle([run])).toBe('Your hourly routine');
  expect(skippedRuns([run],end)).toBe(3);
  expect(routineTitle([run,run])).toBe('Your routines');
  expect(skippedRuns([run,run],end)).toBe(6);
});
it('keeps a selected account first and Universe search outside paid execution',()=>{
  expect(researchRoute({source:'instant'},true)).toMatchObject({route:'own',payer:'No Universe connector fee'});
  expect(researchRoute({source:'universe'},false)).toEqual({route:'universe',payer:'No Universe connector fee'});
  expect(researchRoute({source:'instant'},false)?.route).toBe('instant');
  expect(researchRoute(null,false)).toBeNull();
});
