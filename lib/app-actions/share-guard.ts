import { prisma } from '@/lib/db';
import { settingsOf, type Setting } from '@/lib/mcp-tool-policy';
import { actionJudgeFor, ensureAppActionTools, stricterSetting, type ActionJudge, type ActionVerdict } from '@/lib/app-actions/grant';
import { paysOrDeletes, tapSetting } from '@/lib/app-actions/tap';

/**
 * What the owner of an App shared on a map Brick chose holds on Orbit's side too, at the call itself, whatever the bot server decided:
 * an action that is Off never runs, and one that asks first never runs for anyone but the owner (a card the owner said yes to runs as
 * the owner, so a call naming someone else is never a said-yes one).
 */

/** The judge of a map Brick's share. A grant not brought over to App actions yet is brought over now; one that can't be is judged by the strictest of its four headings, so an Off is never skipped. */
export async function sharedJudgeFor(botId: string, connectionId: string): Promise<ActionJudge | null> {
  const judge = await actionJudgeFor(botId, connectionId);
  if (judge) return judge;
  const grant = await prisma.botMcpServer.findFirst({
    where: { botId, connectionId },
    select: { id: true, lookUpSetting: true, makeSetting: true, changeSetting: true, deleteSendSetting: true, payDeleteSetting: true, connection: { select: { providerToolkit: true } } },
  });
  if (!grant) return null;
  await ensureAppActionTools(grant.id);
  const brought = await actionJudgeFor(botId, connectionId);
  if (brought) return brought;
  const strictest = Object.values(settingsOf(grant)).reduce<Setting>((worst, setting) => stricterSetting(worst, setting)!, 'rightAway');
  return {
    toolkit: grant.connection?.providerToolkit ?? '',
    knows: () => false,
    // Paying or deleting for good is never Right away (lib/app-actions/tap.ts)
    judge: (slug: string): ActionVerdict => ({ slug, title: slug, heading: 'deletesOrSends', setting: paysOrDeletes({ name: slug, app: grant.connection?.providerToolkit }) && strictest !== 'off' ? tapSetting(null, grant.payDeleteSetting, strictest) : strictest }),
  };
}

/** The actions of a call that ask the owner first, each once. */
export function askedFirst(judge: ActionJudge, slugs: readonly string[]): ActionVerdict[] {
  const seen = new Map<string, ActionVerdict>();
  for (const slug of slugs) {
    const verdict = judge.judge(slug);
    if (verdict.setting === 'asksFirst') seen.set(slug.trim().toUpperCase(), verdict);
  }
  return [...seen.values()];
}

/** The words a Brick reads when someone else's call holds an action that asks the owner first. */
export function askedFirstWords(asks: readonly ActionVerdict[], brick: string, app: string): string {
  const names = asks.map((verdict) => verdict.title);
  const listed = names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
  return `${listed} ${names.length === 1 ? 'asks' : 'ask'} the owner first for ${brick} in ${app}, and the owner has not said yes to this. Nothing in this request was done.`;
}
