import { headroom, sharedView, sources, crossedLevels } from '@/lib/app-funding-values';

it('keeps funded allocation, two spending bounds, remainder and gap separate', () => {
  expect(headroom(29,7,10,29)).toEqual({allocation:22,beforeMoney:12,underLimit:19,remaining:12,extra:7,spendable:12});
  expect(headroom(29,3,11,10)).toMatchObject({underLimit:0,spendable:0,extra:0});
  expect(headroom(29,40,5,12)).toMatchObject({allocation:0,beforeMoney:0,remaining:0,spendable:0});
});
it('counts flexible dollars once but checks each backing source', () => {
  expect(sources({instant:2,computers:1,flexible:0},{instant:0,computers:0,flexible:5},2,5))
    .toMatchObject({combined:8,appsMax:7,computersMax:6,appsGap:5,computerGap:1});
});
it('does not give Hobby a quick connect balance', () => {
  expect(sharedView('hobby',29,0,0,0,0)).toMatchObject({spendable:0,included:0,appsRoom:2000000});
});
it('counts exempt costs for alerts without lowering the spending Limit', () => {
  const view = sharedView('pro',29000000,0,0,10000000,15000000);
  expect(crossedLevels(view.other,view.included,[80,100])).toEqual([80]);
  expect(view.underLimit).toBe(29000000);
  expect(crossedLevels(29000000,view.included,[80,100])).toEqual([80,100]);
});
