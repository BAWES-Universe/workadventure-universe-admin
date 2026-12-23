// What an own speech server is called, safe for the browser: no network code is imported here (lib/voice-own-server.ts reaches the
// network and must stay on the server).
/** The adapter the game's worker runs this with. */
export const OWN_SPEECH_ADAPTER = 'openai-compatible';
export const OWN_SPEECH_LABEL = 'Any OpenAI-compatible speech server';
export const OWN_SPEECH_NAME = 'My speech server';

/** What step 2 of Add a key and of New voice provider show for it, as the chat servers' steps do. */
export const OWN_SPEECH_STEPS: readonly { text: string; code?: string }[] = [
  {
    text: 'Start the server. Speaches listens and speaks (port 8000); Kokoro-FastAPI speaks (port 8880). For Speaches:',
    code: 'docker run -p 8000:8000 ghcr.io/speaches-ai/speaches:latest-cpu',
  },
  { text: 'Make it reachable from the web. Run (use 8880 for Kokoro-FastAPI):', code: 'cloudflared tunnel --url http://localhost:8000' },
  { text: 'Paste the https address it prints below, and a key if the server asks for one.' },
];

/** What the server-wide setup calls it (New voice provider): the card people pick, and what the Voice pages call its company. */
export const OWN_SERVER_CARD = 'Your own speech server';
