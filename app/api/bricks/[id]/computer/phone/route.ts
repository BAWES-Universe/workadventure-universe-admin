import { NextRequest } from 'next/server';
import { brickJson } from '@/lib/brick-api';
import { asOwner, notFound, optionsFor } from '@/lib/computer-api';
import { hidePhonePage, openPageAddress, showPhonePage } from '@/lib/computer';

export const runtime = 'nodejs';
export const OPTIONS = optionsFor;
/** The longest address every common browser and server takes. */
const ADDRESS_MAX = 2000;

/**
 * POST /api/bricks/:id/computer/phone { width, height } - the browser the owner holds lays its pages out for a phone of this size, and keeps doing so while this
 * is asked again (lib/computer-phone-script). `{ page: { width, height, top } }`: the part of the screen to show. 409 when the computer is not in their hands.
 *
 * POST with { open } instead opens that web address in the page on screen: keys cannot reach the address bar of a page that fills the screen.
 */
export const POST = (request: NextRequest, { params }: { params: Promise<{ id: string }> }) =>
  asOwner(request, params, async (id, ownerId) => {
    const body = (await request.json().catch(() => null)) as { width?: unknown; height?: unknown; open?: unknown } | null;
    if (typeof body?.open === 'string') {
      if (body.open.length > ADDRESS_MAX) return brickJson(request, { error: 'That address could not be opened.' }, 409);
      const opened = await openPageAddress(id, ownerId, body.open);
      if (opened === 'not_found') return notFound(request);
      if (opened === 'not_yours') return brickJson(request, { error: 'The computer is not in your hands' }, 409);
      if (opened === 'failed') return brickJson(request, { error: 'That address could not be opened.' }, 409);
      return brickJson(request, { opened: true });
    }
    const width = Number(body?.width);
    const height = Number(body?.height);
    if (!Number.isFinite(width) || !Number.isFinite(height)) return brickJson(request, { error: 'A width and a height are needed' }, 400);
    const shown = await showPhonePage(id, ownerId, { width, height });
    if (shown === 'not_found') return notFound(request);
    if (shown === 'not_yours') return brickJson(request, { error: 'The computer is not in your hands' }, 409);
    if (shown === 'failed') return brickJson(request, { error: 'The phone page could not be shown. Try again.' }, 409);
    return brickJson(request, { page: shown });
  });

/** DELETE /api/bricks/:id/computer/phone - back to the computer's own layout ("Whole screen"). 409 when the browser could not be asked, so it may still be a phone page. */
export const DELETE = (request: NextRequest, { params }: { params: Promise<{ id: string }> }) =>
  asOwner(request, params, async (id, ownerId) => {
    const done = await hidePhonePage(id, ownerId);
    if (done === 'not_found') return notFound(request);
    if (done === 'failed') return brickJson(request, { error: 'The computer layout could not be put back.' }, 409);
    return brickJson(request, { off: true });
  });
