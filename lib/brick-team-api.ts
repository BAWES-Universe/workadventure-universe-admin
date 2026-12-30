import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { brickJson, brickOwner } from '@/lib/brick-api';
import { BrickPeopleError } from '@/lib/brick-members';
import type { TeamActor } from '@/lib/brick-team-access';
import { corsHeaders } from '@/lib/cors';
import { prisma } from '@/lib/db';
import { validateServiceToken } from '@/lib/service-tokens';

type Context = { params: Promise<{ id: string }> };
type Operation = (botId: string, actor: TeamActor, body?: unknown) => Promise<unknown>;

export const teamOptions = (request: NextRequest) => NextResponse.json({}, { headers: corsHeaders(request, 'GET, POST, OPTIONS') });

/**
 * Play names nobody. The bot server supplies the verified sender of the current turn separately
 * from the model's arguments. Neither an admin token nor an actor in the body stands in for them.
 */
export function teamEndpoint(channel: 'play' | 'service', operation: Operation) {
  return async (request: NextRequest, { params }: Context): Promise<NextResponse> => {
    const answer = (data: unknown, status = 200) => {
      const response = channel === 'play' ? brickJson(request, data, status) : NextResponse.json(data, { status });
      response.headers.set('Cache-Control', 'private, no-store');
      return response;
    };
    try {
      let actor: TeamActor;
      if (channel === 'service') {
        if (!validateServiceToken(request)) return answer({ error: 'Unauthorized' }, 401);
        const query = request.nextUrl.searchParams;
        const uuid = z.string().min(1).max(256).parse(query.get('userUuid'));
        const roomId = z.string().regex(/^!\S{1,254}$/).optional().parse(query.get('roomId') ?? undefined);
        const person = await prisma.user.findUnique({ where: { uuid }, select: { id: true, isGuest: true } });
        if (!person || person.isGuest) throw new BrickPeopleError('not_found');
        actor = { userId: person.id, roomId, service: true };
      } else {
        const person = await brickOwner(request);
        if (person.response) return person.response;
        actor = { userId: person.userId, service: false };
      }
      const { id } = await params;
      const body = request.method === 'POST' ? await request.json().catch(() => null) : undefined;
      return answer(await operation(id, actor, body));
    } catch (error) {
      if (error instanceof BrickPeopleError) return answer({ error: error.message, code: error.code }, error.status);
      if (error instanceof z.ZodError) return answer({ error: 'Invalid input data' }, 400);
      // A database error can include the words a person did not share. Never log the request or the error text.
      console.error('[Brick] Team operation failed');
      return answer({ error: 'Internal server error' }, 500);
    }
  };
}
