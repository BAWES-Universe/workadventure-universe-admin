/** @jest-environment node */
import { createPagePaymentsHost } from '@/lib/page-payments-host';

/** How a buyer's words reach Orbit from the public page (item 46): with their own code, never a receipt link's. */
describe('leaving the seller a way to reach you', () => {
  const host = (answer: { ok: boolean; body: unknown }) => {
    const sent: Record<string, unknown>[] = [];
    const fetch = jest.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      sent.push(JSON.parse(String(init?.body)));
      return { ok: answer.ok, status: answer.ok ? 200 : 404, json: async () => answer.body } as Response;
    });
    const made = createPagePaymentsHost({ artifactId: 'a1', frame: () => null, fetch, storage: null, tabStorage: null, indexedDB: null, randomId: (length) => 'k'.repeat(length) });
    made.useReceiptCode('z'.repeat(43));
    return { made, sent };
  };

  it('sends the contact and the note with this browser’s own code', async () => {
    const { made, sent } = host({ ok: true, body: { saved: true } });
    expect(await made.leaveContact('maya@example.test', 'Reception, please')).toBe(true);
    expect(sent).toEqual([{ reach: { contact: 'maya@example.test', note: 'Reception, please' }, recoveryCode: 'k'.repeat(43) }]);
    expect(await made.leaveContact('', '  ')).toBe(true);
    expect(sent[1]).toEqual({ reach: { contact: '' }, recoveryCode: 'k'.repeat(43) });
    made.destroy();
  });

  it('says when it was not kept', async () => {
    const { made } = host({ ok: false, body: { error: 'Not found' } });
    expect(await made.leaveContact('x', '')).toBe(false);
    made.destroy();
  });
});
