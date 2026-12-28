/**
 * Brick reports (mock "Brick reports inbox"): the cleaning every note goes through, how alike two titles read, and the priority with its
 * reasons. No database needed.
 */
import { reportHeadline, reportSentence } from '@/lib/report-words';
import { OPERATION_PATTERN, REPORT_AREAS, REPORT_FAILURES, TEXT_MAX, TITLE_MAX, cleanReportText, priorityOf, reportTitle } from '@/lib/brick-reports';
import { AREA_WORDS } from '@/app/admin/brick-reports/brick-reports-words';
import { versionAtLeast } from '@/lib/report-codes';

describe('cleaning a note', () => {
  it.each([
    ['an email', 'Could not mail sara.k+test@example.co.uk today', 'Could not mail today'],
    ['a link', 'The page https://booking.example.com/a?b=1 did not open', 'The page did not open'],
    ['a link with www', 'Opened www.example.org/path fine', 'Opened fine'],
    ['a bare web address', 'Checked bawes.net/about and shop.example.io', 'Checked and'],
    ['a web address in another script', 'Checked пример.com and example.рф and мой-сайт.рф/путь today', 'Checked and and today'],
    ['a web address in Chinese', 'Open 例子.中国 now', 'Open now'],
    ['an email written with marks', 'Could not mail sam@example.\u092d\u093e\u0930\u0924 today', 'Could not mail today'],
    ['an email whose name carries marks', 'Could not mail \u0938\u0941\u0928\u093f\u0932@\u0926\u0941\u0928\u093f\u092f\u093e.example today', 'Could not mail today'],
    ['a web address written with marks', 'Opened \u0926\u0941\u0928\u093f\u092f\u093e.\u092d\u093e\u0930\u0924 today', 'Opened today'],
    ['an @name written with marks', 'Asked @\u0938\u0941\u0928\u093f\u0932 today', 'Asked today'],
    ['a web address whose ending carries many marks', `Opened example.com${'\u093e'.repeat(30)} today`, 'Opened today'],
    ['two email addresses run together', 'Mail sara@example.com_omar@example.org now', 'Mail now'],
    ['a web address with a line beside it', 'Opened _example.com_ and example.org- today', 'Opened _ _ and - today'],
    ['an @name right after a marked word', '\u0938\u0947@sara \u0928\u0947 \u0915\u0939\u093e', '\u0938\u0947 \u0928\u0947 \u0915\u0939\u093e'],
    ['a date with slashes', 'Born 25/12/1990, then 1990/12/25 and 3/4/90; step 2 of 3', 'Born, then and; step 2 of 3'],
    ['an @name', 'Asked @khalid_b about it, and @sara.', 'Asked about it, and.'],
    ['@names written one against the other', 'Asked @sara@anna@omar today', 'Asked today'],
    ['the same after a marked letter', 'Asked @\u0938\u0941@sara@anna today', 'Asked today'],
    ['a phone number', 'Called +965 5555-1234 twice', 'Called twice'],
    ['a phone number in brackets', 'Ring (02) 9876 5432 please', 'Ring please'],
    ['a long number', 'Booking 99881234 failed', 'Booking failed'],
  ])('takes out %s', (_what, raw, clean) => {
    expect(cleanReportText(raw, TEXT_MAX)).toBe(clean);
  });

  it.each([
    ['a Kuwait phone number in Arabic digits', 'Call ٩٦٥٥١٢٣٤٥٦٧ now', 'Call now'],
    ['a phone number in Persian digits', 'Call ۹۶۵۵۱۲۳۴ now', 'Call now'],
    ['digits with invisible spaces between them', 'Call 9\u200b6\u200b5\u200b5\u200b1\u200b2\u200b3\u200b4 now', 'Call now'],
    ['an address with any ending', 'Tried booking.travel, acme.it and shop.nl', 'Tried, and'],
    ['an address written around a filter', 'Opened example[.]com and example (dot) org', 'Opened and'],
    ['a written-around or other scheme', 'Went to hxxps://evil.example/x and ftp://files.example', 'Went to and'],
    ['an address with no //', 'Asked mailto:sara and matrix:u/alice', 'Asked and'],
    ['keys and ids', 'Keys sk-ant-api03-AbCdEf123456789 ghp_aB3dE5gH7jK9mN1pQ3 AKIAIOSFODNN7EXAMPLE and dc5c54f8-7cde-4394-bdb3-164967b18efe', 'Keys and'],
    ['a full date, which can be a birth date', 'Born 1990-04-12 and 12.04.1990', 'Born and'],
    ['endings that are web addresses as often as files', 'Ran on shop.example.ai and libfoo.so', 'Ran on and'],
  ])('takes out %s', (_what, raw, clean) => {
    expect(cleanReportText(raw, TEXT_MAX)).toBe(clean);
  });

  it('keeps file names with a common file ending, and short versions', () => {
    expect(cleanReportText('Opened index.html, run.sh and README.md, e.g. in Node.js 0.5.1', TEXT_MAX)).toBe('Opened index.html, run.sh and README.md, e.g. in Node.js 0.5.1');
  });

  it('keeps ordinary words, short numbers, years and versions', () => {
    expect(cleanReportText('Replies take over 1 minute since 2026, in version 0.5.1 of Node.js', TEXT_MAX)).toBe('Replies take over 1 minute since 2026, in version 0.5.1 of Node.js');
  });

  it('folds spaces and control characters, and cuts to the limit in whole characters', () => {
    expect(cleanReportText('  a\n\tb   c ', TEXT_MAX)).toBe('a b c');
    expect(cleanReportText('x'.repeat(200), TITLE_MAX)).toHaveLength(TITLE_MAX);
    expect(Array.from(cleanReportText('😀'.repeat(100), TITLE_MAX))).toHaveLength(TITLE_MAX);
  });

  it('anything that is not text is empty', () => {
    expect(cleanReportText(undefined, TEXT_MAX)).toBe('');
    expect(cleanReportText(42, TEXT_MAX)).toBe('');
  });
});

