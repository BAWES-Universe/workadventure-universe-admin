/**
 * The chat side of deleting an account (Orbit #509). The chat server's admin sign-in lives in the game server, so Orbit asks
 * it: lock the chat account while the person can still change their mind, unlock it when they keep their account, and at
 * the end close it, erasing or keeping what they sent. Asking again is always safe.
 */

export interface ChatTask {
  action: 'lock' | 'unlock' | 'keep' | 'erase';
  /** The sign-in subject: what the chat server knows them by. */
  subject: string;
  email: string | null;
  /** The chat address the game last checked for them. */
  chatId: string | null;
  /** A chat account made after this moment (ms) is somebody starting again. */
  createdBefore?: number;
}

/** `working`: closing takes a while; ask again. Throws when it has to be tried again. */
export async function askChat(task: ChatTask): Promise<'done' | 'working'> {
  // Never had one that anyone could find
  if (!task.chatId && !task.email) return 'done';
  const playUrl = process.env.PLAY_URL;
  const token = process.env.ADMIN_API_TOKEN;
  if (!playUrl || !token) throw new Error('chat_not_set_up: PLAY_URL and ADMIN_API_TOKEN are needed to reach the chat account');
  const response = await fetch(new URL('/chat-account', playUrl), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: token },
    body: JSON.stringify(task),
    signal: AbortSignal.timeout(30_000),
    redirect: 'error',
  });
  if (response.status === 409) throw new Error('The chat account recorded for them could not be checked as theirs, so nothing of it was touched');
  if (!response.ok) throw new Error(`The game answered ${response.status}`);
  const state = ((await response.json().catch(() => null)) as { state?: unknown } | null)?.state;
  if (state !== 'done' && state !== 'working') throw new Error('The game did not say what became of the chat account');
  return state;
}
