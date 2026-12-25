import { answerSettingOf, changeAnswerSetting, startMatchingAnswers, withAnswerSetting } from '@/lib/bot-answer-length';
import { keepAnswerLength } from '@/lib/bot-config-helpers';

describe('how much a Brick says', () => {
  it('starts with "Match me" for a new bot, and keeps what the caller says', () => {
    expect(startMatchingAnswers({ moves: 'route' })).toEqual({ moves: 'route', answerLength: 'match' });
    expect(startMatchingAnswers({ answerLength: 'full' })).toEqual({ answerLength: 'full' });
  });

  it('is kept by a save that replaces the whole config without it', () => {
    const topics = [{ topic: 'travel', length: 'full' }];
    expect(keepAnswerLength({ answerLength: 'short', answerTopics: topics }, { moves: 'wander' })).toEqual({ moves: 'wander', answerLength: 'short', answerTopics: topics });
    expect(keepAnswerLength({ answerLength: 'short' }, { answerLength: 'full' })).toEqual({ answerLength: 'full' });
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