describe('a note’s title', () => {
  it('is built from fixed words only: how it failed, then what ran in plain words, never a tool name', () => {
    expect(reportTitle({ area: 'apps', operation: 'app:gmail', failure: 'signed_out' }, new Map([['gmail', 'Gmail']]))).toBe('Signed out: Gmail App');
    expect(reportTitle({ area: 'pages', operation: 'none', failure: 'missing_ability' })).toBe('Can’t do it yet: Pages');
    expect(reportTitle({ area: 'apps', operation: 'app', failure: 'timed_out' })).toBe('Timed out: an App');
    expect(reportTitle({ area: 'computer', operation: 'run_command', failure: 'failed' })).toBe('Failed: Computer');
    expect(reportTitle({ area: 'pages', operation: 'make_artifact', failure: 'failed' })).toBe('Failed: Pages');
    expect(reportTitle({ area: 'chat', operation: 'none', failure: 'corrected' })).toBe('Corrected or unhappy: Chat');
  });

  it('a check that told the same thing again is "Repeated an alert", its area is "Checks and goals" (mock "tell once", frame 6)', () => {
    expect(REPORT_AREAS).toContain('tasks');
    expect(REPORT_FAILURES).toContain('repeated');
    expect(AREA_WORDS.tasks).toBe('Checks and goals');
    expect(reportTitle({ area: 'tasks', operation: 'none', failure: 'repeated' })).toBe('Repeated an alert');
    // Whatever ran, the title is fixed words: no tool name, no App name
    expect(reportTitle({ area: 'tasks', operation: 'app:gmail', failure: 'repeated' }, new Map([['gmail', 'Gmail']]))).toBe('Repeated an alert');
    // An ordinary failure in this area reads like any other
    expect(reportTitle({ area: 'tasks', operation: 'none', failure: 'failed' })).toBe('Failed: Checks and goals');
  });

  it('never longer than a title can be', () => {
    expect(reportTitle({ area: 'apps', operation: 'app:x', failure: 'no_result' }, new Map([['x', 'y'.repeat(200)]])).length).toBeLessThanOrEqual(TITLE_MAX);
  });

  it('what ran is a tool name, an App key, app or none: never a sentence', () => {
    for (const ok of ['none', 'app', 'app:gmail', 'app:google-calendar', 'make_artifact', 'run_command', `app:${'k'.repeat(60)}`]) expect(OPERATION_PATTERN.test(ok)).toBe(true);
    for (const bad of ['', 'Cannot open Blue Plover binder', 'app:', 'app:Gmail Inbox', 'x', 'drop table', 'a'.repeat(61), 'app:a b', `app:${'k'.repeat(61)}`]) expect(OPERATION_PATTERN.test(bad)).toBe(false);
  });
});

