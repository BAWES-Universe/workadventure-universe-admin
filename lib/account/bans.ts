import * as Sentry from '@sentry/nextjs';
import { prisma } from '@/lib/db';
import { signInCode } from '@/lib/account/ids';

/**
 * A ban stays when its account is deleted, under a one-way code of the sign-in (Orbit #509): signing in again with the same
 * sign-in gets the ban back, so deleting an account is not a way around it. Asked at every sign-in and visit, so it never
 * stops one: a claim that fails is reported and made at the next.
 */
export async function claimBans(user: { id: string; uuid: string; email?: string | null }): Promise<void> {
  try {
    const codes = [signInCode(user.uuid), ...(user.email ? [signInCode(user.email)] : [])];
    await prisma.ban.updateMany({ where: { userId: null, signInCode: { in: codes } }, data: { userId: user.id } });
  } catch (error) {
    Sentry.captureException(error, { tags: { area: 'account', step: 'claim-bans' } });
    console.error('[Account] A kept ban could not be taken up, will try at the next visit:', error instanceof Error ? error.message : 'unknown');
  }
}
