import { NextRequest } from 'next/server';
import { prisma } from './db';
import { getSessionId, getSessionData } from './auth-token';
import { isSuperAdmin } from './super-admin';

export interface SessionUser {
  id: string;
  uuid: string;
  email: string | null;
  name: string | null;
  tags: string[];
  isSuperAdmin: boolean;
}

/**
 * Get current user from session token (checks Authorization header first, then cookie)
 */
export async function getSessionUser(request: NextRequest): Promise<SessionUser | null> {
  const user = await getAccountSession(request);
  // Asked to be deleted (Orbit #509): signed in only to keep the account, so every other page and call is closed to them
  if (!user || user.leaving) return null;
  const { leaving: _leaving, ...session } = user;
  return session;
}

/** The session, also of an account that waits to be deleted. Only the account's own routes and /api/auth/me use this. */
export async function getAccountSession(request: NextRequest): Promise<(SessionUser & { leaving: { dueAt: Date } | null }) | null> {
  try {
    // Check for session ID in cookie or URL
    const sessionId = getSessionId(request);
    
    if (!sessionId) {
      return null;
    }

    // Get session data from store or parse legacy token
    const session = await getSessionData(sessionId);
    
    if (!session) {
      return null;
    }
    
    // Verify user still exists
    const user = await prisma.user.findUnique({
      where: { id: session.userId },
      select: {
        id: true,
        uuid: true,
        email: true,
        name: true,
        sessionsEndedAt: true,
        accountDeletion: { select: { dueAt: true } },
      },
    });

    // A session made before a deletion was asked for is over, also after "Keep my account"
    if (!user || (user.sessionsEndedAt && session.createdAt < user.sessionsEndedAt.getTime())) {
      return null;
    }

    return {
      id: user.id,
      uuid: user.uuid,
      email: user.email,
      name: user.name,
      tags: session.tags || [],
      isSuperAdmin: isSuperAdmin(user.email),
      leaving: user.accountDeletion ? { dueAt: user.accountDeletion.dueAt } : null,
    };
  } catch (error) {
    console.error('Get session user error:', error instanceof Error ? error.message : 'Unknown error');
    return null;
  }
}

/**
 * Require authentication - throws if not authenticated
 */
export async function requireSession(request: NextRequest): Promise<SessionUser> {
  const user = await getSessionUser(request);
  
  if (!user) {
    throw new Error('Unauthorized');
  }
  
  return user;
}

