/**
 * A voice company turned off (item 63), from the routes a super admin and a Brick's owner use: the Brick's other voice settings
 * can still be changed, a voice list that can't be read once decides nothing and is asked for again, and the matches are saved
 * and dropped with the change itself. The database is a small in-memory stand-in; nothing calls a company.
 */
import { NextRequest } from 'next/server';
import { PATCH as patchProvider } from '@/app/api/admin/voice-providers/[id]/route';
import { PUT as putDraft } from '@/app/api/bots/[id]/voice/draft/route';
import { POST as publish } from '@/app/api/bots/[id]/voice/publish/route';
import { POST as rollback } from '@/app/api/bots/[id]/voice/rollback/route';
import { getSessionUser } from '@/lib/auth-session';
import { isSuperAdmin } from '@/lib/super-admin';
import { effectiveBotVoice } from '@/lib/bot-voice';
import { prisma } from '@/lib/db';
import { matchVoices, VoiceListRefused, type MatchVoice } from '@/lib/voice-voices';
import { applyData, matches } from '../helpers/voice-provider-rows';

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn() }));
jest.mock('@/lib/super-admin', () => ({ isSuperAdmin: jest.fn() }));
jest.mock('@/lib/bot-permissions', () => ({ canManageBotMcpServers: jest.fn(async () => true) }));
jest.mock('@/lib/voice-discovery', () => ({ discoverVoiceModels: jest.fn(async () => undefined), forgetDiscovery: jest.fn() }));
jest.mock('@/lib/voice-voices', () => ({ ...jest.requireActual('@/lib/voice-voices'), matchVoices: jest.fn() }));
jest.mock('@/lib/db', () => ({ prisma: {} }));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;
let providers: Row[];
let bot: Row;
let draft: Row | null;
let revisions: Row[];
let settings: Map<string, unknown>;
/** Other Bricks speaking on a company, beside `bot`. */
let others: Row[];
/** Runs once, right after a transaction commits: another request arriving before this one carries on. */
let afterCommit: (() => Promise<void>) | null;

const byWhere = (where: Row) => (row: Row) => (where.id?.in ? where.id.in.includes(row.id) : matches(row, where));

const fakeDb = () => {
  // One transaction at a time, as the provider's row lock makes them
  let held: Promise<unknown> = Promise.resolve();
  const db = {
    $transaction: async (fn: (tx: unknown) => unknown) => {
      const turn = held.then(() => fn(db));
      held = turn.catch(() => undefined);
      const result = await turn;
      const hook = afterCommit;
      afterCommit = null;
      await hook?.();
      return result;
    },
    // The Bricks whose live voice speaks on a company, and the row lock (which needs nothing here)
    $queryRaw: async (strings: TemplateStringsArray, providerId: string) => {
      const live = revisions.find((r) => r.number === bot.voiceRevision);
      if (!strings[0].includes('FROM bots')) return [];
      const mine = live?.profile.speech.providerId === providerId ? [{ botId: bot.id, name: 'Mais', voiceOn: true, profile: live.profile }] : [];
      return [...mine, ...others.filter((other) => other.profile.speech.providerId === providerId)];
    },
    bot: {
      findUnique: async () => ({ ...bot, room: null, voiceDraft: draft, voiceRevisions: [...revisions].sort((a, b) => b.number - a.number) }),
      update: async ({ data }: { data: Row }) => Object.assign(bot, data),
    },
    botVoiceDraft: {
      findUnique: async () => draft,
      upsert: async ({ create, update }: { create: Row; update: Row }) => (draft = { ...(draft ?? create), ...update, updatedAt: new Date() }),
    },
    botVoiceRevision: {
      findFirst: async () => [...revisions].sort((a, b) => b.number - a.number)[0] ?? null,
      findUnique: async ({ where }: { where: { botId_number: { number: number } } }) => revisions.find((r) => r.number === where.botId_number.number) ?? null,
      create: async ({ data }: { data: Row }) => {
        revisions.push({ ...data, publishedAt: new Date() });
      },
    },
    voiceKeyUsage: { findMany: async () => [] },
    appSetting: {
      findUnique: async ({ where }: { where: { key: string } }) => (settings.has(where.key) ? { value: structuredClone(settings.get(where.key)) } : null),
      findMany: async ({ where }: { where: { key: { startsWith: string } } }) => [...settings.keys()].filter((key) => key.startsWith(where.key.startsWith)).map((key) => ({ key })),
      upsert: async ({ where, create }: { where: { key: string }; create: { value: unknown } }) => void settings.set(where.key, structuredClone(create.value)),
      deleteMany: async ({ where }: { where: { key: string } }) => void settings.delete(where.key),
    },
    voiceProvider: {
      findFirst: async ({ where }: { where: Row }) => providers.find(byWhere(where)) ?? null,
      findUnique: async ({ where }: { where: Row }) => {
        const row = providers.find((p) => p.id === where.id);
        return row ? { ...row } : null;
      },
      findMany: async ({ where }: { where: Row }) => (where.lends ? [] : providers.filter(byWhere(where)).map((row) => ({ ...row, lends: [] }))),
      update: async ({ where, data }: { where: Row; data: Row }) => {
        const row = providers.find((p) => p.id === where.id)!;
        applyData(row, data);
        return { ...row };
      },
      updateMany: async ({ where, data }: { where: Row; data: Row }) => {
        const hit = providers.filter(byWhere(where));
        for (const row of hit) applyData(row, data);
        return { count: hit.length };
      },
    },
  };
  Object.assign(prisma, db);
};

