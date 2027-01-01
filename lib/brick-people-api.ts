import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { z } from 'zod';
import { brickJson, brickOwner } from '@/lib/brick-api';
import { BrickPeopleError } from '@/lib/brick-members';

export const partSchema = z.enum(['runs', 'uses']);

/**
 * The frame of every route about who is in a Brick: a signed-in person, and each refusal answered in its own words with a
 * `code` the game can act on.
 */
export async function peopleRoute(request: NextRequest, run: (userId: string) => Promise<unknown>): Promise<NextResponse> {
  try {
    const person = await brickOwner(request);
    if (person.response) return person.response;
    return brickJson(request, (await run(person.userId)) ?? { ok: true });
  } catch (error) {
    if (error instanceof BrickPeopleError) return brickJson(request, { error: error.message, code: error.code }, error.status);
    if (error instanceof z.ZodError) return brickJson(request, { error: 'Invalid input data', details: error.issues }, 400);
    Sentry.captureException(error, { tags: { area: 'brick-people' } });
    console.error('Error with the people of a Brick:', error);
    return brickJson(request, { error: 'Internal server error' }, 500);
  }
}

/** The request's JSON body, read by `schema`; what is not there or does not fit is a 400. */
export const bodyOf = async <T>(request: NextRequest, schema: z.ZodType<T>): Promise<T> => schema.parse(await request.json().catch(() => null));
