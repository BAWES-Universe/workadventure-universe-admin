import { startWithShortAnswers } from '@/lib/bot-answer-length-default';
import { keepAnswerLength } from '@/lib/bot-config-helpers';

describe('"Answer length", a setting of a Brick', () => {
  it('starts short for a new bot, and keeps what the caller says', () => {
    expect(startWithShortAnswers({ moves: 'route' })).toEqual({ moves: 'route', answerLength: 'short' });
    expect(startWithShortAnswers({ answerLength: 'any' })).toEqual({ answerLength: 'any' });
  });

  it('is kept by a save that replaces the whole config without it', () => {
    expect(keepAnswerLength({ answerLength: 'short' }, { moves: 'wander' })).toEqual({ moves: 'wander', answerLength: 'short' });
    expect(keepAnswerLength({ answerLength: 'short' }, { answerLength: 'any' })).toEqual({ answerLength: 'any' });
  });

  it('is not given to a bot that never had it: it answers as before', () => {
    expect(keepAnswerLength({ moves: 'route' }, { moves: 'wander' })).toEqual({ moves: 'wander' });
    expect(keepAnswerLength(null, {})).toEqual({});
  });
});
