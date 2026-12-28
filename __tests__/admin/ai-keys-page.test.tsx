/** @jest-environment jsdom */

import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { KeyModels } from '@/app/admin/you/ai-keys/key-models';
import type { AiKeySummary } from '@/lib/ai-keys';

/** The AI keys page (#374): your keys, what each spent this month, and Revoke with its confirm. */

const fetchMock = jest.fn();
jest.mock('@/lib/client-auth', () => ({ authenticatedFetch: (...args: unknown[]) => fetchMock(...args) }));
const mockAddToast = jest.fn();
jest.mock('@/components/ui/toast', () => ({ useToast: () => ({ addToast: mockAddToast }) }));

import AiKeysPage from '@/app/admin/you/ai-keys/page';
import { modelCapOf } from '@/app/admin/components/limits';

const lmStudio = {
  id: 'key-1',
  name: 'My LM Studio',
  kind: 'lmstudio',
  kindLabel: 'LM Studio',
  model: 'qwen3-8b',
  // Saved before #575 counted a key's models: its check model is shown instead
  modelCount: null,
  address: 'lm.example.com',
  last4: null,
  month: { replies: 2310, tokens: 880_000 },
  lentTo: [] as unknown[],
  status: 'working',
  downSince: null,
  downReason: null,
  ifDown: 'universe-ai',
  limits: { reply: 32000, steps: 30, continue: 2, memory: 20, read: 50000, wait: 60, recentFiles: 5, results: 10, part: 8000, room: 80000 },
  createdAt: '2026-10-19T00:00:00.000Z',
};
const deepseek = {
  id: 'key-2',
  name: 'My DeepSeek',
  kind: 'deepseek',
  kindLabel: 'DeepSeek',
  model: 'deepseek-v4-flash',
  modelCount: 2,
  address: null,
  last4: '4f2a',
  month: { replies: 1, tokens: 1_240_000 },
  lentTo: [] as unknown[],
  status: 'working',
  downSince: null,
  downReason: null,
  ifDown: 'universe-ai',
  limits: { reply: 32000, steps: 30, continue: 2, memory: 20, read: 50000, wait: 60, recentFiles: 5, results: 10, part: 8000, room: 80000 },
  createdAt: '2026-10-19T00:00:00.000Z',
};

function answer(keys: unknown[]) {
  fetchMock.mockImplementation((_url: string, init?: RequestInit) =>
    Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(init?.method === 'DELETE' ? { status: 'revoked' } : { keys }) }),
  );
}

beforeEach(() => fetchMock.mockReset());

describe('AI keys page', () => {
  it('says what each key is and what it spent this month, never the key', async () => {
    answer([lmStudio, deepseek]);
    render(<AiKeysPage />);
    expect(await screen.findByText('LM Studio · qwen3-8b · lm.example.com')).toBeTruthy();
    expect(screen.getByText('DeepSeek · 2 models · ends in 4f2a')).toBeTruthy();
    expect(screen.getByText('2,310 replies · 880k tokens')).toBeTruthy();
    expect(screen.getByText('1 reply · 1.2M tokens')).toBeTruthy();
  });

  it('draws a logo slot before each key name', async () => {
    answer([lmStudio, deepseek]);
    render(<AiKeysPage />);
    await screen.findByText('LM Studio · qwen3-8b · lm.example.com');
    expect(screen.getAllByTestId('provider-logo')).toHaveLength(2);
  });

  it('has an Add a key button that opens the form', async () => {
    answer([]);
    render(<AiKeysPage />);
    expect((await screen.findByRole('link', { name: /Add a key/ })).getAttribute('href')).toBe('/admin/you/ai-keys/new');
  });

  it('says so, plainly, when there are no keys', async () => {
    answer([]);
    render(<AiKeysPage />);
    expect(await screen.findByTestId('ai-keys-empty')).toBeTruthy();
    expect(screen.queryByText('Danger zone')).toBeNull();
  });

  it('says it could not load, with a way to try again, instead of showing an empty list', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 500, json: () => Promise.resolve({}) });
    render(<AiKeysPage />);
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.queryByTestId('ai-keys-empty')).toBeNull();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
  });

  it('revokes only after the confirm, then the key is gone from the list', async () => {
    answer([lmStudio, deepseek]);
    render(<AiKeysPage />);
    await screen.findByText('My DeepSeek', { selector: 'h2' });
    fireEvent.click(screen.getAllByRole('button', { name: 'Revoke' })[1]);
    expect(fetchMock).not.toHaveBeenCalledWith(expect.stringContaining('key-2'), expect.anything());
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Revoke' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/me/ai-keys/key-2', { method: 'DELETE' }));
    await waitFor(() => expect(screen.queryByText('My DeepSeek', { selector: 'h2' })).toBeNull());
    expect(screen.getByText('My LM Studio', { selector: 'h2' })).toBeTruthy();
  });

  it('keeps the key and says so when revoking fails', async () => {
    fetchMock.mockImplementation((_url: string, init?: RequestInit) =>
      init?.method === 'DELETE'
        ? Promise.resolve({ ok: false, status: 500, json: () => Promise.resolve({}) })
        : Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ keys: [lmStudio] }) }),
    );
    render(<AiKeysPage />);
    await screen.findByText('My LM Studio', { selector: 'h2' });
    fireEvent.click(screen.getAllByRole('button', { name: 'Revoke' })[0]);
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Revoke' }));
    expect(await screen.findByText('That didn’t work. Try again.')).toBeTruthy();
    expect(screen.getByText('My LM Studio', { selector: 'h2' })).toBeTruthy();
  });
});

const sam = { id: 'b1', name: 'Sam', replies: 1240 };
const lentKey = {
  ...deepseek,
  lentTo: [
    { universeId: 'bawes', universeName: 'BAWES Universe', ownedByYou: false, bots: [sam] },
    { universeId: 'sandbox', universeName: 'Sandbox Universe', ownedByYou: true, bots: [] },
  ],
};

