/**
 * The chat side of deleting an account and of "Download my data" (Orbit #508, #509). The chat server's admin sign-in lives in
 * the game server, so Orbit asks it: lock the chat account while the person can still change their mind, unlock it when they
 * keep their account, at the end close it, erasing or keeping what they sent, and hand over what they sent for their data
 * file. Asking again is always safe.
 */

export interface ChatPerson {
  /** The sign-in subject: what the chat server knows them by. */
  subject: string;
  email: string | null;
  /** The chat address the game last checked for them. */
  chatId: string | null;
}

export interface ChatTask extends ChatPerson {
  action: 'lock' | 'unlock' | 'keep' | 'erase';
  /** A chat account made after this moment (ms) is somebody starting again. */
  createdBefore?: number;
}

export const NOT_THEIRS = 'A chat account could not be checked as theirs, so it was not read or changed';

/** A chat account that may be theirs is not one the chat server ties to their sign-in: asking again cannot change that. */
export class ChatNotTheirs extends Error {
  constructor() {
    super(NOT_THEIRS);
  }
}

async function game(path: '/chat-account' | '/chat-account/file', body: object): Promise<Response> {
  const playUrl = process.env.PLAY_URL;
  const token = process.env.ADMIN_API_TOKEN;
  if (!playUrl || !token) throw new Error('chat_not_set_up: PLAY_URL and ADMIN_API_TOKEN are needed to reach the chat account');
  const response = await fetch(new URL(path, playUrl), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: token },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(path === '/chat-account' ? 60_000 : 150_000),
    redirect: 'error',
  });
  if (response.status === 409) throw new ChatNotTheirs();
  if (!response.ok) throw new Error(`The game answered ${response.status}`);
  return response;
}

async function answer(body: object): Promise<Record<string, unknown>> {
  const data = (await (await game('/chat-account', body)).json().catch(() => null)) as Record<string, unknown> | null;
  if (data?.state !== 'done' && data?.state !== 'working') throw new Error('The game did not say what became of the chat account');
  return data;
}

/**
 * `working`: closing takes a while; ask again. Throws when it has to be tried again. `roomsLeft`: said with `done`, rooms
 * that still show their name or picture because nobody there could take the lines back.
 */
export async function askChat(task: ChatTask): Promise<{ state: 'done' | 'working'; roomsLeft: number }> {
  const data = await answer(task);
  return { state: data.state as 'done' | 'working', roomsLeft: typeof data.roomsLeft === 'number' ? data.roomsLeft : 0 };
}

export interface SentChat {
  id: string;
  name: string;
  messages: { at: string; kind: string; text?: string; link?: string }[];
}

export interface SentFile {
  id: string;
  name: string;
  size: number;
}

/**
 * What they sent in chats, a page at a time, joined back into one list of chats. `partial`: the game left out an account that
 * may be theirs.
 */
export async function chatMessages(person: ChatPerson): Promise<{ chats: SentChat[]; partial: boolean }> {
  const chats = new Map<string, SentChat>();
  let partial = false;
  let cursor: unknown;
  do {
    const page = await answer({ ...person, action: 'messages', ...(cursor ? { cursor } : {}) });
    for (const chat of page.chats as SentChat[]) {
      const found = chats.get(chat.id);
      if (found) found.messages.push(...chat.messages);
      else chats.set(chat.id, chat);
    }
    partial ||= page.partial === true;
    cursor = page.next;
  } while (cursor);
  return { chats: [...chats.values()], partial };
}

export async function chatFiles(person: ChatPerson): Promise<{ files: SentFile[]; partial: boolean }> {
  const data = await answer({ ...person, action: 'files' });
  return { files: data.files as SentFile[], partial: data.partial === true };
}

export async function chatFile(person: ChatPerson, id: string): Promise<Uint8Array> {
  return new Uint8Array(await (await game('/chat-account/file', { ...person, id })).arrayBuffer());
}

/** A file a Brick keeps under the uploader's bucket and id: only the game knows where the uploader is. */
export async function uploaderFile(person: ChatPerson, stored: { bucket: string; fileId: string }): Promise<Uint8Array> {
  return new Uint8Array(await (await game('/chat-account/file', { ...person, stored })).arrayBuffer());
}
