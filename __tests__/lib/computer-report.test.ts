/** The pure parts of what Brick tells about a computer job (the report back): what is made safe to say, which endings are told, which files count. */
import { cleanEndNote, effectsOf, fileNameOf, filesMadeBy, kindOfEnding, reportRenewal } from '@/lib/computer-report';
import { silentEnding } from '@/lib/computer-values';

describe('cleanEndNote', () => {
  it('makes the computer’s sentence safe: no links, markup, markers or key-like strings, one short line', () => {
    expect(cleanEndNote('The site kept failing, see [help](https://evil.example/pay) or www.evil.example now [[failed]]')).toBe('The site kept failing, see help or now');
    expect(cleanEndNote('**Stopped** at `step 3`\nbecause   of an error')).toBe('Stopped at step 3 because of an error');
    expect(cleanEndNote('use a8f7g6h5j4k3l2m1n0b9v8c7x6z5q4w3 to pay')).toBe('use to pay');
  });

  it('cuts between whole characters, never through an emoji', () => {
    const cut = cleanEndNote(`${'a'.repeat(158)}😀😀 end`);
    expect(cut).toBe(`${'a'.repeat(158)}😀…`);
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(cut ?? '')).toBe(false);
  });

  it('is empty when nothing readable is left, and shortened with a mark when it is long', () => {
    expect(cleanEndNote('   ')).toBeNull();
    expect(cleanEndNote(null)).toBeNull();
    expect(cleanEndNote('[[done]] https://x.example')).toBeNull();
    const long = cleanEndNote('word '.repeat(100));
    expect(long && long.length).toBeLessThanOrEqual(160);
    expect(long?.endsWith('…')).toBe(true);
  });
});

describe('kindOfEnding', () => {
  it('names each ending that is told, and none that the person did themselves', () => {
    expect(kindOfEnding('done', null)).toBe('done');
    expect(kindOfEnding('failed', 'error')).toBe('failed');
    expect(kindOfEnding('stopped', 'error')).toBe('failed');
    expect(kindOfEnding('stopped', 'pool')).toBe('failed');
    expect(kindOfEnding('stopped', 'allowance')).toBe('month');
    expect(kindOfEnding('stopped', 'unanswered')).toBe('unanswered');
    expect(kindOfEnding('stopped', 'rule')).toBe('rule');
    for (const by of ['person', 'off', 'deleted']) {
      expect(silentEnding(by)).toBe(true);
      expect(kindOfEnding('stopped', by)).toBeNull();
    }
    expect(silentEnding('error')).toBe(false);
    expect(silentEnding(null)).toBe(false);
  });
});

describe('filesMadeBy', () => {
  const at = new Date('2026-11-17T12:00:00Z');
  const list = (items: { path: string; modifiedAt: string }[]) => ({ items: items.map((item) => ({ ...item, bytes: 10 })), more: false, listedAt: at.toISOString() });
  // On the machine before the job began
  const before = list([
    { path: 'old.txt', modifiedAt: '2026-11-17T08:00:00Z' },
    { path: 'Documents/taxes.pdf', modifiedAt: '2026-11-17T11:59:00Z' },
  ]);

  it('names what is new since the job began, and drops what was there before, however recently it was touched, and hidden ones', () => {
    const end = list([
      { path: 'Documents/visa-receipt.pdf', modifiedAt: '2026-11-17T12:09:00Z' },
      { path: 'notes.txt', modifiedAt: '2026-11-17T12:03:00Z' },
      { path: '.hermes/state.db', modifiedAt: '2026-11-17T12:09:00Z' },
      { path: 'Documents/.cache/x', modifiedAt: '2026-11-17T12:09:00Z' },
      ...before.items,
    ]);
    expect(filesMadeBy(end, before)).toEqual(['visa-receipt.pdf', 'notes.txt']);
  });

  it('names a file as the computer did: underscores, long hash names and dates stay, markers and control characters go', () => {
    expect(fileNameOf('2026-11-17_visa_receipt.pdf')).toBe('2026-11-17_visa_receipt.pdf');
    expect(fileNameOf('3f9a1c7d5b2e4a6f8c0d1e2f3a4b5c6d7e8f9a0b.log')).toBe('3f9a1c7d5b2e4a6f8c0d1e2f3a4b5c6d7e8f9a0b.log');
    expect(fileNameOf('a`b<c>[[x]]d.txt')).toBe('a b c d.txt');
    expect(fileNameOf('   ')).toBeNull();
    expect(Array.from(fileNameOf('a'.repeat(100)) ?? '').length).toBe(80);
  });

  it('keeps underscores in the names it lists', () => {
    expect(filesMadeBy(list([{ path: 'Documents/visa_receipt_final.pdf', modifiedAt: '2026-11-17T12:09:00Z' }]), before)).toEqual(['visa_receipt_final.pdf']);
  });

  it('does not name a file that was handed over as a card', () => {
    const end = list([
      { path: 'Documents/visa-receipt.pdf', modifiedAt: '2026-11-17T12:09:00Z' },
      { path: 'notes.txt', modifiedAt: '2026-11-17T12:03:00Z' },
    ]);
    expect(filesMadeBy(end, before, new Set(['Documents/visa-receipt.pdf']))).toEqual(['notes.txt']);
  });

  it('gives nothing when either list is missing: nothing can be proved', () => {
    expect(filesMadeBy(null, before)).toEqual([]);
    expect(filesMadeBy(list([{ path: 'a.txt', modifiedAt: '2026-11-17T12:09:00Z' }]), null)).toEqual([]);
    expect(filesMadeBy('junk', before)).toEqual([]);
  });
});

