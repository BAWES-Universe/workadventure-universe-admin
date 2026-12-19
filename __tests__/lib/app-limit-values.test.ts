import { APP_LIMITS_RECOMMENDED, applyDue, effectiveDate, proposeLimits, validValues, type AppVersion } from '@/lib/app-limit-values';
import { dueCredit, totalCredit } from '@/lib/app-issuance';
import type { RuleFacts } from '@/lib/credit-values';

jest.mock('@/lib/db', () => ({ prisma: {} }));
const now = new Date('2026-01-20T12:00:00Z');
const current: AppVersion = { active: { ...APP_LIMITS_RECOMMENDED, rolloutBudgetMicros: 15 }, actor: '', changes: [], revision: 0, pending: [], funding: [], accountBudget: false, at: now.toISOString() };
const rule: RuleFacts = {
  id:'1',programKind:'default', programId:'1', version:1, categoryId:'instant_apps', share:'each', covers:['instant_apps'],
  amount: 2, recipient:{kind:'all'}, recipientIds:new Set(), benefitKind:'replace', fundingAccountId:'funding-platform',
  schedule:'monthly', claimStartsAt: now, claimEndsAt:null, lotExpiresInDays:null, lotExpiresAt:null, totalCapMicros:null, joinerCap:null, settlement:'free',
};
const people = ['one','two'].map(id => ({id, createdAt:now, universeIds:new Set<string>()}));
it('keeps the common starting terms without preselecting a purchase', () => {
  expect(APP_LIMITS_RECOMMENDED).toMatchObject({adminWarning:80,adminFull:100,personWarning:80,noticeDays:30,
    appUseMemberCeilingMicros:2000000,appUseCeilingMicros:29000000,appUseMicros:null,instantMonthlyMicros:2000000,
    purchaseMinimumMicros:5000000,purchaseSuggestedMicros:10000000,surchargePercent:0,expiryMonths:12});
  for (const patch of [{personWarning:100},{adminWarning:100},{noticeDays:0},{surchargePercent:1},{purchaseMinimumMicros:11000000}]) {
    expect(validValues({...current.active,...patch})).toBe(false);
  }
});
it('keeps the approved old value until the first renewal after notice', () => {
  const v = proposeLimits(current,{instantMonthlyMicros:1,appUseMemberCeilingMicros:5,noticeDays:1},now);
  expect(v.pending.map(p=>p.effective)).toEqual(Array(2).fill('2026-03-01T00:00:00.000Z'));
  expect(applyDue(v,new Date('2026-02-28')).active.instantMonthlyMicros).toBe(2000000);
  expect(applyDue(v,new Date('2026-03-01')).active.instantMonthlyMicros).toBe(1);
  expect(current.pending).toHaveLength(0);
  expect(effectiveDate('appUseMicros',0,null,30,now).toISOString()).toBe('2026-02-19T12:00:00.000Z');
});
it('cuts new promises now and records verification needs for raises', () => {
  const cut = proposeLimits(current,{appUseCeilingMicros:0, rolloutBudgetMicros:0},now);
  expect(cut.active.rolloutBudgetMicros).toBe(0);
  expect(cut.changes[0].before).toBe(29000000);
  expect(cut.pending).toHaveLength(0);
  expect(proposeLimits(cut,{rolloutBudgetMicros:12},now).funding).toEqual(['Apps','computers']);
  expect(proposeLimits(cut,{appUseCeilingMicros:5},now).funding).toEqual(['Apps']);
});
it('counts each due slot and one shared gift, excluding an existing monthly lot', () => {
  const gift: RuleFacts = { ...rule, programId:'g', programKind:'gift', covers:['instant_apps','computers'], share:'shared', amount:5,schedule:'once' };
  const due = dueCredit([rule,gift],people,[{slotKey:'base:instant_apps',subjectKey:'person:one',periodKey:'2026-01',amountMicros:BigInt(2),personId:'one',programId:'1'}],now);
  expect(due).toEqual({instant:2,computers:0,flexible:5});
  expect(totalCredit(due)).toBe(7);
  expect(dueCredit([{...rule,totalCapMicros:2}],people,[],now).instant).toBe(2);
});
