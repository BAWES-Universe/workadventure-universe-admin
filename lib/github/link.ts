import { prisma } from '@/lib/db';
import { isSharedOnMapBot } from '@/lib/map-share';
import { recordMeterEvent } from '@/lib/meter';
import { personKeyOf } from '@/lib/meter-values';
import type { LinkAnswer } from '@/lib/app-adapter/types';
import type { FetchLike } from '@/lib/github/api';
import { gitHubToken, GITHUB_SOURCE } from '@/lib/github/connection';
import { checkWorkflows, GITHUB_TOOLS, isGitHubTool, repoOfCall, runGitHubTool, takesOneRepo, WORKFLOW_TOOLS, type ToolResult, type WorkflowPins } from '@/lib/github/tools';
import { CHANGE_WORKFLOWS } from '@/lib/github/actions';
import { WORKFLOW_WORDS } from '@/lib/github/workflow-change';
import { digestOf } from '@/lib/bot-actions';
import type { ActionJudge } from '@/lib/app-actions/grant';
import { gitHubJudgeFor } from '@/lib/github/judge';
import { offWords, refusalAnswer } from '@/lib/app-actions/link-guard';
import { askedFirstWords } from '@/lib/app-actions/share-guard';
import { ACCESS_META_KEY, accessCase, accessWords, cleanRepo, connectionKind, REACHABLE_WORDS, tokenForRepo, tokenRefused, UNKNOWN_WORDS, type GitHubAccessCard } from '@/lib/github/access';

/**
 * A person's GitHub, answered by Orbit itself as an app link (game #2041): the bot server sends it the same messages it sends any
 * app (POST /api/ready-made/link), and Orbit runs the tool with the person's own token, which never leaves Orbit.
 */

export type GitHubLinkOutcome = { status: 'done'; answer: LinkAnswer } | { status: 'gone' | 'not_owner' | 'already_asked' | 'unavailable' | 'refused' };

const METHODS = new Set(['initialize', 'notifications/initialized', 'tools/list', 'tools/call']);

const eventIdOf = (botId: string, callId: string) => `github:${botId}:${callId}`;

/**
 * A call sent twice never runs twice (a second "merge" or a second issue), on any Orbit server and after a restart: the call is
 * written to the meter first, under an id taken from the call's own id, and a second write of the same id is refused. GitHub costs
 * nothing, so the row counts no use and no money (quantity 0, cost 0) and is paid by the person (their own GitHub); it is only the
 * record that this call was asked. A call that certainly changed nothing on GitHub is let go again (see linkGitHub).
 */
async function firstTime(input: { botId: string; ownerId: string; connectionId: string; callId: string; tool: string }): Promise<boolean> {
  const written = await recordMeterEvent({
    eventId: eventIdOf(input.botId, input.callId),
    kind: 'app_use',
    pool: 'chat',
    occurredAt: new Date(),
    personKey: personKeyOf({ personId: input.ownerId }),
    personId: input.ownerId,
    botId: input.botId,
    brick: true,
    payerKind: 'person',
    payerPersonId: input.ownerId,
    // Not 'app': that route is what Composio's calls are counted by
    route: 'github',
    jobId: null,
    quantity: 0,
    unit: 'use',
    costMicros: 0,
    basis: 'measured',
    sourceRef: null,
    detail: { toolkit: 'github', tool: input.tool, connectionId: input.connectionId },
  });
  return written.recorded;
}

/**
 * GitHub said no on a repository (403, or a 404 that may be one): Universe looks at why, adds plain words for the Brick, and gives the
 * card for the person (lib/github/access.ts). Never throws: when it cannot tell, the Brick is told so.
 */
