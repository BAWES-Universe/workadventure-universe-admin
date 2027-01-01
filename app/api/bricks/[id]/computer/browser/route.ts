import { NextRequest } from 'next/server';
import { brickJson } from '@/lib/brick-api';
import { asOwner, notFound, optionsFor } from '@/lib/computer-api';
import { browserPage, forgetSignIns, openBrowser, type BrowserRefusal } from '@/lib/computer';

export const runtime = 'nodejs';
export const OPTIONS = optionsFor;

const SAYS: Record<Exclude<BrowserRefusal, 'not_found' | 'rule'>, string> = {
  off: 'The computer is off',
  not_open: 'Computers are not open right now',
  paused: 'Computers are paused right now',
  busy: 'The computer is busy. Try again when it is done.',
  allowance: 'This month’s computer time is used up',
  pool: 'All our computers are busy right now. Try again in a moment.',
  not_secured: 'The computer could not be made ready for you. Try again.',
  failed: 'The browser could not be opened. Try again.',
};

/**
 * POST /api/bricks/:id/computer/browser { title? } - "Open browser": the owner uses their Brick's browser themselves. Wakes the computer, is counted as computer time until
 * they hand back (`/hand-back` closes it), and answers `{ job }` once the screen is theirs. A refusal is 409 `{ error, reason }` (`rule` says the rule's own words).
 */
export const POST = (request: NextRequest, { params }: { params: Promise<{ id: string }> }) =>
  asOwner(request, params, async (id, ownerId) => {
    const body = (await request.json().catch(() => null)) as { title?: unknown } | null;
    const opened = await openBrowser(id, ownerId, typeof body?.title === 'string' ? body.title : '');
    if (opened.ok) return brickJson(request, { job: opened.job });
    if (opened.reason === 'not_found') return notFound(request);
    return brickJson(request, { error: opened.reason === 'rule' ? (opened.words ?? '') : SAYS[opened.reason], reason: opened.reason }, 409);
  });

/** GET /api/bricks/:id/computer/browser - which site the owner's open browser is on: `{ page: { host, secure } | null }`. */
export const GET = (request: NextRequest, { params }: { params: Promise<{ id: string }> }) =>
  asOwner(request, params, async (id, ownerId) => {
    const page = await browserPage(id, ownerId);
    return page === 'not_found' ? notFound(request) : brickJson(request, { page });
  });

/** DELETE /api/bricks/:id/computer/browser - "Forget sign-ins": what the owner signed in to with "Open browser" is thrown away. Answers with the computer. */
export const DELETE = (request: NextRequest, { params }: { params: Promise<{ id: string }> }) =>
  asOwner(request, params, async (id, ownerId) => {
    const view = await forgetSignIns(id, ownerId);
    return view ? brickJson(request, { computer: view }) : notFound(request);
  });
