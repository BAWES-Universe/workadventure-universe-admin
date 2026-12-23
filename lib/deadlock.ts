/**
 * Deadlocks the database ends a transaction with (SQLSTATE 40P01). Two writers that take the same locks in opposite orders can meet in one;
 * PostgreSQL ends one of them, and when nothing of that transaction was committed, running it again is safe.
 */

interface Reported {
  code?: unknown;
  message?: unknown;
  meta?: { code?: unknown; message?: unknown; driverAdapterError?: { cause?: { originalCode?: unknown; code?: unknown } } };
  cause?: { code?: unknown; originalCode?: unknown };
}

/**
 * Whether the error is a deadlock. The SQLSTATE is the answer (it does not depend on the language the server writes its messages in): Prisma's
 * pg adapter keeps it in meta.driverAdapterError.cause.originalCode, a raw query reports it in meta.code, and the driver's own error carries it as
 * code. Prisma's P2034 (a transaction that failed on a write conflict or a deadlock) is one as well. Only when none of those is there does the
 * English text of the message decide.
 */
export function isDeadlock(error: unknown): boolean {
  const e = (error ?? {}) as Reported;
  const states = [e.meta?.driverAdapterError?.cause?.originalCode, e.meta?.driverAdapterError?.cause?.code, e.meta?.code, e.cause?.originalCode, e.cause?.code];
  if (states.some((state) => state === '40P01')) return true;
  if (e.code === 'P2034') return true;
  if (states.some((state) => typeof state === 'string' && state !== '')) return false;
  return /deadlock detected/i.test(`${typeof e.message === 'string' ? e.message : ''} ${typeof e.meta?.message === 'string' ? e.meta.message : ''}`);
}

/** Runs the whole step again (up to `retries` more times, with a short wait) when the database ended it in a deadlock. Anything else is thrown as it is. */
export async function retryOnDeadlock<T>(run: () => Promise<T>, retries = 3): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await run();
    } catch (error) {
      if (attempt >= retries || !isDeadlock(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
    }
  }
}