async function explainRefusal(
  input: { connectionId: string; repo: unknown; token: string | null; usedRepoKey: boolean; status: 403 | 404; changedNothing: boolean; unreadableKey?: boolean; forFork?: boolean },
  fetchImpl: FetchLike,
): Promise<{ words: string; card?: GitHubAccessCard }> {
  try {
    const repo = cleanRepo(input.repo);
    if (!repo) return { words: UNKNOWN_WORDS };
    // A saved key that can't be read: the card to save a new one or remove it needs nothing from GitHub, only the repository's name, so
    // it is there even when GitHub can't be asked
    if (input.unreadableKey) {
      const card: GitHubAccessCard = { repo, account: repo.split('/')[0], accountType: 'Organization', case: 'key_refused', yours: false, partly: false };
      return { words: accessWords(card, { changedNothing: input.changedNothing, unreadableKey: true }), card };
    }
    const kind = await connectionKind(input.connectionId);
    const found = await accessCase({ repo, token: input.token, login: input.usedRepoKey ? null : kind.login, ownKey: kind.ownKey && !input.usedRepoKey, usedRepoKey: input.usedRepoKey, status: input.status }, fetchImpl);
    if (found.kind === 'card') return { words: accessWords(found.card, { changedNothing: input.changedNothing, forFork: input.forFork }), card: found.card };
    return { words: found.kind === 'reachable' ? REACHABLE_WORDS : UNKNOWN_WORDS };
  } catch (error) {
    console.error('[GitHub] Could not look at a refusal:', error instanceof Error ? error.message : 'unknown');
    return { words: UNKNOWN_WORDS };
  }
}

/** Where the bot server's gate reads what Orbit found before a GitHub change (check mode): whether its card must ask about a workflow. */
export const WORKFLOW_CHECK_META_KEY = 'universe/github_workflows';

export interface WorkflowCheckAnswer {
  /** The card must also ask about changing a workflow (its added line), and its tap is that OK. */
  ask: boolean;
  /** Nothing may run: the words the Brick reads (Off, a key, or Universe couldn't be sure). */
  stop?: string;
  /**
   * Universe could not finish the check (the sign-in is due or needs Reconnect, or GitHub could not be read just now). Present only as `true`, never as
   * `false`, and only together with `ask: false`: a bot server that does not know this field reads the answer exactly as before, and one that
   * finds it missing reads the check as done. The card may say the check could not finish; the call itself checks again and asks if it must.
   */
  unchecked?: true;
}

/**
 * A call the person said yes to on a card: the bot server runs an approved card with the claimed attempt's id as the call's id, so Orbit
 * finds the card from the call itself, never from anything the model wrote. It counts only while that attempt is the one claimed and its
 * lease runs, for this Brick, this GitHub link of it (the card's server is the one the call goes through: a card made for another link of
 * the Brick never counts here), this tool and exactly these arguments (the digest the card was saved with). Once: a call id is counted once
 * (firstTime), and the claim is one attempt. Null when the call is no such card's.
 */
export async function approvedCall(
  botId: string,
  serverId: string | null,
  callId: string | null,
  tool: string,
  args: Record<string, unknown>,
  now: () => Date = () => new Date(),
): Promise<{ coversWorkflows: boolean } | null> {
  if (!callId || !serverId) return null;
  const attempt = await prisma.botActionAttempt.findUnique({
    where: { id: callId },
    select: { state: true, leaseExpiresAt: true, request: { select: { botId: true, toolName: true, status: true, connectionRef: true, argumentsDigest: true, coversWorkflows: true } } },
  });
  // The clock is read after the lookup: a read that began before the lease ran out and came back after it never counts. This is the last
  // step before the call runs (workflowPlan asks it after its reads), so no approval past its lease starts a write
  if (!attempt || attempt.state !== 'claimed' || attempt.leaseExpiresAt.getTime() <= now().getTime()) return null;
  const card = attempt.request;
  if (card.botId !== botId || card.connectionRef !== serverId || card.status !== 'running' || card.toolName !== tool) return null;
  if (digestOf(card.toolName, card.connectionRef, args) !== card.argumentsDigest) return null;
  return { coversWorkflows: card.coversWorkflows };
}

/**
 * Change workflow files, judged with the action's own choice (consensus 9 Dec 2026): what stops this call, or the pins to run it with.
 * Universe must be sure unless both choices are Right away and no key is used; then nothing is read. When sure it changes a workflow:
 * Off stops it, a key for one repository stops it, and Asks first needs a card that asked about it (`approved`); Asks first on the
 * action's own choice is the gate's to ask, as for every action. A failed read is the tool's own answer.
 */
