/**
 * How long a short transaction beside a send waits for a connection of the pool before it gives up (`maxWait`; Prisma's own is 2 seconds).
 * Many calls at once on one Brick queue for connections for longer than that while nothing is wrong, so only a database that is truly stuck
 * fails one. It changes only the wait for a connection: how long one is held is the transaction's `timeout`, left as it is.
 */
export const BUSY_WAIT = { maxWait: 15_000 } as const;