/** The server's side of the sheets: the universes to lend to, and lend / pull / revoke answers. */
function serve(keys: unknown[], universes: unknown[] = [], models: unknown = { ok: true, models: ['deepseek-v4-flash', 'deepseek-v4-pro'], facts: {} }) {
  fetchMock.mockImplementation((url: string, init?: RequestInit) => {
    if (url === '/api/me/ai-keys/universes') return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ universes }) });
    if (url.endsWith('/models')) return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(models) });
    if (init?.method) return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ status: 'ok' }) });
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ keys }) });
  });
}
const calls = (method: string) => fetchMock.mock.calls.filter(([, init]) => init?.method === method);

describe('A model that is not working', () => {
  const key = { ...deepseek, notWorking: ['deepseek-v4-pro'] };

  it('is counted on the badge, and the card names the model its Bricks reply with meanwhile', async () => {
    answer([{ ...key, repliesWith: 'deepseek-v4-flash' }]);
    render(<AiKeysPage />);
    expect((await screen.findByTestId('ai-key-not-working')).textContent).toBe('Not working: deepseek-v4-pro. DeepSeek doesn’t answer with it on this key. Bricks that use it reply with deepseek-v4-flash until it answers.');
    expect(screen.getByTestId('ai-key-status').textContent).toBe('1 model not working');
  });

  it('says it in general words when there is no one model to name', async () => {
    answer([{ ...key, repliesWith: null, notWorking: ['a', 'b'] }]);
    render(<AiKeysPage />);
    expect((await screen.findByTestId('ai-key-not-working')).textContent).toContain('Until they answer, Bricks that use them reply with another model on this key, or with Universe AI if none can.');
    expect(screen.getByTestId('ai-key-status').textContent).toBe('2 models not working');
  });
});

describe('Every model on a key, by name', () => {
  const key = { ...deepseek, modelCount: 9, notWorking: ['deepseek-v4-pro'], repliesWith: 'deepseek-v4-flash' };
  const model = (id: string, extra: Record<string, unknown> = {}) => ({ id, notWorking: false, answeredAt: null, pictures: false, ...extra });
  const ago = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
  const models = [
    model('a-idle'),
    model('b-pictures', { pictures: true }),
    model('c-old', { answeredAt: ago(8) }),
    model('d-idle'),
    model('deepseek-v4-flash', { answeredAt: ago(0) }),
    model('deepseek-v4-pro', { notWorking: true }),
    model('e-idle'),
    model('f-idle'),
    model('g-earlier', { answeredAt: ago(3) }),
  ];
  const texts = () => screen.getAllByTestId('ai-key-model').map((row) => row.textContent);

  it('lists what isn’t working first, then what replied lately, then the rest, the long tail on request', async () => {
    fetchMock.mockImplementation((url: string) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(url.endsWith('/models') ? { models } : { keys: [key] }) }));
    render(<AiKeysPage />);
    await screen.findByTestId('ai-key-models');
    expect(screen.queryByTestId('ai-key-not-working')).toBeNull();
    expect(texts()).toEqual([
      'deepseek-v4-pro isn’t workingDeepSeek doesn’t answer with it. Its Bricks reply with deepseek-v4-flash until it does.',
      'deepseek-v4-flashReplied today',
      'g-earlierReplied 3 days ago',
      'a-idleNot used lately',
      'b-picturesLooks at pictures',
      'c-oldNot used lately',
    ]);
    fireEvent.click(screen.getByRole('button', { name: 'Show all 9 models' }));
    expect(texts()).toHaveLength(9);
  });

  it('drops the rows read before once a model is newly refused and they can’t be read again', async () => {
    let listed: unknown = { models: [model('deepseek-v4-flash'), model('deepseek-v4-pro')] };
    fetchMock.mockImplementation(() => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(listed) }));
    const at = (extra: Record<string, unknown>) => <KeyModels keyItem={{ ...key, ...extra } as unknown as AiKeySummary} fallback={<p data-testid="fallback">fallback</p>} />;
    const { rerender } = render(at({ notWorking: [] }));
    await screen.findByTestId('ai-key-models');
    listed = {};
    await act(async () => rerender(at({})));
    expect(screen.getByTestId('fallback')).toBeTruthy();
    expect(screen.queryByTestId('ai-key-models')).toBeNull();
  });

  it('keeps saying what isn’t working when the names can’t be read', async () => {
    answer([key]);
    render(<AiKeysPage />);
    expect(await screen.findByTestId('ai-key-not-working')).toBeTruthy();
    expect(screen.queryByTestId('ai-key-models')).toBeNull();
  });
});

describe('Opened from a notice about one key', () => {
  afterEach(() => {
    window.location.hash = '';
  });

  it('brings that key into view once the cards are there', async () => {
    const shown: string[] = [];
    Element.prototype.scrollIntoView = function scrollIntoView(this: Element) {
      shown.push(this.id);
    };
    window.location.hash = `#key-${deepseek.id}`;
    answer([lmStudio, deepseek]);
    render(<AiKeysPage />);
    await screen.findAllByTestId('ai-key');
    await waitFor(() => expect(shown).toEqual([`key-${deepseek.id}`]));
  });
});