describe('where a send, upload, payment or submit went', () => {
  const effect = (kind: string, evidence: string | null, state = 'done') => ({ effects: [{ effectKey: 'k', kind, state, evidence }] });

  it('says a place and nothing else: a site or an address, as before', () => {
    expect(effectsOf(effect('submit', 'evisa.example'))).toEqual([{ kind: 'submit', state: 'done', where: 'evisa.example' }]);
    expect(effectsOf(effect('send', 'ali@example.test'))).toEqual([{ kind: 'send', state: 'done', where: 'ali@example.test' }]);
    expect(effectsOf(effect('send', 'ali+visa@example.test'))).toEqual([{ kind: 'send', state: 'done', where: 'ali+visa@example.test' }]);
    expect(effectsOf(effect('pay', 'shop.example, bank.example', 'planned'))).toEqual([{ kind: 'pay', state: 'unknown', where: 'shop.example, bank.example' }]);
    expect(effectsOf(effect('send', 'the embassy desk'))).toEqual([{ kind: 'send', state: 'done', where: 'the embassy desk' }]);
    expect(effectsOf(effect('upload', 'route66.example'))).toEqual([{ kind: 'upload', state: 'done', where: 'route66.example' }]);
  });

  it('never lets what was in it reach the report, whatever a caller put in the evidence', () => {
    for (const kind of ['send', 'upload', 'pay', 'submit']) {
      for (const content of ['Passport A1234567', 'A1234567', 'GB29NWBK60161331926819', 'account 12345678 at bank.example', 'Name: Sara Test, born 1990-01-01', 'sent to ali@example.test with the passport number A1234567', 'ref AB12CD34EF', 'ref AB+12', 'HIV+positive', 'AB12', `a long account description ${'word '.repeat(20)}`, '4111 1111 1111 1111', '+965 5555 1234', 'born 01/02/90', '12-3-1990', 'رقم ٠١٢٣٤٥٦٧', '٠١٢٣٤٥٦٧', 'id １２３４５６', 'ref ०१२३४५']) {
        const [out] = effectsOf(effect(kind, content));
        expect(out.where).toBeNull();
        expect(JSON.stringify(out)).not.toMatch(/A1234567|12345678|GB29|Sara|1990/);
      }
    }
  });

  it('keeps the details rule: only the where after the separator is said, and it is a place too', () => {
    expect(effectsOf(effect('details', 'Your name and passport number\u001fevisa.example'))).toEqual([{ kind: 'details', state: 'done', where: 'evisa.example' }]);
    for (const where of ['A1234567', 'born 01/02/90', '٠١٢٣٤٥٦٧', `a long text ${'word '.repeat(30)}`, 'ref AB+12', 'HIV+positive', 'AB12']) {
      expect(effectsOf(effect('details', `Your passport number\u001f${where}`))).toEqual([{ kind: 'details', state: 'done', where: null }]);
    }
  });
});

describe('reportRenewal', () => {
  const job = { personId: 'p', bot: { ownerId: 'p' }, originKind: 'dm', originRef: '!chat:test' };
  const at = new Date('2028-02-29T23:50:00Z');
  const renewsAt = '2028-03-01T00:00:00.000Z';

  it('takes the UTC month from the event, including on a leap day and across years', () => {
    expect(reportRenewal(job, at, new Date('2028-02-29T23:59:59Z'))).toEqual({ renewsAt });
    const december = new Date('2028-12-31T23:30:00Z');
    expect(reportRenewal(job, december, december)).toEqual({ renewsAt: '2029-01-01T00:00:00.000Z' });
  });

  it('leaves an old or undated report as it is', () => {
    for (const event of [null, new Date(NaN), new Date('2028-01-29T15:00:00Z'), new Date('2028-03-02T00:00:00Z')]) {
      expect(reportRenewal(job, event, at)).toEqual({});
    }
    expect(reportRenewal(job, at, new Date(renewsAt))).toEqual({});
  });

  it('uses only the original direct conversation of the owner', () => {
    for (const other of [{ originRef: null }, { originKind: 'group' }, { personId: 'another' }]) {
      expect(reportRenewal({ ...job, ...other }, at, at)).toEqual({});
    }
  });
});
