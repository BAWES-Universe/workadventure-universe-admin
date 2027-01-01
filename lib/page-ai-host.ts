/**
 * The bridge between a page with an AI job and Universe (item 45), for the public share link. The game's window speaks exactly the same.
 * The page runs in a locked frame and posts one kind of message:
 *
 *   page → host   { universe: "use-ai", request, session, inputs: { name: "Maya" } }   one use of the job its maker allowed
 *   page → host   { universe: "use-ai", request, session, check: true }               is it on, and is a use left? (asked on load)
 *   host → page   { universe: "ai-result", status, request, session, text? }
 *
 * `status`: ok (with `text`) · ready (answering a check) · used_up · off · failed · busy. `request` and `session` are plain ids the page makes;
 * a message without both is never answered. Only this page's own frame is listened to. The page sends values only: what is asked of the model,
 * which model and who pays are the maker's, and are decided on the server.
 */

const ID = /^[A-Za-z0-9_-]{1,64}$/;

export interface AiState {
  state: 'none' | 'waiting' | 'stopped' | 'on';
  usedUp: boolean;
  /** Used up because the maker's own usage is, which is not until tomorrow. */
  makerOut: boolean;
  makersServer: boolean;
}

export interface PageAiHostOptions {
  artifactId: string;
  frame: () => Window | null | undefined;
  onState: (state: AiState) => void;
  fetch?: typeof fetch;
}

export function createPageAiHost(options: PageAiHostOptions) {
  const call = options.fetch ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init));
  const address = `/api/page-ai/${encodeURIComponent(options.artifactId)}`;
  let state: AiState = { state: 'none', usedUp: false, makerOut: false, makersServer: false };
  let busy = false;
  let destroyed = false;

  const show = (next: AiState) => {
    state = next;
    if (!destroyed) options.onState(next);
  };
  const refresh = async (): Promise<AiState> => {
    try {
      const response = await call(address, { credentials: 'same-origin', cache: 'no-store' });
      if (response.ok) show((await response.json()) as AiState);
    } catch {
      // What was known stays
    }
    return state;
  };
  const loaded = refresh();

  const tell = (status: string, request: string, session: string, text?: string) => {
    if (!destroyed) options.frame()?.postMessage({ universe: 'ai-result', status, request, session, ...(text === undefined ? {} : { text }) }, '*');
  };
  const statusNow = (now: AiState) => (now.state !== 'on' ? 'off' : now.usedUp ? 'used_up' : 'ready');

  const onMessage = (event: MessageEvent) => {
    const data = event.data as { universe?: unknown; request?: unknown; session?: unknown; inputs?: unknown; check?: unknown } | null;
    const frame = options.frame();
    if (!frame || event.source !== frame || !data || data.universe !== 'use-ai') return;
    const { request, session } = data;
    if (typeof request !== 'string' || !ID.test(request) || typeof session !== 'string' || !ID.test(session)) return;
    if (data.check === true) {
      void loaded.then(() => tell(statusNow(state), request, session));
      return;
    }
    if (busy) return tell('busy', request, session);
    busy = true;
    void (async () => {
      try {
        // The line they were shown goes with what they typed
        await loaded;
        if (destroyed || options.frame() !== frame) return;
        const status = statusNow(state);
        if (status !== 'ready') return tell(status, request, session);
        const response = await call(address, {
          method: 'POST',
          credentials: 'same-origin',
          cache: 'no-store',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ inputs: data.inputs, toldMakersServer: state.makersServer }),
        });
        const answer = response.ok ? ((await response.json()) as { status?: string; text?: string }) : {};
        if (answer.status === 'ok' && typeof answer.text === 'string') tell('ok', request, session, answer.text);
        else tell(answer.status === 'used_up' || answer.status === 'off' ? answer.status : 'failed', request, session);
        // The line under the page says what holds now (no use left, stopped)
        await refresh();
      } catch {
        tell('failed', request, session);
      } finally {
        busy = false;
      }
    })();
  };

  return {
    onMessage,
    destroy: () => {
      destroyed = true;
    },
  };
}
