import { levelsOf, readWork, runLevel, servedWork, withChoice, workKindsFor } from '@/lib/brick-work';
import { UNIVERSE_AI_REF } from '@/lib/universe-ai';

const deepseek = { type: 'openai', endpoint: 'https://api.deepseek.com', settings: { kind: 'deepseek' }, model: 'deepseek-v4-flash' };
const gpt51 = { type: 'openai', endpoint: null, settings: {}, model: 'gpt-5.1' };
const describeModel = (model: string) => ({ supportsVision: null, settings: { of: model } });
const serve = (input: Partial<Parameters<typeof servedWork>[0]>) =>
  servedWork({ choices: {}, ref: 'key-1', provider: deepseek, chatModel: 'deepseek-v4-flash', lend: null, cap: 'own', describe: describeModel, ...input });

describe('saved choices', () => {
  it('count only for the key they were made on', () => {
    const raw = { ref: 'key-1', kinds: { chat: { model: 'ignored', level: 'deep' }, files: { model: 'deepseek-v4-pro', level: 'own' }, checks: { level: 'loud' }, sing: { level: 'deep' } } };
    expect(readWork(raw, 'key-1')).toEqual({ chat: { model: null, level: 'deep' }, files: { model: 'deepseek-v4-pro', level: 'own' } });
    expect(readWork(raw, 'key-2')).toEqual({});
    expect(readWork(raw, UNIVERSE_AI_REF)).toEqual({});
    expect(readWork(null, 'key-1')).toEqual({});
  });

  it('keep nothing for a kind that says what chat says, so it goes on following chat', () => {
    expect(withChoice({}, 'checks', { model: null, level: 'own' })).toEqual({});
    expect(withChoice({}, 'checks', { model: null, level: 'quick' })).toEqual({ checks: { model: null, level: 'quick' } });
    expect(withChoice({ chat: { model: null, level: 'deep' } }, 'files', { model: null, level: 'deep' })).toEqual({ chat: { model: null, level: 'deep' } });
    // With chat on Deep, "Model's own" for one kind is a choice of its own
    expect(withChoice({ chat: { model: null, level: 'deep' } }, 'files', { model: null, level: 'own' })).toEqual({ chat: { model: null, level: 'deep' }, files: { model: null, level: 'own' } });
    expect(withChoice({ chat: { model: null, level: 'deep' } }, 'chat', { model: null, level: 'own' })).toEqual({});
  });

  it('give a bot in a room chat and files only', () => {
    expect(workKindsFor(true)).toEqual(['chat', 'checks', 'files', 'computer']);
    expect(workKindsFor(false)).toEqual(['chat', 'files']);
  });
});

describe('what is served', () => {
  it('is nothing new when nothing was chosen', () => {
    expect(serve({})).toEqual({ thinking: null });
  });

  it('gives each chosen kind its model and thinking; chat’s level is beside the chat model', () => {
    expect(serve({ choices: { chat: { model: null, level: 'quick' }, files: { model: 'deepseek-v4-pro', level: 'deep' }, checks: { model: null, level: 'own' } } })).toEqual({
      thinking: { effort: 'low', field: 'reasoning_effort' },
      work: {
        checks: { model: 'deepseek-v4-flash', supportsVision: null, settings: { of: 'deepseek-v4-flash' }, thinking: null },
        files: { model: 'deepseek-v4-pro', supportsVision: null, settings: { of: 'deepseek-v4-pro' }, thinking: { effort: 'max', field: 'reasoning_effort' } },
      },
    });
  });

  it('falls back to chat’s model, never another key, when the lend no longer allows the chosen one', () => {
    const work = serve({ choices: { files: { model: 'deepseek-v4-pro', level: 'own' } }, lend: ['deepseek-v4-flash'] }).work;
    expect(work?.files?.model).toBe('deepseek-v4-flash');
  });
});

describe('Universe AI', () => {
  it('offers no level above the super admin’s, except Quick where it costs no more', () => {
    expect(levelsOf(UNIVERSE_AI_REF, deepseek, 'deepseek-v4-flash', 'own')).toEqual(['own', 'quick']);
    expect(levelsOf(UNIVERSE_AI_REF, gpt51, 'gpt-5.1', 'own')).toEqual(['own']);
    expect(levelsOf(UNIVERSE_AI_REF, gpt51, 'gpt-5.1', 'quick')).toEqual(['own', 'quick']);
    expect(levelsOf(UNIVERSE_AI_REF, deepseek, 'deepseek-v4-flash', 'normal')).toEqual(['own', 'quick', 'normal']);
    expect(levelsOf('key-1', gpt51, 'gpt-5.1', 'own')).toEqual(['own', 'quick', 'normal', 'deep']);
  });

  it('runs a saved level above a lowered limit at the limit, and at the model’s own when the limit is that', () => {
    expect(runLevel(UNIVERSE_AI_REF, deepseek, 'deepseek-v4-flash', 'deep', 'normal')).toBe('normal');
    expect(runLevel(UNIVERSE_AI_REF, deepseek, 'deepseek-v4-flash', 'deep', 'own')).toBe('own');
    expect(serve({ ref: UNIVERSE_AI_REF, choices: { chat: { model: null, level: 'deep' } } })).toEqual({ thinking: null });
  });

  it('never gives a kind another model', () => {
    const served = serve({ ref: UNIVERSE_AI_REF, choices: { files: { model: 'deepseek-v4-pro', level: 'quick' } } });
    expect(served.work?.files).toMatchObject({ model: 'deepseek-v4-flash', thinking: { effort: 'low', field: 'reasoning_effort' } });
  });
});