async function workflowPlan(
  input: { token: string; usesKey: boolean; name: string; args: Record<string, unknown>; judge: ActionJudge; brick: string; repo: unknown; approved: () => Promise<{ coversWorkflows: boolean } | null> },
  fetchImpl: FetchLike,
): Promise<{ stop: ToolResult; why: 'failed' | 'unsure' | 'off' | 'key' | 'ask' } | { pins: WorkflowPins; ask: boolean }> {
  const own = input.judge.judge(input.name);
  const workflows = input.judge.judge(CHANGE_WORKFLOWS);
  if (!input.usesKey && own.setting === 'rightAway' && workflows.setting === 'rightAway') return { pins: {}, ask: false };
  const checked = await checkWorkflows(input.token, input.name, input.args, fetchImpl);
  if ('failed' in checked) return { stop: checked.failed, why: 'failed' };
  const stop = (why: 'unsure' | 'off' | 'key' | 'ask', text: string) => ({ stop: { text, isError: true, changedNothing: true }, why });
  if (checked.verdict === 'unsure') return stop('unsure', checked.why ? WORKFLOW_WORDS[checked.why] : WORKFLOW_WORDS.unsure);
  if (checked.verdict === 'same') return { pins: checked.pins, ask: false };
  if (workflows.setting === 'off') return stop('off', WORKFLOW_WORDS.off(input.brick));
  if (input.usesKey) return stop('key', WORKFLOW_WORDS.key(cleanRepo(input.repo) ?? 'this repository', input.brick));
  if (workflows.setting === 'asksFirst' && !(await input.approved())?.coversWorkflows) {
    return stop('ask', `${workflows.title} asks first for ${input.brick} in GitHub, and this changes a workflow, so nothing was changed. Ask for it again: the person gets a card for it.`);
  }
  return { pins: checked.pins, ask: workflows.setting === 'asksFirst' };
}

const rpc = (id: unknown, result: unknown, status = 200): LinkAnswer => ({
  status,
  contentType: 'application/json',
  sessionId: null,
  body: JSON.stringify({ jsonrpc: '2.0', id: id ?? null, result }),
});

/** Check mode: what the gate's card must ask, or why nothing may run. Never runs or counts anything. */
async function checkCall(
  input: { botId: string; connectionId: string; message: Record<string, unknown>; name: string; botName: string; judge: ActionJudge; id: unknown },
  fetchImpl: FetchLike,
): Promise<GitHubLinkOutcome> {
  const answer = (found: WorkflowCheckAnswer) => ({ status: 'done' as const, answer: rpc(input.id, { content: [], _meta: { [WORKFLOW_CHECK_META_KEY]: found } }) });
  const params = (input.message.params ?? {}) as { arguments?: unknown };
  const args = params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments) ? (params.arguments as Record<string, unknown>) : {};
  const verdict = input.judge.judge(input.name);
  if (verdict.setting === 'off') return answer({ ask: false, stop: offWords([verdict], input.botName, 'GitHub') });
  if (!WORKFLOW_TOOLS.has(input.name)) return answer({ ask: false });
  const repo = repoOfCall(input.name, args);
  // Only looking: a sign-in that is due for renewal is never renewed here (GitHub turns the old one off, and nothing was approved yet)
  const token = await tokenForRepo(input.connectionId, repo, fetchImpl, { renew: false });
  // No token now (or none without a renewal): the call itself says why (and shows its card) and classifies the change again, so the card gets no extra line, but it can say the check did not finish
  if (token.status !== 'ok') return answer({ ask: false, unchecked: true });
  const plan = await workflowPlan({ token: token.token, usesKey: token.repoKey === true, name: input.name, args, judge: input.judge, brick: input.botName, repo, approved: async () => null }, fetchImpl);
  if ('stop' in plan) {
    // Asks first with no card yet: that is the card's to ask. A read that failed is the call's own answer, said when it runs
    if (plan.why === 'ask') return answer({ ask: true });
    if (plan.why === 'failed') return answer({ ask: false, unchecked: true });
    return answer({ ask: false, stop: plan.stop.text });
  }
  return answer({ ask: plan.ask });
}

/** The words that stop an action by the Brick's settings: Off stops anyone, Asks first stops someone who isn't the owner. */
function stoppedBy(judge: ActionJudge, tool: string, others: boolean, brick: string): string | null {
  const verdict = judge.judge(tool);
  if (verdict.setting === 'off') return offWords([verdict], brick, 'GitHub');
  return others && verdict.setting === 'asksFirst' ? askedFirstWords([verdict], brick, 'GitHub') : null;
}

