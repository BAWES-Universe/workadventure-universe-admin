import { resolveShelf, normalizeAlias, shelfEditSchema, newShelfSchema, type ShelfFacts } from '@/lib/discover-shelves';
import { NEEDS_CHANGES_REASONS, CANT_VERIFY_REASONS, OFF_REASONS, REASON_TEXT, isReasonCode, reasonOf } from '@/lib/discover-reasons';

const none: ShelfFacts = { shelfAutoId: null, makerShelfState: 'unanswered', makerShelfId: null, lockState: 'unlocked', lockShelfId: null };

describe('which shelf an item sits on', () => {
  it('has none until something answers', () => {
    expect(resolveShelf(none)).toEqual({ shelfId: null, source: null });
  });

  it('takes the automatic suggestion when nobody else answered', () => {
    expect(resolveShelf({ ...none, shelfAutoId: 'games' })).toEqual({ shelfId: 'games', source: 'auto' });
  });

  it('lets the maker beat the automatic suggestion, and "None" end the search instead of falling through', () => {
    expect(resolveShelf({ ...none, shelfAutoId: 'games', makerShelfState: 'shelf', makerShelfId: 'other' })).toEqual({ shelfId: 'other', source: 'maker' });
    expect(resolveShelf({ ...none, shelfAutoId: 'games', makerShelfState: 'none' })).toEqual({ shelfId: null, source: 'maker' });
  });

  it('lets an admin lock beat the maker, "None" included', () => {
    const maker = { ...none, shelfAutoId: 'a', makerShelfState: 'shelf', makerShelfId: 'b' };
    expect(resolveShelf({ ...maker, lockState: 'shelf', lockShelfId: 'c' })).toEqual({ shelfId: 'c', source: 'lock' });
    expect(resolveShelf({ ...maker, lockState: 'none' })).toEqual({ shelfId: null, source: 'lock' });
  });

  it('treats a retired shelf as no shelf, whoever chose it', () => {
    const retired = new Set(['b']);
    expect(resolveShelf({ ...none, makerShelfState: 'shelf', makerShelfId: 'b' }, retired)).toEqual({ shelfId: null, source: 'maker' });
    expect(resolveShelf({ ...none, shelfAutoId: 'b' }, retired)).toEqual({ shelfId: null, source: 'auto' });
  });
});

describe('shelf records', () => {
  it('keeps aliases in one form', () => {
    expect(normalizeAlias('  Play   Games ')).toBe('play games');
  });

  it('takes a stable slug of letters, digits and dashes, and never lets an edit change it', () => {
    expect(newShelfSchema.safeParse({ slug: 'games', labelEn: 'Games', labelAr: 'ألعاب' }).success).toBe(true);
    expect(newShelfSchema.safeParse({ slug: 'Games Shelf', labelEn: 'Games', labelAr: 'ألعاب' }).success).toBe(false);
    expect(shelfEditSchema.safeParse({ slug: 'new' }).success).toBe(false);
    expect(shelfEditSchema.safeParse({}).success).toBe(false);
    expect(shelfEditSchema.safeParse({ labelAr: 'ألعاب' }).success).toBe(true);
  });
});

describe('fixed reasons', () => {
  it('has a line in English and in Arabic for every code, and refuses a code that is not on the list', () => {
    for (const code of [...NEEDS_CHANGES_REASONS, ...CANT_VERIFY_REASONS, ...OFF_REASONS]) {
      expect(REASON_TEXT[code].en).toMatch(/\S/);
      expect(REASON_TEXT[code].ar).toMatch(/\S/);
      expect(isReasonCode(code)).toBe(true);
    }
    expect(isReasonCode('a sentence from a model')).toBe(false);
    expect(reasonOf('a sentence from a model')).toBeNull();
    expect(reasonOf(null)).toBeNull();
    expect(reasonOf('policy')).toMatchObject({ code: 'policy' });
  });

  it('keeps the three groups apart', () => {
    const all = [...NEEDS_CHANGES_REASONS, ...CANT_VERIFY_REASONS, ...OFF_REASONS];
    expect(new Set(all).size).toBe(all.length);
  });
});