describe('Limits (#666)', () => {
  it('says the key’s longest reply and steps on its card, recommended until changed', async () => {
    answer([lmStudio, { ...deepseek, limits: { ...deepseek.limits, reply: 64000 } }]);
    render(<AiKeysPage />);
    expect(await screen.findByText('Recommended: replies up to 32,000 tokens, 30 steps')).toBeTruthy();
    expect(screen.getByText('Yours: replies up to 64,000 tokens, 30 steps')).toBeTruthy();
  });

  it('saves a picked limit on the key and shows it at once', async () => {
    answer([lmStudio]);
    render(<AiKeysPage />);
    fireEvent.click(await screen.findByTestId('ai-key-limits-change'));
    expect(await screen.findByText('Limits for My LM Studio')).toBeTruthy();
    fireEvent.click(screen.getByTestId('limit-reply'));
    fireEvent.click(await screen.findByRole('radio', { name: /16,000 tokens/ }));
    fetchMock.mockImplementation((url: string, init?: RequestInit) =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve(init?.method === 'PATCH' ? { status: 'saved', limits: { ...lmStudio.limits, reply: 16000 } } : { keys: [lmStudio] }),
      }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.getByText('Yours: replies up to 16,000 tokens, 30 steps')).toBeTruthy());
    const patch = fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH');
    expect(patch?.[0]).toBe('/api/me/ai-keys/key-1');
    expect(JSON.parse(patch?.[1].body)).toEqual({ limits: { reply: 16000 } });
  });

  it('keeps the choices open and says why when a value is turned down', async () => {
    answer([lmStudio]);
    render(<AiKeysPage />);
    fireEvent.click(await screen.findByTestId('ai-key-limits-change'));
    fireEvent.click(await screen.findByTestId('limit-steps'));
    fireEvent.click(await screen.findByRole('radio', { name: /Other/ }));
    // Outside what can be saved, the sheet says so and nothing is sent
    fireEvent.change(screen.getByLabelText('Steps in one reply, in steps'), { target: { value: '9999' } });
    expect(screen.getByRole('alert').textContent).toBe('Between 1 and 500 steps.');
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Steps in one reply, in steps'), { target: { value: '400' } });
    fetchMock.mockImplementation(() => Promise.resolve({ ok: false, status: 400, json: () => Promise.resolve({ error: 'limits.steps must be a whole number from 1 to 500' }) }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(mockAddToast).toHaveBeenCalledWith(expect.objectContaining({ description: 'limits.steps must be a whole number from 1 to 500', variant: 'error' })));
    expect(screen.getByRole('button', { name: 'Save' })).toBeTruthy();
  });
});

describe('A model that stops sooner (#673)', () => {
  const capped = (bots: unknown[]) => ({ ...deepseek, lentTo: [{ universeId: 'bawes', universeName: 'BAWES Universe', ownedByYou: false, models: null, bots }] });

  it('names the bot and where its model stops, on the row and in its choices', async () => {
    answer([
      capped([
        { ...sam, model: 'openai/gpt-4o-mini', output: 16384 },
        { id: 'b2', name: 'Tinyfish', replies: 3, model: 'deepseek/deepseek-v4-flash', output: null },
        { id: 'b3', name: 'Big', replies: 0, model: 'x/big', output: 64000 },
      ]),
    ]);
    render(<AiKeysPage />);
    fireEvent.click(await screen.findByTestId('ai-key-limits-change'));
    const line = 'Sam runs on gpt-4o-mini, which stops at 16,384 tokens. Sam gets 16,384; your other Bricks get the full limit.';
    expect((await screen.findByTestId('limit-reply-cap')).textContent).toBe(line);
    expect(screen.queryByTestId('limit-steps-cap')).toBeNull();
    fireEvent.click(screen.getByTestId('limit-reply'));
    expect(await screen.findByRole('radio', { name: /32,000 tokens.*gpt-4o-mini stops at 16,384 \(Sam\)\./ })).toBeTruthy();
    expect(screen.getByRole('radio', { name: /^16,000 tokens/ }).textContent).not.toContain('stops at');
  });

  it('still marks the choices above where a model stops when the longest reply set now is under it', async () => {
    answer([{ ...capped([{ ...sam, model: 'openai/gpt-4o-mini', output: 16384 }]), limits: { ...deepseek.limits, reply: 8000 } }]);
    render(<AiKeysPage />);
    fireEvent.click(await screen.findByTestId('ai-key-limits-change'));
    fireEvent.click(await screen.findByTestId('limit-reply'));
    expect(screen.queryByTestId('limit-reply-cap')).toBeNull();
    expect(await screen.findByRole('radio', { name: /32,000 tokens.*gpt-4o-mini stops at 16,384 \(Sam\)\./ })).toBeTruthy();
    expect(screen.getByRole('radio', { name: /64,000 tokens.*gpt-4o-mini stops at 16,384 \(Sam\)\./ })).toBeTruthy();
    expect(screen.getByRole('radio', { name: /^16,000 tokens/ }).textContent).not.toContain('stops at');
  });

  it('says nothing when no model is known to stop sooner', async () => {
    answer([capped([{ ...sam, model: 'deepseek-v4-flash', output: null }, { id: 'b2', name: 'Big', replies: 0, model: 'x/big', output: 64000 }])]);
    render(<AiKeysPage />);
    fireEvent.click(await screen.findByTestId('ai-key-limits-change'));
    await screen.findByTestId('limit-reply');
    expect(screen.queryByTestId('limit-reply-cap')).toBeNull();
  });
});

describe('modelCapOf', () => {
  it('groups bots by model, lowest first, and says when every bot is held back', () => {
    const bots = [
      { id: 'a', name: 'Ann', model: 'openai/gpt-4o-mini', output: 16384 },
      { id: 'b', name: 'Bo', model: 'openai/gpt-4o-mini', output: 16384 },
      { id: 'c', name: 'Cy', model: 'groq/llama', output: 8192 },
    ];
    expect(modelCapOf(bots, 32000)).toEqual({
      at: 8192,
      line: 'Cy runs on llama, which stops at 8,192 tokens. Ann and Bo run on gpt-4o-mini, which stops at 16,384 tokens. Each gets what its model allows.',
      short: 'llama stops at 8,192 (Cy).',
    });
    // Under every model's limit: no line, but the choices above 8,192 still say where it stops
    expect(modelCapOf(bots, 8000)).toEqual({ at: 8192, line: null, short: 'llama stops at 8,192 (Cy).' });
    expect(modelCapOf([{ id: 'd', name: 'Dee', model: 'x/unlisted', output: null }], 32000)).toBeNull();
  });

  it('never promises the full limit to a bot whose model’s limit isn’t known', () => {
    const bots = [
      { id: 'a', name: 'Ann', model: 'openai/gpt-4o-mini', output: 16384 },
      { id: 'b', name: 'Bo', model: 'x/unlisted', output: null },
      { id: 'c', name: 'Cy', model: null, output: null },
    ];
    expect(modelCapOf(bots, 32000)?.line).toBe('Ann runs on gpt-4o-mini, which stops at 16,384 tokens. Ann gets 16,384.');
    expect(modelCapOf([...bots, { id: 'd', name: 'Dee', model: 'x/big', output: 64000 }], 32000)?.line).toBe(
      'Ann runs on gpt-4o-mini, which stops at 16,384 tokens. Ann gets 16,384; your other Bricks get the full limit.',
    );
  });
});

