import { NextRequest, NextResponse } from 'next/server';
import { requireServiceToken } from '@/lib/service-tokens';
import { checkRun, finishRun, runReportSchema } from '@/lib/brick-items';
import { itemsFailed } from '@/lib/brick-item-api';

export const runtime = 'nodejs';

/**
 * GET /api/bricks/items/runs/:runId
 * May this run take its next step? Asked before every step that reaches outside Universe, not once per run. The answer is no
 * from the moment the item is paused, finished, deleted or changed, or its Brick is switched off or deleted.
 * With ?paidBy=universe (the model it reached is paid by Universe AI), a run handed out as running on its owner's own key is first
 * checked against their usage, as a claim is, and answered { ok: false, reason: 'no_room' } when there is none.
 * Takes ?attempt=N (the try it holds), and the answer is no (stale) for an older try after the run was handed out again, and no (expired) once its lease has passed.
 * Answers { ok: true } or { ok: false, reason }.
 *
 * Auth: service token only.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ runId: string }> }) {
  try {
    requireServiceToken(request);
    const { runId } = await params;
    const attempt = Number(new URL(request.url).searchParams.get('attempt'));
    if (!Number.isInteger(attempt) || attempt < 1) return NextResponse.json({ error: 'attempt is the try the Brick server holds' }, { status: 400 });
    const paidBy = new URL(request.url).searchParams.get('paidBy') === 'universe' ? ('universe' as const) : undefined;
    const answer = await checkRun(runId, attempt, new Date(), paidBy);
    return NextResponse.json(answer, { status: !answer.ok && answer.reason === 'not_found' ? 404 : 200 });
  } catch (error) {
    return itemsFailed(error, 'Checking a run');
  }
}

/**
 * POST /api/bricks/items/runs/:runId
 *   { attempt, state: done | failed, outcome?: quiet | spoke | waiting, result?, error?, progress?: { statusLine?, steps?, waitingFor? }, reached?, ask?: unsure | date_passed, askAgain?,
 *     complete?, more?, raised?: [{ source, ref, state? }], held?: [{ source, ref, state? }] }
 * How the run went. It is recorded as reported, failed ones too; what it means for the item is applied only while the item
 * is still as it was when the run was claimed. Answers { item, applied, failuresInRow, tellPerson, askPerson }: `tellPerson` is true once, when a failure is the one Brick must tell
 * the person about (the first for a reminder or briefing; for a watch or goal the one that reaches the Limits setting). `reached` is a goal that found its
 * outcome, with the evidence in `result`: it never closes the goal, it raises the goal's question (only its owner closes it). `ask` is a goal that is not sure it reached its outcome, or whose date has passed: `askPerson` names that question once
 * (close it, keep going, change it) until the bot server confirms it asked (POST .../asked), and later checks add none while it is open.
 * `complete` says the run saw everything it meant to (it moves the check's "look from here" time only when the item was unchanged and, if it spoke, its message was delivered).
 * `raised` and `held` are the source's own ids for what the run saw and what it left out because it was already told (never a subject, words or a link): they are
 * kept for the next run of the same check. What the person was TOLD is kept when the message is delivered (POST .../delivered, `report.raised`), not here.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ runId: string }> }) {
  try {
    requireServiceToken(request);
    const { runId } = await params;
    const parsed = runReportSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: 'Invalid input data', details: parsed.error.issues }, { status: 400 });
    const answer = await finishRun(runId, parsed.data);
    if (!answer.ok) return NextResponse.json({ error: answer.error }, { status: answer.status });
    return NextResponse.json({ item: answer.item, applied: answer.applied, failuresInRow: answer.failuresInRow, tellPerson: answer.tellPerson, askPerson: answer.askPerson });
  } catch (error) {
    return itemsFailed(error, 'Reporting a run');
  }
}
