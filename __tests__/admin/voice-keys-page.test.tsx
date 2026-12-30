/** @jest-environment jsdom */

import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

/** Voice keys on the AI keys page and the You card (#749): the same card as a text key, for what a speech company's key is. */

const fetchMock = jest.fn();
jest.mock('@/lib/client-auth', () => ({ authenticatedFetch: (...args: unknown[]) => fetchMock(...args) }));
const mockAddToast = jest.fn();
jest.mock('@/components/ui/toast', () => ({ useToast: () => ({ addToast: mockAddToast }) }));

import AiKeysPage from '@/app/admin/you/ai-keys/page';
import { AiKeysCard } from '@/app/admin/components/ai-keys-card';
import { RECHECK_MINUTES } from '@/lib/key-recheck';

const models = [
  { id: 'scribe_v1', label: 'Scribe v1', kind: 'recognition' },
  { id: 'eleven_flash_v2_5', label: 'Eleven Flash v2.5', kind: 'speech' },
  { id: 'eleven_v3', label: 'Eleven v3', kind: 'speech' },
];
const limits = {
  turnSeconds: { value: 180, recommended: 180, changed: false },
  replyCharacters: { value: 600, recommended: 600, changed: false },
  replySeconds: { value: 60, recommended: 60, changed: false },
  listenMinutesPerDay: { value: 60, recommended: 60, changed: false },
};
const working = { status: 'working', downSince: null, downReason: null };
const voiceKey = {
  id: 'vk-1',
  adapter: 'elevenlabs',
  company: 'ElevenLabs',
  name: 'My ElevenLabs',
  recognition: true,
  speech: true,
  last4: '7c1d',
  models,
  lentTo: [
    {
      universeId: 'u-1',
      universeName: 'Sandbox Universe',
      ownedByYou: true,
      models: null,
      bots: [{ id: 'b1', name: 'Sales Researcher', model: 'Eleven Flash v2.5', voiceReplies: 186 }],
    },
  ],
  month: { voiceReplies: 186 },
  limits,
  createdAt: '2026-10-30T10:00:00.000Z',
  health: working,
};
const down = { ...voiceKey, health: { status: 'down', downSince: '2026-10-30T11:14:00.000Z', downReason: 'credit' } };
const claude = {
  id: 'key-1',
  name: 'My Claude',
  kind: 'claude',
  kindLabel: 'Claude',
  model: null,
  modelCount: 10,
  modelsFine: 10,
  address: null,
  last4: '4f2a',
  month: { replies: 412, tokens: 900_000 },
  lentTo: [],
  status: 'working',
  downSince: null,
  downReason: null,
  ifDown: 'universe-ai',
  limits: { reply: 32000, steps: 30, continue: 2, memory: 20, read: 50000, wait: 60, recentFiles: 5, results: 10, part: 8000, room: 80000 },
  createdAt: '2026-10-19T00:00:00.000Z',
};

type Answers = { text?: unknown[]; voice?: unknown[]; universes?: unknown[] };
function answer({ text = [], voice = [], universes = [] }: Answers) {
  fetchMock.mockImplementation((url: string, init?: RequestInit) => {
    const reply = (body: unknown, ok = true) => Promise.resolve({ ok, status: ok ? 200 : 500, json: () => Promise.resolve(body) });
    if (init?.method && init.method !== 'GET') return reply({ key: voiceKey, status: 'revoked' });
    if (url === '/api/me/voice-keys') return reply({ keys: voice, companies: [] });
    if (url === '/api/me/ai-keys') return reply({ keys: text });
    if (url === '/api/me/ai-keys/universes') return reply({ universes });
    return reply({});
  });
}

beforeEach(() => {
  fetchMock.mockReset();
  mockAddToast.mockReset();
});