describe('Lent to', () => {
  it('names each universe a key is lent to, the bots on it there and their replies', async () => {
    serve([lentKey]);
    render(<AiKeysPage />);
    expect(await screen.findByText('BAWES Universe')).toBeTruthy();
    expect(screen.getByText('Sam · 1,240 replies')).toBeTruthy();
    expect(screen.getByText('Sandbox Universe')).toBeTruthy();
    expect(screen.queryByText('No universe yet. Only you can see this key.')).toBeNull();
  });

  it('says which models bots in each universe may use, and the model each bot replies with (#575)', async () => {
    serve([
      {
        ...deepseek,
        lentTo: [
          { universeId: 'bawes', universeName: 'BAWES Universe', ownedByYou: false, models: ['deepseek-v4-flash'], bots: [{ ...sam, model: 'deepseek-v4-flash' }] },
          { universeId: 'sandbox', universeName: 'Sandbox Universe', ownedByYou: true, models: null, bots: [] },
        ],
      },
    ]);
    render(<AiKeysPage />);
    const lines = (await screen.findAllByTestId('lent-models')).map((line) => line.textContent);
    expect(lines).toEqual(['ModelsOnly deepseek-v4-flash', 'ModelsAll models']);
    expect(screen.getByText('Sam · deepseek-v4-flash · 1,240 replies')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Change the models Bricks in BAWES Universe may use' })).toBeTruthy();
  });

  it('says plainly when a key is lent nowhere, and offers Lend to a universe', async () => {
    serve([deepseek]);
    render(<AiKeysPage />);
    expect(await screen.findByText('No universe yet. Only you can see this key.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Lend to a universe' })).toBeTruthy();
  });

  it('describes in the Danger zone what revoking does: bots move and owners are told, or no bot runs on it', async () => {
    serve([lentKey, lmStudio]);
    render(<AiKeysPage />);
    await screen.findByText('Revoke My DeepSeek');
    expect(screen.getByText('Deletes it everywhere. Its Brick moves to Universe AI and each universe owner is told.')).toBeTruthy();
    expect(screen.getByText('Deletes it everywhere. No Brick runs on it now.')).toBeTruthy();
  });

  it('does not say an owner is told when the bots are in the key owner’s own universe', async () => {
    serve([{ ...deepseek, lentTo: [{ universeId: 'sandbox', universeName: 'Sandbox Universe', ownedByYou: true, bots: [sam] }] }]);
    render(<AiKeysPage />);
    expect(await screen.findByText('Deletes it everywhere. Its Brick moves to Universe AI.')).toBeTruthy();
  });

  it('says in the revoke confirm who moves, who is told, and that adding it again won’t move them back', async () => {
    serve([lentKey]);
    render(<AiKeysPage />);
    await screen.findByText('Revoke My DeepSeek');
    fireEvent.click(screen.getByRole('button', { name: 'Revoke' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/Sam in BAWES Universe moves to Universe AI, and the owner of BAWES Universe is told\. Adding the key again later does not move Sam back\./)).toBeTruthy();
  });
});

describe('Lend sheet', () => {
  const universes = [
    { id: 'uniboz', name: 'uniboz', access: 'manage' },
    { id: 'bawes', name: 'BAWES Universe', access: 'manage' },
    { id: 'sandbox', name: 'Sandbox Universe', access: 'owner' },
  ];

  it('lists universes where you can manage bots, with why, and "Already lent" for the ones that are', async () => {
    serve([lentKey], universes);
    render(<AiKeysPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Lend to a universe' }));
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText('You have Manage Bricks here')).toBeTruthy();
    expect(within(dialog).getAllByText('Already lent')).toHaveLength(2);
    expect(within(dialog).getByText(/Lending moves no Brick/)).toBeTruthy();
    const radios = within(within(dialog).getByRole('radiogroup', { name: 'Universe' })).getAllByRole('radio');
    expect(radios.map((radio) => (radio as HTMLButtonElement).disabled)).toEqual([false, true, true]);
    // The first one still free is picked
    expect(radios[0].getAttribute('aria-checked')).toBe('true');
  });

  it('lends to the picked universe, then shows the list again', async () => {
    serve([deepseek], universes);
    render(<AiKeysPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Lend to a universe' }));
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByText('You own it');
    fireEvent.click(within(dialog).getByRole('radio', { name: /Sandbox Universe/ }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Lend' }));
    await waitFor(() => expect(calls('POST').filter(([url]) => String(url).endsWith('/lend'))).toHaveLength(1));
    const [url, init] = calls('POST').find(([url]) => String(url).endsWith('/lend'))!;
    expect(url).toBe('/api/me/ai-keys/key-2/lend');
    expect(JSON.parse(init.body)).toEqual({ universeId: 'sandbox' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('lends with only the models ticked, and Lend waits for at least one (#575)', async () => {
    serve([deepseek], universes);
    render(<AiKeysPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Lend to a universe' }));
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByText('You own it');
    expect(within(dialog).getByText(/Every model DeepSeek has, including new ones it adds later/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('radio', { name: 'Only these' }));
    const lend = within(dialog).getByRole('button', { name: 'Lend' }) as HTMLButtonElement;
    fireEvent.click(await within(dialog).findByRole('checkbox', { name: /deepseek-v4-pro/ }));
    expect(lend.disabled).toBe(false);
    fireEvent.click(lend);
    await waitFor(() => expect(calls('POST').filter(([url]) => String(url).endsWith('/lend'))).toHaveLength(1));
    const [, init] = calls('POST').find(([url]) => String(url).endsWith('/lend'))!;
    expect(JSON.parse(init.body)).toEqual({ universeId: 'uniboz', models: ['deepseek-v4-pro'] });
  });

  it('names the model bots really move to: never one the provider says calls no tools', async () => {
    const limited = {
      ...deepseek,
      lentTo: [{ universeId: 'bawes', universeName: 'BAWES Universe', ownedByYou: false, models: null, bots: [{ ...sam, model: 'deepseek-v4-flash' }] }],
    };
    serve([limited], universes, { ok: true, models: ['deepseek-v4-flash', 'deepseek-chat-lite', 'deepseek-v4-pro'], facts: { 'deepseek-chat-lite': { tools: false } } });
    render(<AiKeysPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Change the models Bricks in BAWES Universe may use' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('radio', { name: 'Only these' }));
    fireEvent.click(await within(dialog).findByRole('checkbox', { name: /deepseek-chat-lite/ }));
    fireEvent.click(within(dialog).getByRole('checkbox', { name: /deepseek-v4-pro/ }));
    expect(within(dialog).getByTestId('lend-moving').textContent).toBe('Sam uses deepseek-v4-flash. It moves to deepseek-v4-pro, and the owner of BAWES Universe is told.');
  });

  it('changes the models of a lend from its Change, says which bots move, and saves All models as null', async () => {
    const limited = {
      ...deepseek,
      lentTo: [{ universeId: 'bawes', universeName: 'BAWES Universe', ownedByYou: false, models: ['deepseek-v4-flash', 'deepseek-v4-pro'], bots: [{ ...sam, model: 'deepseek-v4-flash' }] }],
    };
    serve([limited], universes);
    render(<AiKeysPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Change the models Bricks in BAWES Universe may use' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Models for BAWES Universe')).toBeTruthy();
    // No universe list: the sheet is about this one
    expect(within(dialog).queryByRole('radiogroup', { name: 'Universe' })).toBeNull();
    expect(within(dialog).getByRole('radio', { name: 'Only these' }).getAttribute('aria-checked')).toBe('true');
    fireEvent.click(await within(dialog).findByRole('checkbox', { name: /deepseek-v4-flash/ }));
    expect(within(dialog).getByTestId('lend-moving').textContent).toBe('Sam uses deepseek-v4-flash. It moves to deepseek-v4-pro, and the owner of BAWES Universe is told.');
    fireEvent.click(within(dialog).getByRole('radio', { name: 'All models' }));
    expect(within(dialog).queryByTestId('lend-moving')).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls('POST').filter(([url]) => String(url).endsWith('/lend'))).toHaveLength(1));
    const [, init] = calls('POST').find(([url]) => String(url).endsWith('/lend'))!;
    expect(JSON.parse(init.body)).toEqual({ universeId: 'bawes', models: null, existing: true });
  });

  it('saves a lend’s models without the universe list, dropping a model the provider no longer has', async () => {
    const limited = {
      ...deepseek,
      lentTo: [{ universeId: 'bawes', universeName: 'BAWES Universe', ownedByYou: true, models: ['deepseek-v3-retired', 'deepseek-v4-pro'], bots: [] }],
    };
    serve([limited], universes);
    render(<AiKeysPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Change the models Bricks in BAWES Universe may use' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(await within(dialog).findByRole('checkbox', { name: /deepseek-v4-flash/ }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls('POST').filter(([url]) => String(url).endsWith('/lend'))).toHaveLength(1));
    const [, init] = calls('POST').find(([url]) => String(url).endsWith('/lend'))!;
    expect(JSON.parse(init.body)).toEqual({ universeId: 'bawes', models: ['deepseek-v4-pro', 'deepseek-v4-flash'], existing: true });
    expect(fetchMock.mock.calls.some(([url]) => url === '/api/me/ai-keys/universes')).toBe(false);
  });

  it('says there is nothing to limit on a key whose provider lists no models', async () => {
    serve([{ ...lmStudio, lentTo: [{ universeId: 'bawes', universeName: 'BAWES Universe', ownedByYou: true, models: null, bots: [] }] }], universes, { ok: false, noList: true, message: 'No list' });
    render(<AiKeysPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Change the models Bricks in BAWES Universe may use' }));
    const dialog = await screen.findByRole('dialog');
    expect((await within(dialog).findByTestId('lend-one-model')).textContent).toMatch(/bots there use qwen3-8b/);
    expect(within(dialog).queryByTestId('lend-models')).toBeNull();
  });

  it('saves All models when Only these was picked while the list was loading and the provider turns out to list none', async () => {
    let answerModels: (value: unknown) => void = () => undefined;
    const limited = { ...lmStudio, lentTo: [{ universeId: 'bawes', universeName: 'BAWES Universe', ownedByYou: true, models: null, bots: [] }] };
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url === '/api/me/ai-keys/universes') return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ universes }) });
      if (url.endsWith('/models')) return new Promise((resolve) => { answerModels = resolve; });
      if (init?.method) return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ status: 'ok' }) });
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ keys: [limited] }) });
    });
    render(<AiKeysPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Change the models Bricks in BAWES Universe may use' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('radio', { name: 'Only these' }));
    await act(async () => answerModels({ ok: true, status: 200, json: () => Promise.resolve({ ok: false, noList: true, message: 'No list' }) }));
    await within(dialog).findByTestId('lend-one-model');
    const save = within(dialog).getByRole('button', { name: 'Save' }) as HTMLButtonElement;
    expect(save.disabled).toBe(false);
    fireEvent.click(save);
    await waitFor(() => expect(calls('POST').filter(([url]) => String(url).endsWith('/lend'))).toHaveLength(1));
    const [, init] = calls('POST').find(([url]) => String(url).endsWith('/lend'))!;
    expect(JSON.parse(init.body)).toEqual({ universeId: 'bawes', models: null, existing: true });
  });

  it('says so, and offers nothing to lend to, when you can’t manage bots anywhere', async () => {
    serve([deepseek], []);
    render(<AiKeysPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Lend to a universe' }));
    expect(await screen.findByTestId('lend-none')).toBeTruthy();
    expect((within(await screen.findByRole('dialog')).getByRole('button', { name: 'Lend' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('shows the server’s reason when it refuses, and keeps the sheet open', async () => {
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url === '/api/me/ai-keys/universes') return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ universes }) });
      if (init?.method === 'POST') return Promise.resolve({ ok: false, status: 403, json: () => Promise.resolve({ error: 'You need Manage Bricks in that universe to lend a key to it.' }) });
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ keys: [deepseek] }) });
    });
    render(<AiKeysPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Lend to a universe' }));
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByText('You own it');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Lend' }));
    expect((await within(dialog).findByRole('alert')).textContent).toMatch(/Manage Bricks in that universe/);
  });
});