export async function linkGitHub(
  input: { botId: string; connectionId: string; ownerId: string; message: Record<string, unknown>; callId: string | null; check?: boolean; /** The Brick's server row the call goes through (a card's link). */ serverId?: string; /** Someone other than the owner is asking (a map Brick's share). */ others?: boolean; /** On a map Brick: asked again right before the call leaves. */ stillAllowed?: () => Promise<boolean> },
  fetchImpl: FetchLike = fetch,
): Promise<GitHubLinkOutcome> {
  const method = typeof input.message.method === 'string' ? input.message.method : '';
  if (!METHODS.has(method)) return { status: 'refused' };
  const connection = await prisma.appConnection.findFirst({ where: { id: input.connectionId, ownerId: input.ownerId, source: GITHUB_SOURCE }, select: { id: true } });
  if (!connection) return { status: 'gone' };
  const bot = await prisma.bot.findUnique({ where: { id: input.botId }, select: { roomId: true, ownerId: true, name: true } });
  // A person's own Brick, or a map Brick they let use this App (lib/map-share.ts; the use check before this decided who is asking)
  if (!bot || (bot.roomId === null ? bot.ownerId !== input.ownerId : !(await isSharedOnMapBot(input.botId, input.connectionId)))) return { status: 'not_owner' };
  // What this Brick may do with each GitHub action (lib/github/judge.ts): the second guard after the bot server's gate. An action that is
  // Off is never listed and never runs; Asks first is the gate's to ask (its card), so it runs once the call comes here
  const judge = method === 'tools/list' || method === 'tools/call' ? await gitHubJudgeFor(input.botId, input.connectionId) : null;
  if ((method === 'tools/list' || method === 'tools/call') && !judge) return { status: 'gone' };

  const id = input.message.id;
  switch (method) {
    case 'initialize': {
      const params = (input.message.params ?? {}) as { protocolVersion?: unknown };
      return {
        status: 'done',
        answer: rpc(id, {
          protocolVersion: typeof params.protocolVersion === 'string' ? params.protocolVersion : '2025-03-26',
          capabilities: { tools: {} },
          serverInfo: { name: 'github', title: 'GitHub', version: '1.0.0' },
        }),
      };
    }
    case 'notifications/initialized':
      return { status: 'done', answer: { status: 202, contentType: null, sessionId: null, body: '' } };
    case 'tools/list': {
      // Not signed in (or the sign-in was lost): only what a key saved for one repository can still run (tools on one repository), so
      // the Brick neither offers what it cannot do nor hides what it can. No key: no tools until the owner signs in again
      const token = await gitHubToken(input.connectionId, fetchImpl);
      const allowed = GITHUB_TOOLS.filter((tool) => judge!.judge(tool.name).setting !== 'off');
      if (token.status === 'ok') return { status: 'done', answer: rpc(id, { tools: allowed }) };
      // The sign-in needs Reconnect, or could not be renewed just now: keys saved for one repository still work there
      const keys = await prisma.gitHubRepoKey.count({ where: { connectionId: input.connectionId } });
      if (keys > 0) return { status: 'done', answer: rpc(id, { tools: allowed.filter((tool) => takesOneRepo(tool.name)) }) };
      if (token.status === 'unavailable') return { status: 'unavailable' };
      return { status: 'done', answer: rpc(id, { tools: [] }) };
    }
    default: {
      const params = (input.message.params ?? {}) as { name?: unknown; arguments?: unknown };
      if (typeof params.name !== 'string' || !isGitHubTool(params.name)) return { status: 'refused' };
      // Check mode (the gate, before its card): only reads, runs nothing, counts nothing
      if (input.check) return checkCall({ ...input, name: params.name, botName: bot.name, judge: judge!, id }, fetchImpl);
      if (!input.callId) return { status: 'refused' };
      // Off for this Brick: nothing runs, nothing is kept, and the Brick is told so it can say it and offer what it may do
      const verdict = judge!.judge(params.name);
      if (verdict.setting === 'off') return { status: 'done', answer: refusalAnswer(id, offWords([verdict], bot.name, 'GitHub')) };
      // Someone else's call never runs what asks the owner first: the owner's card runs as the owner
      if (input.others && verdict.setting === 'asksFirst') return { status: 'done', answer: refusalAnswer(id, askedFirstWords([verdict], bot.name, 'GitHub')) };
      const args = params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments) ? (params.arguments as Record<string, unknown>) : {};
      // The token first: when none can be had (or the owner must sign in again) nothing runs and nothing is kept, so the same call
      // may be asked again once it can work. A key saved for just this repository is used for it, whatever the sign-in's state
      // Only a tool that works on one repository names one: an extra `repo` on any other tool never picks a saved key
      const repo = repoOfCall(params.name, args);
      const token = await tokenForRepo(input.connectionId, repo, fetchImpl);
      if (token.status === 'unavailable') return { status: 'unavailable' };
      // The key saved for this repository can't be read any more: nothing runs (not even with the sign-in in its place), and the person
      // gets the key card to save a new one or remove it. Nothing is kept, so the same call may be asked again once it is fixed
      if (token.status === 'key_unreadable') {
        // The card needs only the repository's name (explainRefusal), so the sign-in is not looked up: that could wait for a renewal for nothing
        const why = await explainRefusal(
          { connectionId: input.connectionId, repo, token: null, usedRepoKey: true, status: 403, changedNothing: true, unreadableKey: true },
          fetchImpl,
        );
        const text = why.card ? why.words : `Universe can no longer read the key the person saved for ${cleanRepo(repo)}, so nothing was sent to GitHub. Tell them in one short line that it has to be saved again, or removed to use their GitHub sign-in.`;
        return { status: 'done', answer: rpc(id, { content: [{ type: 'text', text }], isError: true, ...(why.card ? { _meta: { [ACCESS_META_KEY]: why.card } } : {}) }) };
      }
      if (token.status === 'reconnect') {
        return { status: 'done', answer: rpc(id, { content: [{ type: 'text', text: 'GitHub needs the owner to sign in again (Apps, GitHub, Reconnect).' }], isError: true }) };
      }
      // Getting the token can wait for a renewal, and the owner's choices can change meanwhile: judged again by what they say now
      const judged = await gitHubJudgeFor(input.botId, input.connectionId);
      if (!judged) return { status: 'gone' };
      const stopped = stoppedBy(judged, params.name, input.others === true, bot.name);
      if (stopped) return { status: 'done', answer: refusalAnswer(id, stopped) };
      // Who may use it can have been narrowed since this call was let in
      if (bot.roomId !== null && input.stillAllowed && !(await input.stillAllowed())) return { status: 'not_owner' };
      if (!(await firstTime({ botId: input.botId, ownerId: input.ownerId, connectionId: input.connectionId, callId: input.callId, tool: params.name }))) {
        return { status: 'already_asked' };
      }
      // Running again a run that was started by hand (a deploy) is starting it again: it follows Run a workflow's choice, so it is done
      // here only when that is Right away, and otherwise through Run a workflow, which the gate asks for first
      const workflow = judged.judge('github_run_workflow');
      const handStartedRerun =
        params.name === 'github_rerun_ci' && workflow.setting !== 'rightAway'
          ? `This run was started by hand, like a deploy, so running it again is the same as ${workflow.title}, which ${workflow.setting === 'off' ? `is off for ${bot.name} in GitHub` : 'asks first'}. Nothing was run.${workflow.setting === 'off' ? '' : ` Use ${workflow.title} for it instead.`}`
          : undefined;
      // Commit files onto a branch that is not there makes it: that is Make a branch, so it follows Make a branch's choice too
      const branch = judged.judge('github_create_branch');
      const newBranchStop =
        params.name === 'github_write_files' && branch.setting !== 'rightAway'
          ? `This branch is not there yet, and making it is ${branch.title}, which ${branch.setting === 'off' ? `is off for ${bot.name} in GitHub` : 'asks first'}. Nothing was committed.${branch.setting === 'off' ? ' Commit onto a branch that is already there instead.' : ` Use ${branch.title} first, then commit again.`}`
          : undefined;
      // A change that may touch a workflow is checked first (only reads): a stop changes nothing, and the pins keep what was checked
      const tool = params.name;
      let plan: Awaited<ReturnType<typeof workflowPlan>> | { pins: WorkflowPins; ask: boolean };
      try {
        plan = WORKFLOW_TOOLS.has(tool)
          ? await workflowPlan(
              { token: token.token, usesKey: token.repoKey === true, name: params.name, args, judge: judged, brick: bot.name, repo, approved: () => approvedCall(input.botId, input.serverId ?? null, input.callId, tool, args) },
              fetchImpl,
            )
          : { pins: {}, ask: false };
      } catch (error) {
        // The plan only reads (GitHub, the card): nothing was sent, so the call is let go before the error goes on, and the same call
        // may be asked again once it can work
        await prisma.meterEvent.deleteMany({ where: { eventId: eventIdOf(input.botId, input.callId) } });
        throw error;
      }
      const result =
        'stop' in plan
          ? plan.stop
          : await runGitHubTool(token.token, params.name, args, fetchImpl, {
              ...(handStartedRerun ? { handStartedRerun } : {}),
              ...(newBranchStop ? { newBranchStop } : {}),
              pins: plan.pins,
              // Asked once more right before anything changes on GitHub (the reads before it can take a while)
              beforeChange: async () => {
                if (bot.roomId !== null && input.stillAllowed && !(await input.stillAllowed())) return { notAllowed: true };
                const now = await gitHubJudgeFor(input.botId, input.connectionId);
                if (!now) return { notAllowed: true };
                const words = stoppedBy(now, tool, input.others === true, bot.name);
                return words ? { words } : null;
              },
              // A workflow change was let through by a card: its approval is looked at once more right before the branch moves
              ...(plan.ask ? { stillApproved: async () => !!(await approvedCall(input.botId, input.serverId ?? null, input.callId, tool, args))?.coversWorkflows } : {}),
            });
      // Certain that nothing changed on GitHub (only looked, answered or not, or GitHub turned the change down): the call is let
      // go, so the same call may be asked again. A change GitHub made or may have made stays asked, so it is never made twice.
      if (result.changedNothing) await prisma.meterEvent.deleteMany({ where: { eventId: eventIdOf(input.botId, input.callId) } });
      if (result.notAllowed) return { status: 'not_owner' };
      // A key for one repository that GitHub no longer takes is forgotten; the sign-in itself is left alone
      const cleanup = result.unauthorized ? await tokenRefused(input.connectionId, repo, token) : null;
      if (result.unauthorized && token.repoKey) {
        const name = cleanRepo(repo);
        // Only the tool's own word that nothing happened lets the Brick say so (a commit may be made before the key runs out)
        const nothing = result.changedNothing ? 'Nothing was changed.' : 'Part of it may already have been done on GitHub, so look there first before trying again.';
        const next =
          cleanup === 'replaced'
            ? `GitHub no longer takes the key that was used for ${name}, and the person has saved a newer one since. ${nothing} Tell them in one short line, and that the next try uses the newer key.`
            : cleanup === 'unreadable'
              ? `GitHub no longer takes the key that was used for ${name}, and Universe can't read the key saved for it now. ${nothing} Tell them in one short line that the key for it has to be saved again, or removed to use their GitHub sign-in.`
              : `GitHub no longer takes the key the person saved for ${name}, so Universe forgot it. ${nothing} Tell them in one short line, and that the next try uses their GitHub sign-in.`;
        // Not the tool's own words: they are about the sign-in ("reconnect"), which is fine here
        return { status: 'done', answer: rpc(id, { content: [{ type: 'text', text: next }], isError: true }) };
      }
      // The card is about the repository the call worked on; Make my own copy says no about the original, so it gets one too
      const about = repo ?? (params.name === 'github_fork_repo' ? args.repo : undefined);
      if (result.isError && result.denied && cleanRepo(about)) {
        const why = await explainRefusal(
          { connectionId: input.connectionId, repo: about, token: token.token, usedRepoKey: token.repoKey === true, status: result.denied, changedNothing: result.changedNothing === true, forFork: params.name === 'github_fork_repo' },
          fetchImpl,
        );
        return {
          status: 'done',
          answer: rpc(id, { content: [{ type: 'text', text: `${result.text} ${why.words}` }], isError: true, ...(why.card ? { _meta: { [ACCESS_META_KEY]: why.card } } : {}) }),
        };
      }
      return { status: 'done', answer: rpc(id, { content: [{ type: 'text', text: result.text }], isError: result.isError }) };
    }
  }
}