const provider = (changes: Row): Row => ({
  ownerId: null, adapter: 'cartesia', name: changes.id, recognition: false, speech: true, enabled: true, endpoint: null, region: null,
  apiKeyEncrypted: 'iv:tag:data', apiKeyLast4: null, models: [{ id: 'm1', kind: 'speech' }], defaultRecognition: false, defaultSpeech: false,
  defaultVoiceId: null, defaultVoiceName: null, hiddenModels: null, createdAt: new Date(), updatedAt: new Date(), ...changes,
});

const voice = (voiceId: string, description: string, language = 'en'): MatchVoice => ({ voiceId, name: voiceId, description, languages: [language], previewUrl: null, model: 'm1' });
const LISTS: Record<string, MatchVoice[]> = {
  eleven: [voice('jessica', 'Warm female'), voice('george', 'Deep male')],
  cart: [voice('ronald', 'man'), voice('brooke', 'Warm woman'), voice('katie', 'Bright woman')],
  third: [voice('ivy', 'Bright woman'), voice('wanda', 'Warm woman')],
};
const listed = matchVoices as jest.Mock;
let unreadable: Set<string>;
const asked = (id: string) => listed.mock.calls.filter(([each]) => each === id).length;

const speech = (providerId: string, voiceId: string) => ({ providerId, model: 'm1', voiceId, voiceName: voiceId });
const PROFILE = { recognition: { providerId: 'ears', model: 'r' }, speech: speech('eleven', 'jessica'), expression: 'natural', language: { mode: 'follow' } };