describe('Pulling a key from a universe', () => {
  it('asks first when bots would move, and says who moves and who is told', async () => {
    serve([lentKey]);
    render(<AiKeysPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Pull My DeepSeek from BAWES Universe' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/Sam moves to Universe AI, and the owner of BAWES Universe is told/)).toBeTruthy();
    expect(calls('DELETE')).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Pull' }));
    await waitFor(() => expect(calls('DELETE')).toHaveLength(1));
    expect(calls('DELETE')[0][0]).toBe('/api/me/ai-keys/key-2/lend/bawes');
  });

  it('pulls at once, with nothing to confirm, when no bot is on the key there', async () => {
    serve([lentKey]);
    render(<AiKeysPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Pull My DeepSeek from Sandbox Universe' }));
    await waitFor(() => expect(calls('DELETE')).toHaveLength(1));
    expect(calls('DELETE')[0][0]).toBe('/api/me/ai-keys/key-2/lend/sandbox');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('says so when a pull with nothing to confirm fails, instead of doing nothing', async () => {
    mockAddToast.mockClear();
    fetchMock.mockImplementation((url: string, init?: RequestInit) =>
      init?.method === 'DELETE'
        ? Promise.resolve({ ok: false, status: 500, json: () => Promise.resolve({ error: 'Internal server error' }) })
        : Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ keys: [lentKey] }) }),
    );
    render(<AiKeysPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Pull My DeepSeek from Sandbox Universe' }));
    await waitFor(() => expect(mockAddToast).toHaveBeenCalledWith(expect.objectContaining({ variant: 'error', description: 'That didn’t work. Try again.' })));
    expect(screen.getByText('Sandbox Universe')).toBeTruthy();
  });

  it('says the connection failed, not the browser’s words, when a pull never gets an answer', async () => {
    mockAddToast.mockClear();
    fetchMock.mockImplementation((url: string, init?: RequestInit) =>
      init?.method === 'DELETE'
        ? Promise.reject(new TypeError('Failed to fetch'))
        : Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ keys: [lentKey] }) }),
    );
    render(<AiKeysPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Pull My DeepSeek from Sandbox Universe' }));
    await waitFor(() =>
      expect(mockAddToast).toHaveBeenCalledWith(expect.objectContaining({ variant: 'error', description: 'We couldn’t reach Universe. Check your connection and try again.' })),
    );
  });
});