describe('priority', () => {
  it('3 a Brick, 2 a person, 5 if it stopped the work, 3 if rising, 6 if it came back, with the reasons', () => {
    expect(priorityOf({ bricks: 9, people: 14, stoppedWork: true, thisWeek: 15, lastWeek: 7, cameBack: false })).toEqual({
      score: 63,
      level: 'high',
      rising: true,
      reasons: [
        { label: 'Stopped the work', points: 5 },
        { label: '9 Bricks', points: 27 },
        { label: '14 people', points: 28 },
        { label: '15 this week, 7 last week', points: 3 },
      ],
    });
    expect(priorityOf({ bricks: 1, people: 1, stoppedWork: false, thisWeek: 1, lastWeek: 0, cameBack: true })).toMatchObject({
      score: 11,
      level: 'low',
      rising: false,
      reasons: [
        { label: '1 Brick', points: 3 },
        { label: '1 person', points: 2 },
        { label: 'Came back after a fix', points: 6 },
      ],
    });
  });

  it('is rising only when this week has half again more than a week that had some', () => {
    expect(priorityOf({ bricks: 1, people: 0, stoppedWork: false, thisWeek: 5, lastWeek: 0, cameBack: false }).rising).toBe(false);
    expect(priorityOf({ bricks: 1, people: 0, stoppedWork: false, thisWeek: 3, lastWeek: 2, cameBack: false }).rising).toBe(true);
    expect(priorityOf({ bricks: 1, people: 0, stoppedWork: false, thisWeek: 2, lastWeek: 2, cameBack: false }).rising).toBe(false);
  });

  it('medium from 12 points, high from 25', () => {
    expect(priorityOf({ bricks: 2, people: 0, stoppedWork: false, thisWeek: 0, lastWeek: 0, cameBack: false }).level).toBe('low');
    expect(priorityOf({ bricks: 4, people: 0, stoppedWork: false, thisWeek: 0, lastWeek: 0, cameBack: false }).level).toBe('medium');
    expect(priorityOf({ bricks: 5, people: 5, stoppedWork: false, thisWeek: 0, lastWeek: 0, cameBack: false }).level).toBe('high');
  });

  it('counts Bricks of one owner once and guests at most 2, so one person never makes a problem High alone', () => {
    const one = priorityOf({ bricks: 9, owners: 1, people: 9, guests: 9, stoppedWork: true, thisWeek: 9, lastWeek: 0, cameBack: false });
    expect(one.reasons).toEqual([
      { label: 'Stopped the work', points: 5 },
      { label: '9 Bricks', points: 3 },
      { label: '9 people', points: 2 },
    ]);
    expect(one.level).toBe('low');
    expect(priorityOf({ bricks: 4, owners: 3, people: 4, guests: 1, stoppedWork: false, thisWeek: 0, lastWeek: 0, cameBack: false }).reasons).toEqual([
      { label: '4 Bricks', points: 9 },
      { label: '4 people', points: 7 },
    ]);
  });
});

describe('a fix is live once the running release is its release or a later one', () => {
  it('compares major, minor and patch as numbers, with or without the v', () => {
    expect(versionAtLeast('v1.44.4', 'v1.44.4')).toBe(true);
    expect(versionAtLeast('v1.44.5', 'v1.44.4')).toBe(true);
    expect(versionAtLeast('v1.45.0', 'v1.44.9')).toBe(true);
    expect(versionAtLeast('v2.0.0', 'v1.99.99')).toBe(true);
    expect(versionAtLeast('1.44.10', 'v1.44.9')).toBe(true);
    expect(versionAtLeast('v1.44.3', 'v1.44.4')).toBe(false);
    expect(versionAtLeast('v1.43.99', 'v1.44.0')).toBe(false);
    expect(versionAtLeast('v1.9.0', 'v1.10.0')).toBe(false);
  });
});

describe('report sentences', () => {
  it('say who did what, for any way a step can fail', () => {
    const words = { code: 'unknown', area: 'apps', appName: 'Gmail' };
    expect(reportSentence({ ...words, tool: 'app', failure: 'idea' })).toBe('While using Gmail, the Brick had an idea.');
    // An App's name is put in as it is written, whatever signs it holds
    expect(reportSentence({ ...words, code: 'app_http_400', tool: 'app', failure: 'failed', appName: 'Price $$ $&' })).toContain('Price $$ $&');
    expect(reportSentence({ ...words, tool: 'app', failure: 'corrected' })).toBe('While using Gmail, the person corrected the Brick.');
    expect(reportSentence({ ...words, tool: 'read_page', failure: 'timed_out' })).toBe('Reading a web page took too long.');
    expect(reportSentence({ ...words, tool: 'read_page', failure: 'timed_out' }, true)).toBe('استغرقت خطوة قراءة صفحة ويب وقتًا أطول من اللازم.');
    // An App with no public name has its capital only at the start of a line
    expect(reportHeadline({ ...words, code: 'app_failed', tool: 'app', failure: 'failed', appName: null })).toBe('A step using an App failed');
    expect(reportHeadline({ ...words, code: 'app_http_400', tool: 'app', failure: 'failed', appName: null })).toBe('An App rejected the request');
  });
});

