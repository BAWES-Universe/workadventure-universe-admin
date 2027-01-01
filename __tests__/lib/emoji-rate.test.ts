import { ADDS_PER_MINUTE, takeAdd } from '@/lib/emoji-rate';

describe('takeAdd', () => {
  it('allows twenty tries a minute for each person, then makes them wait', () => {
    for (let i = 0; i < ADDS_PER_MINUTE; i += 1) expect(takeAdd('amy', 1_000 + i)).toBe(true);
    expect(takeAdd('amy', 2_000)).toBe(false);
    expect(takeAdd('ben', 2_000)).toBe(true);
    expect(takeAdd('amy', 62_000)).toBe(true);
  });
});
