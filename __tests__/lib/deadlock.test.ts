import { isDeadlock, retryOnDeadlock } from '@/lib/deadlock';

const adapter = (originalCode: string, message = 'Raw query failed') =>
  Object.assign(new Error(message), { code: 'P2010', meta: { driverAdapterError: { cause: { originalCode } } } });

describe('isDeadlock', () => {
  it('reads the SQLSTATE, whatever language the server writes its message in', () => {
    // The shape Prisma 7 with the pg adapter reports: the driver's code sits in meta.driverAdapterError.cause.originalCode
    expect(isDeadlock(adapter('40P01', 'Fehler: Verklemmung (Deadlock) entdeckt'))).toBe(true);
    expect(isDeadlock(Object.assign(new Error('deadlock'), { meta: { code: '40P01' } }))).toBe(true);
    expect(isDeadlock(Object.assign(new Error('x'), { cause: { code: '40P01' } }))).toBe(true);
    expect(isDeadlock(Object.assign(new Error('x'), { code: 'P2034' }))).toBe(true);
  });

  it('does not take another failure for a deadlock, even one that mentions it', () => {
    expect(isDeadlock(adapter('23505', 'duplicate key value violates unique constraint (deadlock detected earlier)'))).toBe(false);
    expect(isDeadlock(adapter('40001'))).toBe(false);
    expect(isDeadlock(new Error('boom'))).toBe(false);
    expect(isDeadlock(null)).toBe(false);
    expect(isDeadlock(undefined)).toBe(false);
  });

  it('falls back to the English message only when the error carries no SQLSTATE at all', () => {
    expect(isDeadlock(new Error('ERROR: deadlock detected'))).toBe(true);
    expect(isDeadlock(Object.assign(new Error('x'), { meta: { message: 'deadlock detected' } }))).toBe(true);
  });
});

describe('retryOnDeadlock', () => {
  it('runs the step again after a deadlock, at most three more times, and throws anything else at once', async () => {
    let calls = 0;
    await expect(retryOnDeadlock(async () => { if (++calls < 3) throw adapter('40P01'); return 'done'; })).resolves.toBe('done');
    expect(calls).toBe(3);
    calls = 0;
    await expect(retryOnDeadlock(async () => { calls++; throw adapter('40P01'); })).rejects.toMatchObject({ code: 'P2010' });
    expect(calls).toBe(4);
    calls = 0;
    await expect(retryOnDeadlock(async () => { calls++; throw new Error('other'); })).rejects.toThrow('other');
    expect(calls).toBe(1);
  });
});