describe('a voice key on the AI keys page', () => {
  it('is the same card: what it does, its models and end, this month in voice replies, and the bots on it', async () => {
    answer({ voice: [voiceKey] });
    render(<AiKeysPage />);
    expect(await screen.findByText('ElevenLabs · Listens and speaks · 3 models · ends in 7c1d')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'My ElevenLabs' })).toBeTruthy();
    expect(screen.getAllByText('186 voice replies').length).toBe(1);
    expect(screen.getByText('Sales Researcher · Eleven Flash v2.5 · 186 voice replies')).toBeTruthy();
    expect(screen.getByTestId('ai-key-status').textContent).toBe('Working');
    // "If this is down" is only a line: no picker
    const ifDown = screen.getByTestId('ai-key-if-down');
    expect(ifDown.textContent).toContain('Bricks reply in text until it’s back. No other voice is used.');
    expect(within(ifDown).queryByRole('radiogroup')).toBeNull();
    expect(screen.queryByTestId('ai-keys-empty')).toBeNull();
  });

  it('says Listens or Speaks for a key that does one thing, and a singular voice reply', async () => {
    answer({ voice: [{ ...voiceKey, recognition: false, models: [models[1]], month: { voiceReplies: 1 }, lentTo: [] }] });
    render(<AiKeysPage />);
    expect(await screen.findByText('ElevenLabs · Speaks · 1 model · ends in 7c1d')).toBeTruthy();
    expect(screen.getByText('1 voice reply')).toBeTruthy();
  });

  it('sits among the text keys, in the order they were added', async () => {
    answer({ text: [claude], voice: [voiceKey] });
    render(<AiKeysPage />);
    await screen.findByText('My ElevenLabs', { selector: 'h2' });
    expect(screen.getAllByTestId('ai-key').map((card) => card.querySelector('h2')?.textContent)).toEqual(['My Claude', 'My ElevenLabs']);
    // Each has its Limits row
    expect(screen.getAllByTestId('ai-key-limits')).toHaveLength(2);
  });

  it('when down says since when, why, that its bots reply in text, and the wait from the shared setting', async () => {
    answer({ voice: [down] });
    render(<AiKeysPage />);
    const text = (await screen.findByTestId('ai-key-down-text')).textContent ?? '';
    expect(text).toMatch(/^Down since .*: ElevenLabs is out of credit\. Sales Researcher replies in text until it’s back\./);
    expect(text).toContain(`Universe checks again, at most every ${RECHECK_MINUTES} minutes, whenever a Brick needs it, and switches back as soon as the key answers.`);
    expect(screen.getByTestId('ai-key-status').textContent).toBe('Down');
  });

  it('"Check now" asks the voice key route, and only a Down key has it', async () => {
    answer({ voice: [down] });
    render(<AiKeysPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Check now' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/me/voice-keys/vk-1/check', { method: 'POST' }));
  });

  it('"Load models" asks its company again through the voice key route and says how many new models came', async () => {
    answer({ voice: [voiceKey] });
    const fresh = { ...voiceKey, models: [...models, { id: 'eleven_v4_turbo', label: 'Eleven v4 Turbo', kind: 'speech' }] };
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: string, init?: RequestInit) =>
      url === '/api/me/voice-keys/vk-1/models' ? Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ models: fresh.models, added: [fresh.models[3]] }) }) : base(url, init),
    );
    render(<AiKeysPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Load models' }));
    await waitFor(() => expect(mockAddToast).toHaveBeenCalledWith(expect.objectContaining({ description: '1 new model from ElevenLabs added to My ElevenLabs', variant: 'success' })));
    expect(fetchMock).toHaveBeenCalledWith('/api/me/voice-keys/vk-1/models', { method: 'POST' });
    expect(await screen.findByText(/4 models/)).toBeTruthy();
  });

  it('"Load models" names the job whose list the company could not give, instead of saying there are no new models', async () => {
    answer({ voice: [voiceKey] });
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: string, init?: RequestInit) =>
      url === '/api/me/voice-keys/vk-1/models' ? Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ models, added: [], unread: ['recognition'] }) }) : base(url, init),
    );
    render(<AiKeysPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Load models' }));
    // Not "lists no new models": the listening list was not read, so only the lists that were are spoken for
    await waitFor(() =>
      expect(mockAddToast).toHaveBeenCalledWith(
        expect.objectContaining({ description: 'No new models were added to My ElevenLabs from the lists that were read. Its list for listening couldn\u2019t be read right now, try again.' }),
      ),
    );
  });

  it('"Load models" keeps a rename saved while it was loading, taking only the models from its answer', async () => {
    answer({ voice: [voiceKey] });
    const base = fetchMock.getMockImplementation()!;
    let finish: () => void = () => undefined;
    const grown = [...models, { id: 'eleven_v4_turbo', label: 'Eleven v4 Turbo', kind: 'speech' }];
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url === '/api/me/voice-keys/vk-1/models') {
        // The key as it was read before the rename is in the answer too: it must not be put back
        return new Promise((resolve) => {
          finish = () => resolve({ ok: true, status: 200, json: () => Promise.resolve({ key: voiceKey, models: grown, added: [grown[3]], unread: [] }) });
        });
      }
      if (url === '/api/me/voice-keys/vk-1' && init?.method === 'PATCH') return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ key: { ...voiceKey, name: 'Studio' } }) });
      return base(url, init);
    });
    render(<AiKeysPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Load models' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Rename My ElevenLabs' }));
    fireEvent.change(screen.getByLabelText('Key name'), { target: { value: 'Studio' } });
    fireEvent.click(screen.getByTestId('ai-key-rename-save'));
    expect(await screen.findByRole('heading', { name: 'Studio' })).toBeTruthy();
    finish();
    expect(await screen.findByText(/4 models/)).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Studio' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'My ElevenLabs' })).toBeNull();
  });

  it('"Load models" on two keys at once: one finishing does not end or re-enable the other', async () => {
    const second = { ...voiceKey, id: 'vk-2', name: 'Studio ElevenLabs', lentTo: [] };
    answer({ voice: [voiceKey, second] });
    const base = fetchMock.getMockImplementation()!;
    const done: Record<string, () => void> = {};
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      const match = /^\/api\/me\/voice-keys\/(vk-\d)\/models$/.exec(url);
      if (!match) return base(url, init);
      const key = match[1] === 'vk-1' ? voiceKey : second;
      return new Promise((resolve) => {
        done[match[1]] = () => resolve({ ok: true, status: 200, json: () => Promise.resolve({ models: key.models, added: [], unread: [] }) });
      });
    });
    render(<AiKeysPage />);
    const [first, other] = await screen.findAllByRole('button', { name: 'Load models' });
    fireEvent.click(first);
    fireEvent.click(other);
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Loading…' })).toHaveLength(2));
    done['vk-1']();
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Load models' })).toHaveLength(1));
    // The second is still loading: its button stays disabled, and the first one is back
    expect(screen.getByRole('button', { name: 'Loading…' }).hasAttribute('disabled')).toBe(true);
    done['vk-2']();
    await waitFor(() => expect(screen.queryAllByRole('button', { name: 'Loading…' })).toHaveLength(0));
  });

  it('has no Load models for a key whose model is typed (an Azure deployment)', async () => {
    answer({ voice: [{ ...voiceKey, adapter: 'azure', company: 'Azure' }] });
    render(<AiKeysPage />);
    await screen.findByRole('button', { name: 'Lend to a universe' });
    expect(screen.queryByRole('button', { name: 'Load models' })).toBeNull();
  });

  it('has no Load models for a key with no list for what it does: Fish Audio, or ElevenLabs only listening', async () => {
    answer({ voice: [{ ...voiceKey, adapter: 'fish', company: 'Fish Audio', recognition: false }, { ...voiceKey, id: 'vk-2', name: 'Listening only', recognition: true, speech: false }] });
    render(<AiKeysPage />);
    await screen.findByText('Listening only', { selector: 'h2' });
    expect(screen.queryByRole('button', { name: 'Load models' })).toBeNull();
  });

  it('has no Check now while it works', async () => {
    answer({ voice: [voiceKey] });
    render(<AiKeysPage />);
    await screen.findByText('My ElevenLabs', { selector: 'h2' });
    expect(screen.queryByRole('button', { name: 'Check now' })).toBeNull();
  });

  it('is renamed through the voice key route', async () => {
    answer({ voice: [voiceKey] });
    render(<AiKeysPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Rename My ElevenLabs' }));
    expect(screen.getByTestId('ai-key-rename-note').textContent).toBe('Shown on this card, under Voice and when you revoke it.');
    fireEvent.change(screen.getByLabelText('Key name'), { target: { value: 'Studio' } });
    fireEvent.click(screen.getByTestId('ai-key-rename-save'));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/me/voice-keys/vk-1', expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ name: 'Studio' }) })));
    expect(await screen.findByRole('heading', { name: 'Studio' })).toBeTruthy();
  });

  it('is revoked through the voice key route, saying the bots carry on in text', async () => {
    answer({ voice: [voiceKey] });
    render(<AiKeysPage />);
    await screen.findByText('My ElevenLabs', { selector: 'h2' });
    expect(screen.getByText('Deletes it everywhere. Its Brick replies in text.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Revoke' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('Sales Researcher in Sandbox Universe replies in text.');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Revoke' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/me/voice-keys/vk-1', { method: 'DELETE' }));
    await waitFor(() => expect(screen.queryByText('My ElevenLabs', { selector: 'h2' })).toBeNull());
  });

  it('pulls a lend through the voice key route after saying what the bots do', async () => {
    answer({ voice: [voiceKey] });
    render(<AiKeysPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Pull My ElevenLabs from Sandbox Universe' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('Sales Researcher replies in text until the key is lent to Sandbox Universe again.');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Pull' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/me/voice-keys/vk-1/lend/u-1', { method: 'DELETE' }));
  });

  it('shows one failed list as a failure, not an empty page', async () => {
    fetchMock.mockImplementation((url: string) =>
      Promise.resolve(url === '/api/me/voice-keys' ? { ok: false, status: 500, json: () => Promise.resolve({}) } : { ok: true, status: 200, json: () => Promise.resolve({ keys: [] }) }),
    );
    render(<AiKeysPage />);
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.queryByTestId('ai-keys-empty')).toBeNull();
  });
});

