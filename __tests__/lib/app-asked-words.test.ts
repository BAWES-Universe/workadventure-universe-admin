import { askedLine } from '@/lib/app-asked-words';

describe('the line of an App people asked for', () => {
  it('says "all told" only when every person who asked was told, else how many were', () => {
    expect(askedLine({ people: 3, waiting: 1, told: 0 })).toEqual(['3 people', '1 still waiting']);
    expect(askedLine({ people: 3, waiting: 3, told: 0 })).toEqual(['3 people']);
    expect(askedLine({ people: 3, waiting: 0, told: 3 })).toEqual(['3 people', 'all told']);
    expect(askedLine({ people: 3, waiting: 0, told: 1 })).toEqual(['3 people', '1 of 3 told']);
    expect(askedLine({ people: 1, waiting: 0, told: 0 })).toEqual(['1 person', '0 of 1 told']);
  });
});