const request = (body: unknown, method: string) => new NextRequest('http://localhost:3333/api/x', { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const patch = (id: string, body: unknown) => patchProvider(request(body, 'PATCH'), { params: Promise.resolve({ id }) });
const brickCtx = { params: Promise.resolve({ id: 'brick-1' }) };
const change = async (profile: unknown) => {
  expect((await putDraft(request(profile, 'PUT'), brickCtx)).status).toBe(200);
  return publish(request({}, 'POST'), brickCtx);
};
const goBack = (number: number) => rollback(request({ number }, 'POST'), brickCtx);
/** Lets work started after an answer finish. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 30));
/** The wait before a list is asked for again is over. */
const waitOver = () => {
  const saved = settings.get('voice.offMatches.eleven') as Row;
  saved.triedAt = new Date(Date.now() - 6 * 60_000).toISOString();
};
const speaks = async () => {
  const state = await effectiveBotVoice('brick-1');
  return state.speaks ? `${state.profile!.speech.providerId}:${state.profile!.speech.voiceId}` : 'text';
};

beforeEach(() => {
  jest.clearAllMocks();
  providers = [
    provider({ id: 'ears', recognition: true, speech: false, defaultRecognition: true, models: [{ id: 'r', kind: 'recognition' }] }),
    provider({ id: 'eleven', adapter: 'elevenlabs', name: 'ElevenLabs' }),
    provider({ id: 'cart', defaultSpeech: true, defaultVoiceId: 'katie', defaultVoiceName: 'katie' }),
    provider({ id: 'third', defaultVoiceId: 'ivy', defaultVoiceName: 'ivy' }),
  ];
  bot = { id: 'brick-1', createdById: 'u-sara', ownerId: 'u-sara', roomId: null, deletedAt: null, voiceEnabled: true, voiceRevision: 1 };
  draft = null;
  revisions = [{ botId: 'brick-1', number: 1, profile: PROFILE, note: null, publishedById: 'u-sara', publishedAt: new Date() }];
  settings = new Map();
  others = [];
  afterCommit = null;
  unreadable = new Set();
  listed.mockImplementation(async (id: string) => {
    if (unreadable.has(id)) throw new VoiceListRefused('Couldn’t reach the company.', 502);
    return LISTS[id];
  });
  fakeDb();
  (getSessionUser as jest.Mock).mockResolvedValue({ id: 'u-sara', email: 'sara@example.com' });
  (isSuperAdmin as jest.Mock).mockReturnValue(true);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(async () => {
  await settle();
  jest.restoreAllMocks();
});

describe('a speaking Brick whose voice company is off', () => {
  beforeEach(async () => {
    expect((await patch('eleven', { enabled: false })).status).toBe(200);
    expect(await speaks()).toBe('cart:brooke');
  });

  it('can still have its other settings changed, and keeps its own voice saved', async () => {
    const response = await change({ ...PROFILE, expression: 'expressive', language: { mode: 'fixed', code: 'en' } });
    expect(response.status).toBe(200);
    expect(bot.voiceRevision).toBe(2);
    expect(revisions[1].profile.speech).toEqual(PROFILE.speech);
    // And back to how it was, on the same company
    expect((await goBack(1)).status).toBe(200);
    expect(bot.voiceRevision).toBe(1);
  });

  it('can’t newly pick a company that is off, or another voice of this one', async () => {
    providers.find((p) => p.id === 'third')!.enabled = false;
    for (const picked of [speech('third', 'ivy'), speech('eleven', 'george')]) {
      expect((await change({ ...PROFILE, speech: picked })).status).toBe(409);
    }
    expect(bot.voiceRevision).toBe(1);
    revisions.push({ botId: 'brick-1', number: 2, profile: { ...PROFILE, speech: speech('third', 'ivy') } });
    const back = await goBack(2);
    expect(back.status).toBe(409);
    expect(await back.json()).toEqual({ error: 'third is off' });
  });

  it('keeps a listening company that is off too, while the speaking voice is changed', async () => {
    providers.push(provider({ id: 'other-ears', recognition: true, speech: false, models: [{ id: 'r', kind: 'recognition' }] }));
    revisions[0].profile = { ...PROFILE, recognition: { providerId: 'other-ears', model: 'r' } };
    providers.find((p) => p.id === 'other-ears')!.enabled = false;
    expect((await change({ ...PROFILE, recognition: { providerId: 'other-ears', model: 'r' }, speech: speech('cart', 'ronald') })).status).toBe(200);
  });
});

describe('a Brick in text while its company is off', () => {
  const edited = { ...PROFILE, expression: 'expressive' };
  const row = (id: string) => providers.find((p) => p.id === id)!;
  const changesAndGoesBack = async (profile: unknown = edited) => {
    expect(await speaks()).toBe('text');
    expect((await change(profile)).status).toBe(200);
    expect(bot.voiceRevision).toBe(2);
    expect((await goBack(1)).status).toBe(200);
    expect(bot.voiceRevision).toBe(1);
  };

  it('can be edited when its match is “answer in text” (the new company lists no voice)', async () => {
    listed.mockImplementation(async (id: string) => (id === 'cart' ? [] : LISTS[id]));
    await patch('eleven', { enabled: false });
    await changesAndGoesBack();
  });

  it('can be edited when Universe AI has no starting voice', async () => {
    Object.assign(row('cart'), { defaultVoiceId: null, defaultVoiceName: null });
    row('eleven').enabled = false;
    await changesAndGoesBack();
  });

  it('can be edited when Universe AI has no usable default', async () => {
    row('cart').apiKeyEncrypted = null;
    row('eleven').enabled = false;
    await changesAndGoesBack();
  });

  it('can be edited when its listening company is off and there is no default to listen with', async () => {
    const own = { ...PROFILE, recognition: { providerId: 'other-ears', model: 'r' }, speech: speech('cart', 'ronald') };
    providers.push(provider({ id: 'other-ears', recognition: true, speech: false, enabled: false, models: [{ id: 'r', kind: 'recognition' }] }));
    revisions[0].profile = own;
    row('ears').defaultRecognition = false;
    await changesAndGoesBack({ ...own, expression: 'expressive' });
  });

  it('still can’t newly pick a company that is off, or another voice of this one', async () => {
    row('eleven').enabled = false;
    row('third').enabled = false;
    row('cart').defaultSpeech = false;
    for (const picked of [speech('third', 'ivy'), speech('eleven', 'george')]) {
      expect((await change({ ...PROFILE, speech: picked })).status).toBe(409);
    }
    expect(bot.voiceRevision).toBe(1);
  });
});

describe('another model of a company that is off', () => {
  it('is a new pick for speaking, so it isn’t published unchecked', async () => {
    await patch('eleven', { enabled: false });
    const response = await change({ ...PROFILE, speech: { ...PROFILE.speech, model: 'no-such-model' } });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'ElevenLabs is off' });
    expect(bot.voiceRevision).toBe(1);
  });

  it('is a new pick for listening too, with something to borrow or nothing', async () => {
    providers.push(provider({ id: 'other-ears', recognition: true, speech: false, enabled: false, models: [{ id: 'r', kind: 'recognition' }] }));
    revisions[0].profile = { ...PROFILE, recognition: { providerId: 'other-ears', model: 'r' } };
    const bad = { ...PROFILE, recognition: { providerId: 'other-ears', model: 'no-such-model' } };
    expect((await change(bad)).status).toBe(409);
    providers.find((p) => p.id === 'ears')!.defaultRecognition = false;
    expect((await change(bad)).status).toBe(409);
    expect(bot.voiceRevision).toBe(1);
  });
});

describe('the new company’s voices can’t be read', () => {
  it('decides nothing: the Brick borrows the starting voice, and is matched once the list can be read', async () => {
    unreadable.add('cart');
    await patch('eleven', { enabled: false });
    expect(await speaks()).toBe('cart:katie');
    unreadable.clear();
    // Not asked again straight away, however often the Brick speaks
    await speaks();
    await speaks();
    await settle();
    expect(asked('cart')).toBe(1);
    waitOver();
    await Promise.all([speaks(), speaks(), speaks()]);
    await settle();
    expect(asked('cart')).toBe(2);
    expect(await speaks()).toBe('cart:brooke');
  });

  it('asks once per wait while it still can’t be read', async () => {
    unreadable.add('cart');
    await patch('eleven', { enabled: false });
    waitOver();
    await speaks();
    await settle();
    await speaks();
    await settle();
    expect(asked('cart')).toBe(2);
    expect(await speaks()).toBe('cart:katie');
  });

  it('still matches a voice when none lists the fixed language', async () => {
    revisions[0].profile = { ...PROFILE, language: { mode: 'fixed', code: 'fr' } };
    unreadable.add('cart');
    await patch('eleven', { enabled: false });
    unreadable.clear();
    waitOver();
    await speaks();
    await settle();
    expect(await speaks()).toBe('cart:brooke');
  });

  it('after Universe AI moves on to it, borrows its starting voice and is matched later', async () => {
    await patch('eleven', { enabled: false });
    unreadable.add('third');
    expect((await patch('third', { defaultSpeech: true })).status).toBe(200);
    expect(await speaks()).toBe('third:ivy');
    unreadable.clear();
    waitOver();
    await speaks();
    await settle();
    expect(await speaks()).toBe('third:wanda');
  });
});

describe('two voices described alike, matched after a list couldn’t be read', () => {
  const alike = [voice('jessica', 'Warm female'), voice('sarah', 'Warm female')];
  const twoWomen = [voice('brooke', 'Warm woman'), voice('katie', 'Warm woman')];
  const second = () => ({ botId: 'brick-2', name: 'Noor', voiceOn: true, profile: { ...PROFILE, speech: speech('eleven', 'sarah') } });
  const given = () => {
    const saved = settings.get('voice.offMatches.eleven') as Row;
    return ['brick-1', 'brick-2'].map((id) => saved.voices[id].voice.voiceId).sort();
  };
  beforeEach(() => {
    others = [second()];
    listed.mockImplementation(async (id: string) => {
      if (unreadable.has(id)) throw new VoiceListRefused('Couldn’t reach the company.', 502);
      return id === 'eleven' ? alike : id === 'cart' ? twoWomen : LISTS[id];
    });
  });

  it('keeps them on different voices', async () => {
    unreadable.add('cart');
    await patch('eleven', { enabled: false });
    unreadable.clear();
    waitOver();
    await speaks();
    await settle();
    expect(given()).toEqual(['brooke', 'katie']);
  });

  it('spends no voice on a Brick that is still waiting', async () => {
    const fixed = { ...PROFILE, language: { mode: 'fixed', code: 'en' } };
    revisions[0].profile = fixed;
    others = [
      { botId: 'brick-2', name: 'Noor', voiceOn: true, profile: { ...PROFILE, speech: speech('eleven', 'sarah') } },
      { botId: 'brick-3', name: 'Omar', voiceOn: true, profile: { ...fixed, speech: speech('eleven', 'george') } },
    ];
    unreadable.add('eleven');
    await patch('eleven', { enabled: false });
    const saved = settings.get('voice.offMatches.eleven') as Row;
    expect(['brick-1', 'brick-3'].map((id) => saved.voices[id].voice.voiceId).sort()).toEqual(['brooke', 'katie']);
    expect(saved.voices['brick-2'].voice).toBeUndefined();
  });

  it('keeps them apart when one was decided before the other', async () => {
    revisions[0].profile = { ...PROFILE, language: { mode: 'fixed', code: 'en' } };
    unreadable.add('eleven');
    await patch('eleven', { enabled: false });
    unreadable.clear();
    waitOver();
    await speaks();
    await settle();
    expect(given()).toEqual(['brooke', 'katie']);
  });
});

describe('the voices of the company going off can’t be read', () => {
  beforeEach(() => void unreadable.add('eleven'));
  const later = async () => {
    waitOver();
    await speaks();
    await settle();
  };

  it('decides nothing for a Brick with no fixed language, and matches it from its own voice once that can be read', async () => {
    await patch('eleven', { enabled: false });
    expect(await speaks()).toBe('cart:katie');
    // Still unreadable on the next try: still nothing decided
    await later();
    expect(asked('eleven')).toBe(2);
    expect(await speaks()).toBe('cart:katie');
    unreadable.clear();
    await later();
    expect(await speaks()).toBe('cart:brooke');
  });

  it('when the new company’s can’t be read either', async () => {
    unreadable.add('cart');
    await patch('eleven', { enabled: false });
    unreadable.delete('cart');
    await later();
    expect(await speaks()).toBe('cart:katie');
    unreadable.clear();
    await later();
    expect(await speaks()).toBe('cart:brooke');
  });

  it('after Universe AI moves on, still waits for them', async () => {
    await patch('eleven', { enabled: false });
    expect((await patch('third', { defaultSpeech: true })).status).toBe(200);
    expect(await speaks()).toBe('third:ivy');
    unreadable.clear();
    await later();
    expect(await speaks()).toBe('third:wanda');
  });

  it('still matches a fixed language at once', async () => {
    revisions[0].profile = { ...PROFILE, language: { mode: 'fixed', code: 'en' } };
    await patch('eleven', { enabled: false });
    expect(await speaks()).toBe('cart:ronald');
  });
});

describe('Universe AI moves its speaking company while a company is being turned off', () => {
  const movesWhileListsAreRead = () => {
    let moved = false;
    listed.mockImplementation(async (id: string) => {
      if (id === 'cart' && !moved) {
        moved = true;
        expect((await patch('third', { defaultSpeech: true })).status).toBe(200);
      }
      return LISTS[id];
    });
  };

  it('doesn’t leave the matches naming the old one: the Brick speaks, and is matched on the new one', async () => {
    movesWhileListsAreRead();
    expect((await patch('eleven', { enabled: false })).status).toBe(200);
    expect((settings.get('voice.offMatches.eleven') as Row).toProviderId).toBe('third');
    expect(await speaks()).toBe('third:ivy');
    await settle();
    expect(await speaks()).toBe('third:wanda');
  });
});

describe('turned on and off at nearly the same time', () => {
  it('a late Enable leaves the newer Disable’s matches', async () => {
    await patch('eleven', { enabled: false });
    afterCommit = async () => {
      // The newer Disable is told apart by what it matches: the company lists only this voice by then
      listed.mockImplementation(async (id: string) => (id === 'cart' ? [voice('ronald', 'man')] : LISTS[id]));
      await patch('eleven', { enabled: false });
    };
    await patch('eleven', { enabled: true });
    expect(providers.find((p) => p.id === 'eleven')!.enabled).toBe(false);
    expect(await speaks()).toBe('cart:ronald');
  });
});
