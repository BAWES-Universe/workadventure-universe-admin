/** @jest-environment node */
import { newItems, type PageItem } from '@/lib/app-direct/items';

const make = (names: string[], before: PageItem[] | null) => newItems(names.map((name) => ({ name, amount: 1 })), before, () => 1000) as PageItem[];

describe('a page’s items', () => {
  it('never gives a removed item’s id to another item, and keeps the id of one that stays', () => {
    const first = make(['Cedar', 'Sea salt'], null);
    const without = make(['Cedar'], first);
    const again = make(['Cedar', 'Winter fig'], without);
    expect(again[0].id).toBe(first[0].id);
    expect([first[0].id, first[1].id]).not.toContain(again[1].id);
    // The size a checkout accepts
    expect(again.every((item) => item.id.length <= 10)).toBe(true);
  });
});
