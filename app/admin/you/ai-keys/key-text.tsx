/** Words and small pieces the AI keys page shares between text keys and voice keys. */

/** The names of a few bots: "Sam", "Guide and Nora", "Guide, Nora and Sam". */
export function names(list: string[]): string {
  return list.length <= 1 ? (list[0] ?? '') : `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}`;
}

/** "1 model not working", for a key that is up while some of its models are not. */
export const modelsNotWorking = (count: number): string => `${count} ${count === 1 ? 'model' : 'models'} not working`;

/** Working, Down, Refusing requests or some models not working, as a small pill (green dot, or amber for the other three). */
export function StatusPill({ down, refusing = false, notWorking = 0 }: { down: boolean; refusing?: boolean; notWorking?: number }) {
  if (refusing && !down) {
    return (
      <span className="inline-flex h-[22px] items-center gap-1.5 whitespace-nowrap rounded-full border border-[rgb(245_196_81/0.55)] px-2.5 text-[11px] font-semibold text-[#F5C451]" data-testid="ai-key-status">
        <i aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-[#F5C451]" />
        Refusing requests
      </span>
    );
  }
  if (notWorking > 0 && !down) {
    return (
      <span className="inline-flex h-[22px] items-center gap-1.5 whitespace-nowrap rounded-full border border-[rgb(245_196_81/0.55)] px-2.5 text-[11px] font-semibold text-[#F5C451]" data-testid="ai-key-status">
        <i aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-[#F5C451]" />
        {modelsNotWorking(notWorking)}
      </span>
    );
  }
  return down ? (
    <span className="inline-flex h-[22px] items-center gap-1.5 whitespace-nowrap rounded-full border border-[rgb(245_196_81/0.55)] px-2.5 text-[11px] font-semibold text-[#F5C451]" data-testid="ai-key-status">
      <i aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-[#F5C451]" />
      Down
    </span>
  ) : (
    <span className="inline-flex h-[22px] items-center gap-1.5 whitespace-nowrap rounded-full border border-foreground/[.16] px-2.5 text-[11px] font-semibold" data-testid="ai-key-status">
      <i aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-[#4ade80]" />
      Working
    </span>
  );
}

/** The models of a list, saying which don't work: "a (not working), b". */
export const withNotWorking = (models: string[], notWorking: string[] = []): string => models.map((model) => (notWorking.includes(model) ? `${model} (not working)` : model)).join(', ');

export const DOWN_PHRASE = {
  stopped: 'stopped answering',
  rejected: 'didn’t accept the key',
  errors: 'kept failing',
  credit: 'is out of credit',
  model: 'no longer has the model',
} as const;

/** "2:14 PM", or "Oct 18, 2:14 PM" when it was not today. */
export function sinceText(iso: string, now = new Date()): string {
  const at = new Date(iso);
  const time = at.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return at.toDateString() === now.toDateString() ? time : `${at.toLocaleDateString([], { month: 'short', day: 'numeric' })}, ${time}`;
}

/** A key whose provider keeps turning replies down (3 or more in a row) but is not Down: it shows "Refusing requests" and offers two ways out. */
export const isRefusing = (key: { status: string; refusedReplies?: number }): boolean => key.status !== 'down' && (key.refusedReplies ?? 0) >= 3;