describe('Working, Down and "If this is down"', () => {
  const downLm = {
    ...lmStudio,
    status: 'down',
    downSince: new Date(Date.now() - 60_000).toISOString(),
    downReason: 'stopped',
    lentTo: [{ universeId: 'u1', universeName: 'Sandbox Universe', ownedByYou: true, bots: [{ id: 'b1', name: 'Guide', replies: 5 }, { id: 'b2', name: 'Nora', replies: 3 }] }],
  };

  it('shows Working on a healthy key and nothing about being down', async () => {
    answer([deepseek]);
    render(<AiKeysPage />);
    expect((await screen.findByTestId('ai-key-status')).textContent).toBe('Working');
    expect(screen.queryByTestId('ai-key-down-text')).toBeNull();
    expect(screen.queryByRole('button', { name: /Check now/ })).toBeNull();
    expect(screen.getByTestId('ai-key-if-down-help').textContent).toBe('Bricks keep replying on Universe AI until it’s back.');
  });

  it('says a key is down: why, what its bots do meanwhile (own-computer wording), and the 5-minute recheck', async () => {
    answer([downLm]);
    render(<AiKeysPage />);
    expect((await screen.findByTestId('ai-key-status')).textContent).toBe('Down');
    const text = screen.getByTestId('ai-key-down-text').textContent ?? '';
    expect(text).toMatch(/^Down since .+: lm\.example\.com stopped answering\./);
    expect(text).toContain('Guide and Nora reply on Universe AI until it’s back, so their conversations leave your computer meanwhile.');
    expect(text).toContain('Universe checks again, at most every 5 minutes, whenever a Brick needs it, and switches back as soon as the key answers.');
    expect(screen.getByRole('button', { name: /Check now/ })).toBeTruthy();
  });

  it('says the bots rest when the owner chose Stop replying', async () => {
    answer([{ ...downLm, ifDown: 'stop' }]);
    render(<AiKeysPage />);
    expect((await screen.findByTestId('ai-key-down-text')).textContent).toContain('Guide and Nora rest until it’s back.');
    expect(screen.getByRole('radio', { name: 'Stop replying' }).getAttribute('aria-checked')).toBe('true');
  });

  it('saves the other choice, and puts the old one back when saving fails', async () => {
    answer([deepseek]);
    render(<AiKeysPage />);
    const stop = await screen.findByRole('radio', { name: 'Stop replying' });
    expect(screen.getByRole('radio', { name: 'Use Universe AI' }).getAttribute('aria-checked')).toBe('true');
    fetchMock.mockImplementation(() => Promise.resolve({ ok: false, status: 500, json: () => Promise.resolve({}) }));
    fireEvent.click(stop);
    await waitFor(() => expect(fetchMock.mock.calls.some(([url, init]) => url === '/api/me/ai-keys/key-2' && init?.method === 'PATCH' && init.body === JSON.stringify({ ifDown: 'stop' }))).toBe(true));
    await waitFor(() => expect(screen.getByRole('radio', { name: 'Use Universe AI' }).getAttribute('aria-checked')).toBe('true'));
  });

  it('Check now asks the server and reloads the list', async () => {
    answer([downLm]);
    render(<AiKeysPage />);
    fireEvent.click(await screen.findByRole('button', { name: /Check now/ }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([url, init]) => url === '/api/me/ai-keys/key-1/check' && init?.method === 'POST')).toBe(true));
  });
});