describe('the limits of a voice key', () => {
  const saved = { ...limits, turnSeconds: { value: 60, recommended: 180, changed: true } };
  const patchOk = (answer: unknown) =>
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      const reply = (body: unknown) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
      if (init?.method === 'PATCH') return reply({ key: { ...voiceKey, limits: answer } });
      if (url === '/api/me/voice-keys') return reply({ keys: [voiceKey], companies: [] });
      return reply({ keys: [] });
    });

  it('has a Limits row like a text key\'s: the heading, one line saying Recommended, and Change', async () => {
    answer({ voice: [voiceKey] });
    render(<AiKeysPage />);
    const row = await screen.findByTestId('ai-key-limits');
    expect(within(row).getByRole('heading', { name: 'Limits' })).toBeTruthy();
    expect(row.textContent).toContain('Recommended: turns up to 3 minutes, replies up to 600 characters');
    expect(within(row).getByRole('button', { name: 'Change' })).toBeTruthy();
  });

  it('says Yours once a limit differs from the server\'s', async () => {
    answer({ voice: [{ ...voiceKey, limits: saved }] });
    render(<AiKeysPage />);
    expect((await screen.findByTestId('ai-key-limits')).textContent).toContain('Yours: turns up to 1 minute, replies up to 600 characters');
  });

  it('opens a sheet for bots that use the key, with the four limits and the server\'s value marked Recommended', async () => {
    // The server's value for a limit is whatever a super admin set: here 240 seconds, which is not one of the steps
    answer({ voice: [{ ...voiceKey, limits: { ...limits, turnSeconds: { value: 240, recommended: 240, changed: false } } }] });
    render(<AiKeysPage />);
    fireEvent.click(await screen.findByTestId('ai-key-limits-change'));
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('Limits for My ElevenLabs');
    expect(dialog.textContent).toContain('For Bricks that use this key.');
    for (const id of ['turnSeconds', 'replyCharacters', 'replySeconds', 'listenMinutesPerDay']) expect(within(dialog).getByTestId(`limit-${id}`)).toBeTruthy();
    expect(within(dialog).getAllByText('Recommended').length).toBeGreaterThanOrEqual(4);
    fireEvent.click(within(dialog).getByTestId('limit-turnSeconds'));
    const choices = await screen.findAllByRole('dialog');
    const radios = within(choices[choices.length - 1]).getAllByRole('radio');
    const recommended = radios.find((radio) => radio.textContent?.includes('Recommended'));
    expect(recommended?.textContent).toContain('4 minutes');
  });

  it('saves one limit through the voice key route, then shows it as Yours on the card', async () => {
    answer({ voice: [voiceKey] });
    render(<AiKeysPage />);
    fireEvent.click(await screen.findByTestId('ai-key-limits-change'));
    const dialog = await screen.findByRole('dialog');
    patchOk(saved);
    fireEvent.click(within(dialog).getByTestId('limit-turnSeconds'));
    const sheets = await screen.findAllByRole('dialog');
    const choices = sheets[sheets.length - 1];
    fireEvent.click(within(choices).getByRole('radio', { name: /^1 minute/ }));
    fireEvent.click(within(choices).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/me/voice-keys/vk-1', expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ limits: { turnSeconds: 60 } }) })));
    await waitFor(() => expect(screen.getByTestId('ai-key-limits').textContent).toContain('Yours: turns up to 1 minute'));
  });
});

