import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth';
import { prisma } from '@/lib/db';
import { isMatrixUserId } from '@/lib/matrix-id';
import { CHAT_LINK_ISSUED_AT_HEADER, CHAT_LINK_SIGNATURE_HEADER, chatLinkProofIsValid } from '@/lib/chat-link-proof';

const MAX_ATTEMPTS = 4;

/** Postgres aborted one of two transactions that waited on each other (40P01), or Prisma says a write conflict or deadlock ended it (P2034). */
function isDeadlock(error: unknown): boolean {
  const e = error as { code?: string; meta?: { code?: string }; message?: string } | null;
  return e?.code === 'P2034' || e?.meta?.code === '40P01' || e?.code === '40P01' || /\b40P01\b|deadlock detected/i.test(e?.message ?? '');
}

export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ memberUUID: string }> }
) {
  try {
    requireAuth(request);
    
    const { memberUUID: userIdentifierRaw } = await params;
    // Decode URL-encoded characters (e.g., %40 for @)
    const userIdentifier = decodeURIComponent(userIdentifierRaw);
    const body = await request.json();
    const { chatId } = body;
    
    if (!chatId) {
      return NextResponse.json(
        { error: 'chatId is required' },
        { status: 400 }
      );
    }

    // A Matrix user ID: @localpart:server
    if (!isMatrixUserId(chatId)) {
      return NextResponse.json(
        { error: 'chatId must be a Matrix user ID' },
        { status: 400 }
      );
    }
    
    // Find user by UUID or email. The identifier must name exactly one account: a value that is one person's uuid and another's email would
    // otherwise let either be picked, and this route saves (and now vouches for) a chat link on the one it picks.
    const matches = await prisma.user.findMany({
      where: {
        OR: [
          { uuid: userIdentifier },
          { email: userIdentifier },
        ],
      },
      take: 2,
    });
    if (matches.length > 1) {
      console.error(`[chatId PUT] More than one account matches identifier: ${userIdentifier}`);
      return NextResponse.json(
        { error: 'More than one account matches this identifier' },
        { status: 409 }
      );
    }
    const user = matches[0];

    if (!user) {
      // Log for debugging
      console.error(`[chatId PUT] User not found for identifier: ${userIdentifier} (raw: ${userIdentifierRaw})`);
      // Try to find any user with similar email to help debug
      const similarUsers = await prisma.user.findMany({
        where: {
          OR: [
            { email: { contains: userIdentifier.split('@')[0] || '', mode: 'insensitive' } },
            { uuid: { contains: userIdentifier.split('@')[0] || '', mode: 'insensitive' } },
          ],
        },
        select: { uuid: true, email: true },
        take: 5,
      });
      if (similarUsers.length > 0) {
        console.error(`[chatId PUT] Found similar users:`, similarUsers);
      }
      return NextResponse.json(
        { error: 'User not found' },
        { status: 404 }
      );
    }
    
    // The link is saved as before: the game only calls this with a chat ID it checked with the Matrix server, so this account owns it, and any
    // other account still holding it got it from an older, unchecked claim: take it off them (stamp and all).
    // It is stamped as verified only for a request signed with the secret the game and Orbit share (lib/chat-link-proof.ts): the admin credential
    // this route takes is shared by everything that talks to Orbit and does not show that the game made the check. Without a valid proof the stamp
    // is not written, and an old stamp is cleared when the id changes (a stamp belongs to the id it was written for).
    const verified = chatLinkProofIsValid({
      identifier: userIdentifier,
      chatId,
      issuedAt: request.headers.get(CHAT_LINK_ISSUED_AT_HEADER),
      signature: request.headers.get(CHAT_LINK_SIGNATURE_HEADER),
    });
    // Two requests for the same Matrix id on different accounts must not both pass the "nobody else holds it" step before either has written (each
    // would see no holder, and no unique index backs this column). Transaction-scoped advisory locks on the Matrix ids make the second wait for the
    // first to commit, and then take the id off it: the last request to commit holds the link alone. Both the new id and the id the account holds
    // now are locked, in one fixed order for every request, so two accounts swapping ids cannot each wait on the other's row. The account's own row
    // is then read FOR UPDATE: that read is what the stamp decision and the write rest on, and it must be the id the advisory locks were taken for.
    // If it is not (another request moved the account between the first look and the locks), the transaction ends and starts again with a fresh
    // look; a deadlock Postgres still finds (40P01) is retried the same way, a few times, and then answered as a retryable 503.
    // The stamp itself is bound to the id it vouches for (`matrix_chat_verified_id`), so no race or older writer can make it authorize another one.
    let outcome: 'saved' | 'held_by_checked_link' | 'busy' = 'busy';
    for (let attempt = 0; attempt < MAX_ATTEMPTS && outcome === 'busy'; attempt++) {
      const seen = attempt === 0 ? user : await prisma.user.findUnique({ where: { id: user.id } });
      if (!seen) break;
      try {
        outcome = await prisma.$transaction(async (tx) => {
          const keys = [...new Set([chatId, seen.matrixChatId].filter((id): id is string => !!id))].sort();
          for (const key of keys) await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
          const [current] = await tx.$queryRaw<{ matrix_chat_id: string | null }[]>`SELECT matrix_chat_id FROM users WHERE id = ${user.id} FOR UPDATE`;
          if (!current || (current.matrix_chat_id ?? null) !== (seen.matrixChatId ?? null)) return 'busy' as const;
          // A request with no valid proof proves nothing about the id it names, so it must not take a link away from an account whose link the game
          // has checked for exactly that id: the real owner's answers would wait until they next sign in. (A signed request is the game's own word
          // and does move it.)
          if (!verified) {
            const checkedHolder = await tx.user.count({ where: { matrixChatId: chatId, id: { not: user.id }, matrixChatVerifiedAt: { not: null }, matrixChatVerifiedId: chatId } });
            if (checkedHolder > 0) return 'held_by_checked_link' as const;
          }
          await tx.user.updateMany({
            where: { matrixChatId: chatId, id: { not: user.id } },
            data: { matrixChatId: null, matrixChatVerifiedAt: null, matrixChatVerifiedId: null },
          });
          // Signed: stamped for this id. Unsigned: an id that is not the one on file loses any stamp; the same id keeps the one it has (which
          // counts only if it vouches for this very id).
          const same = current.matrix_chat_id === chatId;
          await tx.user.update({
            where: { id: user.id },
            data: {
              matrixChatId: chatId,
              ...(verified ? { matrixChatVerifiedAt: new Date(), matrixChatVerifiedId: chatId } : same ? {} : { matrixChatVerifiedAt: null, matrixChatVerifiedId: null }),
            },
          });
          return 'saved' as const;
        });
      } catch (error) {
        if (!isDeadlock(error)) throw error;
        outcome = 'busy';
      }
    }
    if (outcome === 'busy') {
      return NextResponse.json({ error: 'The chat link was changing at the same time; try again' }, { status: 503, headers: { 'Retry-After': '1' } });
    }
    if (outcome === 'held_by_checked_link') {
      return NextResponse.json(
        { error: 'This chat ID is checked for another account; only a signed request from the game can move it' },
        { status: 409 }
      );
    }

    return NextResponse.json({ success: true, verified });
  } catch (error) {
    if (error instanceof Error && error.message === 'Unauthorized') {
      return NextResponse.json(
        { error: 'Unauthorized' },
        { status: 401 }
      );
    }
    
    console.error('Error in /api/members/[memberUUID]/chatId:', error);
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}