describe('Change address', () => {
  function serveEdit(keys: unknown[], over: { models?: unknown; patch?: unknown; patchStatus?: number } = {}) {
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url.endsWith('/models')) return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(over.models ?? { ok: true, models: ['qwen3-8b', 'llama-3.1-8b'] }) });
      if (init?.method === 'PATCH') return Promise.resolve({ ok: (over.patchStatus ?? 200) < 400, status: over.patchStatus ?? 200, json: () => Promise.resolve(over.patch ?? { status: 'saved' }) });
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ keys }) });
    });
  }

  it('offers Change address only on a key with an address of its own, and no Change model: each bot picks its own (#575)', async () => {
    serveEdit([lmStudio, deepseek]);
    render(<AiKeysPage />);
    await screen.findByText('My DeepSeek', { selector: 'h2' });
    expect(screen.getAllByRole('button', { name: 'Change address' })).toHaveLength(1);
    expect(screen.queryByRole('button', { name: /Change model/ })).toBeNull();
  });

  it('saves a new address with a PATCH, shows the key’s current address, and closes', async () => {
    serveEdit([lmStudio]);
    render(<AiKeysPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Change address' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/Now: lm\.example\.com/)).toBeTruthy();
    expect((within(dialog).getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(within(dialog).getByLabelText('New address'), { target: { value: 'https://new.trycloudflare.com' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls('PATCH')).toHaveLength(1));
    const [url, init] = calls('PATCH')[0];
    expect(url).toBe('/api/me/ai-keys/key-1');
    expect(JSON.parse(init.body)).toEqual({ address: 'https://new.trycloudflare.com' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('offers the models the new address has when it does not have the saved one, and saves both together', async () => {
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url.endsWith('/models')) return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, models: ['mistral-7b', 'llama-3.1-8b'] }) });
      if (init?.method === 'PATCH') {
        const body = JSON.parse(String(init.body));
        return body.model
          ? Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ status: 'saved' }) })
          : Promise.resolve({ ok: false, status: 400, json: () => Promise.resolve({ error: 'That address doesn’t have qwen3-8b. Pick a model it has.', code: 'model-missing' }) });
      }
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ keys: [lmStudio] }) });
    });
    render(<AiKeysPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Change address' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('New address'), { target: { value: 'https://new.trycloudflare.com' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    expect((await within(dialog).findByRole('alert')).textContent).toMatch(/doesn’t have qwen3-8b/);
    fireEvent.click(await within(dialog).findByRole('radio', { name: 'mistral-7b' }));
    // The models were asked of the NEW address
    expect(fetchMock.mock.calls.some(([url, init]) => String(url).endsWith('/models') && init?.body === JSON.stringify({ address: 'https://new.trycloudflare.com' }))).toBe(true);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls('PATCH')).toHaveLength(2));
    expect(JSON.parse(calls('PATCH')[1][1].body)).toEqual({ address: 'https://new.trycloudflare.com', model: 'mistral-7b' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('drops a slow model list for a sheet that was closed, so it never lands in the next one', async () => {
    let releaseSlow: (value: unknown) => void = () => {};
    let modelCalls = 0;
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url.endsWith('/models')) {
        modelCalls += 1;
        if (modelCalls === 1) return new Promise((resolve) => (releaseSlow = resolve));
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, models: ['qwen3-8b', 'llama-3.1-8b'] }) });
      }
      if (init?.method === 'PATCH') {
        return Promise.resolve({ ok: false, status: 400, json: () => Promise.resolve({ error: 'That address doesn’t have qwen3-8b. Pick a model it has.', code: 'model-missing' }) });
      }
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ keys: [lmStudio] }) });
    });
    render(<AiKeysPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Change address' }));
    let dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('New address'), { target: { value: 'https://new.trycloudflare.com' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    await within(dialog).findByRole('alert');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    fireEvent.click(await screen.findByRole('button', { name: 'Change address' }));
    dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('New address'), { target: { value: 'https://new.trycloudflare.com' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    await within(dialog).findByRole('radio', { name: 'llama-3.1-8b' });
    // The first, slow answer now arrives
    await act(async () => {
      releaseSlow({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, models: ['stale-model'] }) });
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(within(dialog).queryByRole('radio', { name: 'stale-model' })).toBeNull();
    expect(within(dialog).getByRole('radio', { name: 'llama-3.1-8b' })).toBeTruthy();
  });

  it('says why when the new address’s models could not be loaded', async () => {
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url.endsWith('/models')) return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: false, message: 'It didn’t answer. Is the server running and the tunnel up?' }) });
      if (init?.method === 'PATCH') return Promise.resolve({ ok: false, status: 400, json: () => Promise.resolve({ error: 'That address doesn’t have qwen3-8b. Pick a model it has.', code: 'model-missing' }) });
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ keys: [lmStudio] }) });
    });
    render(<AiKeysPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Change address' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('New address'), { target: { value: 'https://new.trycloudflare.com' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(within(dialog).getAllByRole('alert').some((alert) => /tunnel up/.test(alert.textContent ?? ''))).toBe(true));
  });

  it('keeps the sheet open and shows the reason when the new address does not answer', async () => {
    serveEdit([lmStudio], { patchStatus: 400, patch: { error: 'It didn’t answer. Is the server running and the tunnel up?' } });
    render(<AiKeysPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Change address' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('New address'), { target: { value: 'https://dead.trycloudflare.com' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    expect((await within(dialog).findByRole('alert')).textContent).toMatch(/tunnel up/);
    expect(screen.getByRole('dialog')).toBeTruthy();
  });



});

describe('Models that cannot use bot tools', () => {
  it('says so on the key, only when the provider said so', async () => {
    answer([{ ...lmStudio, caps: { tools: false } }, { ...deepseek, caps: { tools: true, context: 64000 } }]);
    render(<AiKeysPage />);
    await screen.findByText('My DeepSeek', { selector: 'h2' });
    const warnings = screen.getAllByTestId('ai-key-no-tools');
    expect(warnings).toHaveLength(1);
    expect(warnings[0].textContent).toBe('This model can’t use tools, so Bricks on it don’t reply.');
  });

  it('says nothing about the check model on a key with a list of models: each bot has its own (#575)', async () => {
    answer([{ ...lmStudio, modelCount: 2, caps: { tools: false } }]);
    render(<AiKeysPage />);
    await screen.findByText('LM Studio · 2 models · lm.example.com');
    expect(screen.queryByTestId('ai-key-no-tools')).toBeNull();
  });

  it('still says so on a key whose list has only that one model', async () => {
    answer([{ ...lmStudio, modelCount: 1, caps: { tools: false } }]);
    render(<AiKeysPage />);
    await screen.findByText('My LM Studio', { selector: 'h2' });
    expect(screen.getAllByTestId('ai-key-no-tools')).toHaveLength(1);
  });

  it('says nothing for a key saved before this was known', async () => {
    answer([lmStudio]);
    render(<AiKeysPage />);
    await screen.findByText('My LM Studio', { selector: 'h2' });
    expect(screen.queryByTestId('ai-key-no-tools')).toBeNull();
  });
});