describe('lending a voice key', () => {
  const universes = [
    { id: 'u-1', name: 'Sandbox Universe', access: 'owner' },
    { id: 'u-2', name: 'Plugn', access: 'manage' },
  ];

  it('says bots you made there use it under Voice, asks the company nothing, and lends through the voice key route', async () => {
    answer({ voice: [voiceKey], universes });
    render(<AiKeysPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Lend to a universe' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('Universes where you can manage Bricks. Lending moves no Brick: in a Brick you made there, pick this key under Voice.');
    expect(await within(dialog).findByText('Plugn')).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Lend' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/me/voice-keys/vk-1/lend', expect.objectContaining({ method: 'POST', body: JSON.stringify({ universeId: 'u-2' }) })));
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/models'))).toBe(false);
  });

  it('doesn’t promise All models includes models the company adds later: it is the models on the key’s list', async () => {
    answer({ voice: [voiceKey], universes });
    render(<AiKeysPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Lend to a universe' }));
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByText('Plugn');
    expect(dialog.textContent).toContain('Every model on this key’s list. Each Brick picks one on its page.');
    expect(dialog.textContent).not.toContain('adds later');
  });

  it('groups the key’s models under Listens and Speaks and lends only the ticked ones as "kind:id"', async () => {
    answer({ voice: [voiceKey], universes });
    render(<AiKeysPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Lend to a universe' }));
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByText('Plugn');
    fireEvent.click(within(dialog).getByRole('radio', { name: 'Only these' }));
    expect(within(within(dialog).getByTestId('voice-models-recognition')).getByText('Scribe v1')).toBeTruthy();
    expect(within(within(dialog).getByTestId('voice-models-speech')).getAllByTestId('model-row')).toHaveLength(2);
    // Nothing ticked yet: no lend
    expect((within(dialog).getByRole('button', { name: 'Lend' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(dialog).getByRole('checkbox', { name: 'Eleven v3' }));
    fireEvent.click(within(dialog).getByRole('checkbox', { name: 'Scribe v1' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Lend' }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith('/api/me/voice-keys/vk-1/lend', expect.objectContaining({ body: JSON.stringify({ universeId: 'u-2', models: ['speech:eleven_v3', 'recognition:scribe_v1'] }) })),
    );
  });

  it('changes the models of a lend, shown as their names', async () => {
    const limited = { ...voiceKey, lentTo: [{ ...voiceKey.lentTo[0], models: ['speech:eleven_flash_v2_5', 'recognition:scribe_v1'] }] };
    answer({ voice: [limited] });
    render(<AiKeysPage />);
    expect((await screen.findByTestId('lent-models')).textContent).toContain('Only Eleven Flash v2.5, Scribe v1');
    fireEvent.click(screen.getByTestId('lent-edit-models'));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('checkbox', { name: 'Scribe v1' }).getAttribute('aria-checked')).toBe('true');
    expect(within(dialog).getByRole('checkbox', { name: 'Eleven v3' }).getAttribute('aria-checked')).toBe('false');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith('/api/me/voice-keys/vk-1/lend', expect.objectContaining({ body: JSON.stringify({ universeId: 'u-1', models: ['speech:eleven_flash_v2_5', 'recognition:scribe_v1'], existing: true }) })),
    );
  });
});

describe('the You card', () => {
  it('counts voice keys too, and their voice replies in the month', async () => {
    answer({ text: [claude], voice: [voiceKey] });
    render(<AiKeysCard />);
    const status = await screen.findByTestId('ai-keys-card-status');
    expect(status.textContent).toBe('10 models');
    expect(screen.getByRole('heading', { level: 2 }).textContent).toContain('2');
    expect(screen.getByText('598 replies on your keys this month')).toBeTruthy();
    expect(within(screen.getAllByTestId('ai-keys-card-key')[1]).getByText('Lent to Sandbox Universe · 1 Brick')).toBeTruthy();
  });

  it('turns amber and says what the bots do when a voice key is down', async () => {
    answer({ text: [claude], voice: [down] });
    render(<AiKeysCard />);
    expect((await screen.findByTestId('ai-keys-card-status')).textContent).toBe('1 down');
    expect(screen.getByTestId('ai-keys-card').className).toContain('border-[rgb(245_196_81/0.55)]');
    const [first] = screen.getAllByTestId('ai-keys-card-key');
    expect(first.textContent).toContain('My ElevenLabs');
    expect(first.textContent).toMatch(/Out of credit since .*\. Sales Researcher replies in text until it’s back\./);
  });

  it('shows a voice key alone: the count and the logo slot', async () => {
    answer({ voice: [voiceKey] });
    render(<AiKeysCard />);
    expect((await screen.findByTestId('ai-keys-card-status')).textContent).toBe('Working');
    expect(screen.getAllByTestId('provider-logo')).toHaveLength(1);
  });
});

describe('taking a model off a lent voice key (#768)', () => {
  const plugn = { universeId: 'u-2', universeName: 'Plugn', ownedByYou: false, models: ['speech:eleven_v3'], bots: [{ id: 'b2', name: 'Concierge', model: 'Eleven v3', voiceReplies: 64 }] };
  const lentTwice = { ...voiceKey, lentTo: [...voiceKey.lentTo, plugn] };
  const line = 'Plugn may only use Eleven v3, so saving pulls this key from Plugn. Concierge there replies in text.';

  async function openSheet() {
    answer({ voice: [lentTwice] });
    render(<AiKeysPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Change the models on My ElevenLabs' }));
    return screen.findByRole('dialog');
  }

  it('shows the models on the key by job, and says before Save which universe loses the key', async () => {
    const sheet = await openSheet();
    expect(screen.getByTestId('ai-key-models').textContent).toContain('Listens: Scribe v1 · Speaks: Eleven Flash v2.5, Eleven v3');
    expect(within(sheet).getByText('Models on My ElevenLabs')).toBeTruthy();
    expect(within(sheet).queryByText(line)).toBeNull();
    fireEvent.click(within(sheet).getByRole('checkbox', { name: /Eleven v3/ }));
    expect(within(sheet).getByText(line)).toBeTruthy();
    // A lend for all models is never named
    expect(within(sheet).queryAllByTestId('models-pull-line')).toHaveLength(1);

    fireEvent.click(within(sheet).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/me/voice-keys/vk-1', expect.objectContaining({ method: 'PATCH' })));
    const sent = JSON.parse(fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH')![1].body);
    expect(sent).toEqual({ models: models.slice(0, 2), takenOff: ['speech:eleven_v3'] });
  });

  it('changes nothing on Cancel, and never saves a key with no model', async () => {
    const sheet = await openSheet();
    for (const box of within(sheet).getAllByRole('checkbox')) fireEvent.click(box);
    expect((within(sheet).getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(sheet).getByRole('button', { name: 'Cancel' }));
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'PATCH')).toHaveLength(0);
  });
});
