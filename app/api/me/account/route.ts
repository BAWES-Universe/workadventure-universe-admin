import { NextRequest } from 'next/server';
import { getAccountSession } from '@/lib/auth-session';
import { getBrickLimits } from '@/lib/bot-limits';
import { fileState } from '@/lib/account/file';
import { sharedThings } from '@/lib/account/leaving';
import { isSuperAdmin } from '@/lib/super-admin';
import { fromOrbit, reply } from '@/lib/account/route';

export const runtime = 'nodejs';

/**
 * GET /api/me/account - where the caller's data file and deletion request stand (Orbit #508, #509), and what has to be handed
 * on or deleted before the account can go.
 */
export async function GET(request: NextRequest) {
  if (!fromOrbit(request)) return reply({ error: 'Origin not allowed' }, 403);
  const user = await getAccountSession(request);
  if (!user) return reply({ error: 'Unauthorized' }, 401);
  const [file, blocked, limits] = await Promise.all([fileState(user.id), sharedThings(user.id), getBrickLimits()]);
  // Why a deletion that was asked for is not happening: others use what is in `blocked`, or the address is on the administrator list
  const heldBy = !user.leaving ? null : isSuperAdmin(user.email) ? 'administrator' : blocked.length > 0 ? 'shared' : null;
  return reply({
    file: file.status,
    fileSize: file.bytes,
    fileUntil: file.until,
    goneOn: user.leaving?.dueAt ?? null,
    blocked,
    // While held, the day moves on until what is in the way is gone
    held: heldBy !== null,
    heldBy,
    undoDays: limits.accountUndoDays,
    fileDays: limits.accountFileDays,
  });
}
