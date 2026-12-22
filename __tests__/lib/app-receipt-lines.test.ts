import { collisionNote, feeLines, sameLinesOnce, warningLevels } from '@/lib/app-receipt-lines';
import { ownFees, hostedFees, personPayer } from '@/lib/app-fees';

const row = {kind:'app_use',quantity:1,costMicros:0,route:'own-app',detail:ownFees(personPayer('lender'),personPayer('lender'))};
it('keeps the connector, external costs and normal model use distinct', () => {
  const lines = feeLines(row,'reader');
  expect(lines).toHaveLength(4);
  expect(lines[0]).toMatchObject({amountMicros:0,paidBy:'no one',status:'No Universe connector fee'});
  expect(lines[1]).toMatchObject({paidBy:'Connection owner',note:'Price not known yet'});
  expect(lines[1].amountMicros).toBeUndefined();
  expect(JSON.stringify(lines)).not.toContain('lender');
});
it('shows the return to pending and never bills the member for the intervening window', () => {
  const event = {...row,route:'app',costMicros:300,detail:hostedFees(personPayer('reader'),500,'estimated')};
  const lines = feeLines({...event,heldAgain:true},'reader',true);
  expect(lines[0]).toMatchObject({note:collisionNote,paidBy:'Universe'});
  expect(lines[1]).toMatchObject({status:'Pending',amountMicros:300});
  expect(lines.at(-1)).toMatchObject({paidBy:'Universe',amountMicros:500,status:'Estimated'});
  expect(feeLines({...event,action:'release'},'reader')[0].label).toBe('Allowance returned');
  expect(feeLines({...event,detail:{...event.detail,capExempt:true}},'reader').some(l=>l.label.includes('Allowance'))).toBe(false);
});
it('makes up no fee line for a use recorded before fees were kept', () => {
  expect(feeLines({...row,detail:{}},'reader')).toEqual([]);
});
it('says alike charges once, with the amounts added up', () => {
  const event = {...row,route:'app',costMicros:300,detail:hostedFees(personPayer('reader'),500,'estimated')};
  const once = feeLines(event,'reader');
  const twice = sameLinesOnce([...once, ...feeLines(event,'reader')]);
  expect(twice.map(l=>l.label)).toEqual(once.map(l=>l.label));
  expect(twice.map(l=>l.amountMicros)).toEqual(once.map(l=>l.amountMicros === undefined ? undefined : l.amountMicros * 2));
});
it('determines once-per-month warning keys, including the mandatory used-up warning',()=>{
  expect(warningLevels(79,100,80)).toEqual([]);
  expect(warningLevels(80,100,80)).toEqual(['low']);
  expect(warningLevels(100,100,80)).toEqual(['low','used']);
  expect(warningLevels(0,0,80)).toEqual(['used']);
  expect(warningLevels(1,null,80)).toEqual([]);
});
