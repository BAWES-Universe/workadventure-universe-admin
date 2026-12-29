import { answerSettingOf, answerStampsOf, changeAnswerSetting, startMatchingAnswers, undoAnswerSetting, withAnswerSetting, withAnswerStamps } from '@/lib/bot-answer-length';
import { keepAnswerLength } from '@/lib/bot-config-helpers';

describe('how much a Brick says', () => {
  it('starts with "Match me" for a new bot, and keeps what the caller says', () => {
    expect(startMatchingAnswers({ moves: 'route' })).toEqual({ moves: 'route', answerLength: 'match' });
    expect(startMatchingAnswers({ answerLength: 'full' })).toEqual({ answerLength: 'full' });
    // What is not one of the three is not stored
    expect(startMatchingAnswers({ answerLength: 'loud' })).toEqual({ answerLength: 'match' });
    expect(startMatchingAnswers({ answerLength: null })).toEqual({ answerLength: 'match' });
  });

  it('is kept by a save that replaces the whole config without it', () => {
    const topics = [{ topic: 'travel', length: 'full' }];
    expect(keepAnswerLength({ answerLength: 'short', answerTopics: topics }, { moves: 'wander' })).toEqual({ moves: 'wander', answerLength: 'short', answerTopics: topics });
    expect(keepAnswerLength({ answerLength: 'short' }, { answerLength: 'full' })).toEqual({ answerLength: 'full' });
  });

  it('forgets which chat change wrote a part that a save changes from somewhere else', () => {
    const saved = { answerLength: 'short', answerChanges: [['', 'c1'], ['travel', 'c2']] };
    expect(keepAnswerLength(saved, { moves: 'wander' })).toEqual({ moves: 'wander', ...saved });
    expect(keepAnswerLength(saved, { answerLength: 'full' })).toEqual({ answerLength: 'full', answerChanges: [['travel', 'c2']] });
  });

  it('is not given to a bot that never had it: it answers as before', () => {
    expect(keepAnswerLength({ moves: 'route' }, { moves: 'wander' })).toEqual({ moves: 'wander' });
    expect(keepAnswerLength(null, {})).toEqual({});
    expect(answerSettingOf({ answerLength: 'any', answerTopics: [{ topic: '', length: 'full' }] })).toEqual({ length: null, topics: [] });
  });

  it('changes one subject without touching the rest, and everything without keeping a subject that says the same', () => {
    const start = { length: 'match' as const, topics: [] };
    const travel = changeAnswerSetting(start, { length: 'full', topic: 'Travel' });
    expect(travel).toEqual({ length: 'match', topics: [{ topic: 'Travel', length: 'full' }] });
    expect(changeAnswerSetting(travel, { length: 'short', topic: 'travel' }).topics).toEqual([{ topic: 'travel', length: 'short' }]);
    expect(changeAnswerSetting(travel, { length: 'match', topic: 'travel' })).toEqual(start);
    expect(changeAnswerSetting(travel, { length: 'short' })).toEqual({ length: 'short', topics: [{ topic: 'Travel', length: 'full' }] });
    expect(changeAnswerSetting(travel, { length: 'full' })).toEqual({ length: 'full', topics: [] });
  });

  it('keeps the rest of the config when it is written', () => {
    expect(withAnswerSetting({ moves: 'route', answerLength: 'short', answerTopics: [{ topic: 'x', length: 'full' }] }, { length: null, topics: [] })).toEqual({ moves: 'route' });
  });
});

describe('Undo after the choice was changed again on the Brick page', () => {
  const before = { length: 'match' as const, topics: [{ topic: 'travel', length: 'short' as const }] };
  // "Short" in chat: the subject said the same as everything, so it was dropped
  const made = changeAnswerSetting(before, { length: 'short' });

  it('brings back the subject the change dropped, when "Match me" is already picked again', () => {
    expect(made).toEqual({ length: 'short', topics: [] });
    expect(undoAnswerSetting({ length: 'match', topics: [] }, made, before)).toEqual({ state: 'undone', after: before });
  });

  it('keeps a later wish about that subject, and says changed for another choice', () => {
    const later = { length: 'match' as const, topics: [{ topic: 'travel', length: 'full' as const }] };
    expect(undoAnswerSetting(later, made, before)).toEqual({ state: 'undone', after: later });
    expect(undoAnswerSetting({ length: 'full', topics: [] }, made, before)).toEqual({ state: 'changed' });
    expect(undoAnswerSetting(before, made, before)).toEqual({ state: 'undone', after: before });
  });
});

describe('Undo when the list of subjects has filled up since', () => {
  const ten = Array.from({ length: 10 }, (_, n) => ({ topic: `subject ${n}`, length: 'short' as const }));
  const before = { length: 'match' as const, topics: ten };
  const made = changeAnswerSetting(before, { length: 'short' });

  it('writes nothing rather than drop a subject saved since', () => {
    const later = changeAnswerSetting(made, { length: 'full', topic: 'cooking' });
    expect(undoAnswerSetting(later, made, before)).toEqual({ state: 'changed' });
  });

  it('brings all ten back when nothing was saved since', () => {
    expect(undoAnswerSetting(made, made, before)).toEqual({ state: 'undone', after: before });
  });
});

describe('which change wrote each subject', () => {
  it('keeps any word as a subject and drops the oldest first', () => {
    let config: Record<string, unknown> = {};
    for (let n = 0; n < 20; n += 1) config = withAnswerStamps(config, [`subject ${n}`], `c${n}`);
    config = withAnswerStamps(config, ['2026'], 'year');
    config = withAnswerStamps(config, ['__proto__'], 'odd');
    const stamps = answerStampsOf(config);
    expect([stamps.get('2026'), stamps.get('__proto__'), stamps.get('subject 0'), stamps.get('subject 1'), stamps.get('subject 2')]).toEqual(['year', 'odd', undefined, undefined, 'c2']);
    // And the same after it is saved and read back
    expect(answerStampsOf(JSON.parse(JSON.stringify(config))).get('__proto__')).toBe('odd');
  });

  it('puts a subject back where it was among the others on Undo', () => {
    const topic = (name: string, length: 'short' | 'full' = 'full') => ({ topic: name, length });
    const before = { length: 'match' as const, topics: [topic('a'), topic('b'), topic('c')] };
    const made = changeAnswerSetting(before, { length: 'short', topic: 'b' });
    expect(undoAnswerSetting(made, made, before)).toEqual({ state: 'undone', after: before });
    const later = changeAnswerSetting(made, { length: 'full', topic: 'd' });
    expect(undoAnswerSetting(later, made, before)).toEqual({ state: 'undone', after: { length: 'match', topics: [...before.topics, topic('d')] } });
  });
});