describe('A key whose model refuses requests (8 Dec)', () => {
  const refusing = { ...deepseek, refusedReplies: 3, bricks: [{ id: 'brick-1', name: 'Mishari’s Brick', model: 'gpt-6.2-sol' }] };

  /** Answers the list, the key's model list and the Brick change, and remembers what was sent to the Brick. */
  function answerWith(keys: unknown[]) {
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url.startsWith('/api/bricks/')) return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({}) });
      if (url.endsWith('/models')) return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, models: ['gpt-6.2-sol', 'gpt-5-mini', 'no-tools-one'], facts: { 'no-tools-one': { tools: false } } }) });
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ keys }) });
    });
  }
  const sent = () => fetchMock.mock.calls.filter(([url]) => String(url).startsWith('/api/bricks/'));

  it('shows "Refusing requests" in amber instead of Working, with the plain sentence and both buttons', async () => {
    answerWith([refusing]);
    render(<AiKeysPage />);
    expect((await screen.findByTestId('ai-key-status')).textContent).toBe('Refusing requests');
    expect(screen.getByTestId('ai-key').className).toContain('border-[rgb(245_196_81/0.55)]');
    expect(screen.getByTestId('ai-key-refusing-text').textContent).toBe('The model refused the last 3 replies. Pick another model, or let this Brick use Universe AI. Nothing moves unless you press.');
    expect(screen.getByText('Pick another model')).toBeTruthy();
    expect(screen.getByText('Use Universe AI for this Brick')).toBeTruthy();
  });

  it('is still Working with fewer than three refusals, and says nothing extra', async () => {
    answerWith([{ ...refusing, refusedReplies: 2 }]);
    render(<AiKeysPage />);
    expect((await screen.findByTestId('ai-key-status')).textContent).toBe('Working');
    expect(screen.queryByTestId('ai-key-refusing')).toBeNull();
  });

  it('a Down key says Down, never Refusing', async () => {
    answerWith([{ ...refusing, status: 'down', downSince: '2026-12-08T10:00:00.000Z', downReason: 'rejected', refusedReplies: 0 }]);
    render(<AiKeysPage />);
    expect((await screen.findByTestId('ai-key-status')).textContent).toBe('Down');
    expect(screen.queryByTestId('ai-key-refusing')).toBeNull();
  });

  it('moves the Brick to Universe AI only after the owner presses the button and confirms', async () => {
    answerWith([refusing]);
    render(<AiKeysPage />);
    fireEvent.click(await screen.findByTestId('ai-key-use-universe-ai'));
    // Pressing the first button changes nothing: the confirm says what moves and what it costs
    expect(sent()).toHaveLength(0);
    expect(await screen.findByText(/Universe AI’s limits and budget, not your key/)).toBeTruthy();
    // The move also clears the Brick's own model pick, and the sheet says so
    expect(await screen.findByText(/pick its model again there/)).toBeTruthy();
    fireEvent.click(screen.getByTestId('ai-key-use-universe-ai-confirm'));
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0][0]).toBe('/api/bricks/brick-1');
    expect(sent()[0][1]).toMatchObject({ method: 'PATCH', body: JSON.stringify({ aiProviderRef: 'universe-ai', aiModel: null }) });
    await waitFor(() => expect(mockAddToast).toHaveBeenCalledWith(expect.objectContaining({ description: 'Mishari’s Brick now replies on Universe AI' })));
  });

  it('picks another model from the key’s own list, without the refusing one or one that calls no tools', async () => {
    answerWith([refusing]);
    render(<AiKeysPage />);
    fireEvent.click(await screen.findByTestId('ai-key-pick-model'));
    expect(await screen.findByText('gpt-5-mini')).toBeTruthy();
    expect(screen.queryByText('gpt-6.2-sol')).toBeNull();
    expect(screen.queryByText('no-tools-one')).toBeNull();
    expect((screen.getByTestId('ai-key-pick-model-confirm') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByText('gpt-5-mini'));
    fireEvent.click(screen.getByTestId('ai-key-pick-model-confirm'));
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0][1]).toMatchObject({ method: 'PATCH', body: JSON.stringify({ aiModel: 'gpt-5-mini' }) });
  });

  it('says why when the Brick could not be moved, and keeps the sheet open', async () => {
    fetchMock.mockImplementation((url: string) => {
      if (url.startsWith('/api/bricks/')) return Promise.resolve({ ok: false, status: 400, json: () => Promise.resolve({ error: 'Universe AI has no enabled provider.' }) });
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ keys: [refusing] }) });
    });
    render(<AiKeysPage />);
    fireEvent.click(await screen.findByTestId('ai-key-use-universe-ai'));
    fireEvent.click(await screen.findByTestId('ai-key-use-universe-ai-confirm'));
    expect(await screen.findByText('Universe AI has no enabled provider.')).toBeTruthy();
  });

  it('names each Brick when several run on the key', async () => {
    answerWith([{ ...refusing, bricks: [...refusing.bricks, { id: 'brick-2', name: 'Second', model: null }] }]);
    render(<AiKeysPage />);
    expect((await screen.findByTestId('ai-key-refusing-text')).textContent).toBe('Replies for Mishari’s Brick and Second keep being refused. Pick another model for each, or let any of them use Universe AI. Nothing moves unless you press.');
    // Each Brick has its own run and may be on its own model: no one count is told for them
    expect(screen.getByTestId('ai-key-refusing-text').textContent).not.toMatch(/\d/);
    expect(screen.getByText('Use Universe AI for Mishari’s Brick')).toBeTruthy();
    expect(screen.getByText('Use Universe AI for Second')).toBeTruthy();
  });
});
