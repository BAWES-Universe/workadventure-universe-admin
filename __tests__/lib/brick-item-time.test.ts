import { firstDue, hasHours, withinHours, isTimeZone, nextDue, readCadence, repeatMinutes, snoozePlan, zonedToUtc } from '@/lib/brick-item-time';

const iso = (ms: number | Date | null) => (ms === null ? null : new Date(ms).toISOString());

describe('zonedToUtc', () => {
  it('reads the wall clock of the zone', () => {
    expect(iso(zonedToUtc(2026, 11, 12, 7, 30, 'Asia/Kuwait'))).toBe('2026-11-12T04:30:00.000Z');
    expect(iso(zonedToUtc(2026, 11, 12, 7, 30, 'UTC'))).toBe('2026-11-12T07:30:00.000Z');
  });

  it('runs a time that does not exist at the moment the clock jumps', () => {
    // Europe/London 29 Mar 2026: 01:00 GMT jumps to 02:00 BST, so 01:30 never happens
    expect(iso(zonedToUtc(2026, 3, 29, 1, 30, 'Europe/London'))).toBe('2026-03-29T01:00:00.000Z');
    // America/New_York 8 Mar 2026: 02:00 EST jumps to 03:00 EDT
    expect(iso(zonedToUtc(2026, 3, 8, 2, 30, 'America/New_York'))).toBe('2026-03-08T07:00:00.000Z');
  });

  it('runs a time that happens twice the first time', () => {
    // Europe/London 25 Oct 2026: 02:00 BST goes back to 01:00 GMT, so 01:30 happens twice
    expect(iso(zonedToUtc(2026, 10, 25, 1, 30, 'Europe/London'))).toBe('2026-10-25T00:30:00.000Z');
  });
});

describe('readCadence', () => {
  it('takes the four cadences and nothing else', () => {
    expect(readCadence({ type: 'daily', time: '07:30', days: [5, 1, 3] })).toEqual({ type: 'daily', time: '07:30', days: [1, 3, 5] });
    expect(readCadence({ type: 'every', minutes: 60 })).toEqual({ type: 'every', minutes: 60 });
    expect(readCadence({ type: 'once', at: '2026-11-12T10:00:00+03:00' })).toEqual({ type: 'once', at: '2026-11-12T07:00:00.000Z' });
    expect(readCadence({ type: 'none' })).toEqual({ type: 'none' });
    for (const bad of [null, 'daily', { type: 'cron' }, { type: 'daily', time: '7:30', days: [1] }, { type: 'daily', time: '07:30', days: [] }, { type: 'daily', time: '07:30', days: [1, 1] }, { type: 'daily', time: '07:30', days: [7] }, { type: 'every', minutes: 0 }, { type: 'every', minutes: 1.5 }, { type: 'once', at: 'soon' }]) {
      expect(readCadence(bad)).toBeNull();
    }
  });
});

describe('due times', () => {
  const kuwait = 'Asia/Kuwait';
  const workdays = { type: 'daily' as const, time: '07:30', days: [0, 1, 2, 3, 4] };

  it('finds the next workday morning, skipping the weekend', () => {
    // Thursday 12 Nov 2026, 9:00 Kuwait: the next is Sunday 15 Nov 7:30 (Sun to Thu workweek; Friday and Saturday are off)
    expect(iso(firstDue(workdays, kuwait, new Date('2026-11-12T06:00:00Z')))).toBe('2026-11-15T04:30:00.000Z');
    expect(iso(firstDue(workdays, kuwait, new Date('2026-11-12T00:00:00Z')))).toBe('2026-11-12T04:30:00.000Z');
  });

  it('never gives a moment that is already past after an outage: one catch-up, no backlog', () => {
    const due = new Date('2026-11-09T04:30:00Z');
    // Down for three days: the next one is the first still to come, not the three missed
    expect(iso(nextDue(workdays, kuwait, due, new Date('2026-11-12T06:00:00Z')))).toBe('2026-11-15T04:30:00.000Z');
    const hourly = { type: 'every' as const, minutes: 60 };
    expect(iso(nextDue(hourly, kuwait, new Date('2026-11-12T01:00:00Z'), new Date('2026-11-12T05:20:00Z')))).toBe('2026-11-12T06:00:00.000Z');
    expect(iso(nextDue(hourly, kuwait, new Date('2026-11-12T01:00:00Z'), new Date('2026-11-12T01:00:05Z')))).toBe('2026-11-12T02:00:00.000Z');
  });

  it('keeps the zone the item was set in when the clock changes', () => {
    const london = { type: 'daily' as const, time: '08:00', days: [0, 1, 2, 3, 4, 5, 6] };
    // 24 Oct 08:00 is still summer time (07:00Z); after the clocks go back 08:00 is 08:00Z
    expect(iso(firstDue(london, 'Europe/London', new Date('2026-10-24T08:00:00Z')))).toBe('2026-10-25T08:00:00.000Z');
    expect(iso(nextDue(london, 'Europe/London', new Date('2026-10-25T08:00:00Z'), new Date('2026-10-25T08:00:01Z')))).toBe('2026-10-26T08:00:00.000Z');
  });

  it('a one-off that is already past is never due', () => {
    expect(firstDue({ type: 'once', at: '2026-11-12T01:00:00.000Z' }, kuwait, new Date('2026-11-12T02:00:00Z'))).toBeNull();
    expect(nextDue({ type: 'once', at: '2026-11-12T01:00:00.000Z' }, kuwait, new Date('2026-11-12T01:00:00Z'), new Date('2026-11-12T01:00:01Z'))).toBeNull();
    expect(firstDue({ type: 'none' }, kuwait, new Date())).toBeNull();
  });
});

describe('hours a clock change skips', () => {
  const runs = (from: string, to: string, minutes: number, zone: string, after: string, count: number) => {
    const cadence = readCadence({ type: 'every', minutes, from, to })!;
    const out: (string | null)[] = [];
    let due = firstDue(cadence, zone, new Date(after));
    while (due && out.length < count) {
      out.push(iso(due));
      due = nextDue(cadence, zone, due, due);
    }
    return out;
  };

  it('never runs two closer than the step when clocks jump forward: the moved one is left out', () => {
    // 28 Mar 2027: 01:30 never happens and would run at 02:00, half an hour before the 02:30 one
    expect(runs('00:30', '03:30', 60, 'Europe/London', '2027-03-28T00:00:00Z', 4)).toEqual(['2027-03-28T00:30:00.000Z', '2027-03-28T01:30:00.000Z', '2027-03-28T02:30:00.000Z', '2027-03-28T23:30:00.000Z']);
    // Every two hours, 02:30 exists but is only one hour after 00:30
    expect(runs('00:30', '04:30', 120, 'Europe/London', '2027-03-28T00:00:00Z', 2)).toEqual(['2027-03-28T00:30:00.000Z', '2027-03-28T03:30:00.000Z']);
  });

  it('keeps them apart from one day’s hours to the next when clocks jump between the two', () => {
    // London: the 27th ends at 00:00 and the 28th starts at 03:00, two real hours later
    expect(runs('03:00', '00:00', 180, 'Europe/London', '2027-03-27T20:00:00Z', 3)).toEqual(['2027-03-27T21:00:00.000Z', '2027-03-28T00:00:00.000Z', '2027-03-28T05:00:00.000Z']);
    // Lord Howe moves half an hour: 01:45 and 02:45 are then only 30 minutes apart
    expect(runs('02:45', '01:45', 60, 'Australia/Lord_Howe', '2027-10-02T13:30:00Z', 3)).toEqual(['2027-10-02T14:15:00.000Z', '2027-10-02T15:15:00.000Z', '2027-10-02T16:45:00.000Z']);
    // Kuwait never changes
    expect(runs('03:00', '00:00', 180, 'Asia/Kuwait', '2027-03-27T17:00:00Z', 3)).toEqual(['2027-03-27T18:00:00.000Z', '2027-03-27T21:00:00.000Z', '2027-03-28T00:00:00.000Z']);
  });

  it('still runs a once-a-day window every day across a clock change', () => {
    expect(runs('08:00', '09:00', 1435, 'Europe/London', '2027-03-27T00:00:00Z', 3)).toEqual(['2027-03-27T08:00:00.000Z', '2027-03-28T07:00:00.000Z', '2027-03-29T07:00:00.000Z']);
  });

  it('runs a time that happens twice once when clocks go back', () => {
    // 31 Oct 2027: 01:30 happens twice, and runs the first time
    expect(runs('00:30', '03:30', 60, 'Europe/London', '2027-10-30T23:00:00Z', 4)).toEqual(['2027-10-30T23:30:00.000Z', '2027-10-31T00:30:00.000Z', '2027-10-31T02:30:00.000Z', '2027-10-31T03:30:00.000Z']);
  });

  it('leaves a zone whose clocks never change as it was', () => {
    expect(runs('00:30', '03:30', 60, 'Asia/Kuwait', '2027-03-27T21:00:00Z', 5)).toEqual(['2027-03-27T21:30:00.000Z', '2027-03-27T22:30:00.000Z', '2027-03-27T23:30:00.000Z', '2027-03-28T00:30:00.000Z', '2027-03-28T21:30:00.000Z']);
  });

  it('names no time outside them: the next ones are the first', () => {
    // Europe/London 28 Mar 2027: 01:00 jumps to 02:00, so 01:10 to 01:50 never happens that night
    const cadence = readCadence({ type: 'every', minutes: 20, from: '01:10', to: '01:50' })!;
    expect(iso(firstDue(cadence, 'Europe/London', new Date('2027-03-28T00:00:00Z')))).toBe('2027-03-29T00:10:00.000Z');
  });
});

describe('hours across a year of clock changes', () => {
  it('never brings two closer than the hours themselves do, and never names a time outside them', () => {
    const wrong: string[] = [];
    for (const zone of ['Europe/London', 'America/Havana', 'Australia/Lord_Howe']) {
      for (const [from, to] of [['00:00', '23:00'], ['03:00', '00:00'], ['02:45', '01:45'], ['00:30', '03:30']]) {
        for (const minutes of [60, 180]) {
          const cadence = readCadence({ type: 'every', minutes, from, to })!;
          if (cadence.type !== 'every' || !hasHours(cadence)) throw new Error('no hours');
          const closest = repeatMinutes(cadence)! * 60_000;
          // The weeks around each change are enough: nothing else moves
          for (const [first, last] of [['2027-03-01', '2027-04-15'], ['2027-09-25', '2027-11-15']]) {
            let due = firstDue(cadence, zone, new Date(`${first}T00:00:00Z`))!;
            while (due < new Date(`${last}T00:00:00Z`)) {
              const next = nextDue(cadence, zone, due, due)!;
              if (next.getTime() - due.getTime() < closest || !withinHours(cadence, zone, next)) wrong.push(`${zone} ${from}-${to} every ${minutes}: ${iso(due)} then ${iso(next)}`);
              due = next;
            }
          }
        }
      }
    }
    expect(wrong).toEqual([]);
  }, 60_000);
});

describe('isTimeZone', () => {
  it('knows real zones only', () => {
    expect(isTimeZone('Asia/Kuwait')).toBe(true);
    expect(isTimeZone('Mars/Olympus')).toBe(false);
    expect(isTimeZone('')).toBe(false);
    expect(isTimeZone(5)).toBe(false);
  });
});

describe('a moment names its own offset, and a daily time repeats at the gap its weekdays leave', () => {
  it('refuses a moment with no Z or offset, which would be read on the server clock', () => {
    expect(readCadence({ type: 'once', at: '2026-11-12T08:00:00' })).toBeNull();
    expect(readCadence({ type: 'once', at: '2026-11-12' })).toBeNull();
    expect(readCadence({ type: 'once', at: '2026-11-12T08:00:00Z' })).toEqual({ type: 'once', at: '2026-11-12T08:00:00.000Z' });
    expect(readCadence({ type: 'once', at: '2026-11-12T08:00:00+03:00' })).toEqual({ type: 'once', at: '2026-11-12T05:00:00.000Z' });
  });

  it('counts the shortest gap between the chosen weekdays, wrapping round the week', () => {
    const daily = (days: number[]) => repeatMinutes({ type: 'daily', time: '08:00', days });
    expect(daily([0, 1, 2, 3, 4, 5, 6])).toBe(1440);
    expect(daily([1, 2, 3, 4, 5])).toBe(1440);
    expect(daily([1, 3])).toBe(2 * 1440);
    expect(daily([1, 4])).toBe(3 * 1440);
    expect(daily([1])).toBe(7 * 1440);
    expect(daily([0, 6])).toBe(1440);
  });
});

describe('snoozePlan: one occurrence moves, the recurrence never does', () => {
  const at = (text: string) => new Date(text);
  const hourly = { type: 'every' as const, minutes: 60 };
  const kuwait = 'Asia/Kuwait';

  it('keeps the next regular run of an hourly task where the rule puts it: 8:00 snoozed to 8:10 is still followed by 9:00', () => {
    // 8:00 ran; the next regular one is 9:00. The tap is at 8:00 and snoozes 10 minutes.
    const plan = snoozePlan(hourly, kuwait, at('2026-11-12T09:00:00Z'), at('2026-11-12T08:00:00Z'), 10);
    expect(plan).toEqual({ nextDueAt: at('2026-11-12T08:10:00Z'), regularDueAt: at('2026-11-12T09:00:00Z'), snoozed: true });
    // The run after the snoozed one is the regular 9:00 (counting from the snoozed 8:10 would give 9:10: that is the drift this prevents)
    expect(iso(plan!.regularDueAt)).toBe('2026-11-12T09:00:00.000Z');
  });

  it('moves an occurrence that is due and not yet run: the regular one after it is the first still to come', () => {
    // 8:00 is due, unclaimed, and the tap is at 8:03
    expect(snoozePlan(hourly, kuwait, at('2026-11-12T08:00:00Z'), at('2026-11-12T08:03:00Z'), 10)).toEqual({ nextDueAt: at('2026-11-12T08:13:00Z'), regularDueAt: at('2026-11-12T09:00:00Z'), snoozed: true });
  });

  it('never doubles a run: a snooze that reaches or passes the next regular run is that regular run, nothing snoozed', () => {
    const next = at('2026-11-12T09:00:00Z');
    // Exactly at it, and past it
    expect(snoozePlan(hourly, kuwait, next, at('2026-11-12T08:00:00Z'), 60)).toEqual({ nextDueAt: next, regularDueAt: null, snoozed: false });
    expect(snoozePlan(hourly, kuwait, next, at('2026-11-12T08:00:00Z'), 90)).toEqual({ nextDueAt: next, regularDueAt: null, snoozed: false });
    // A tap late on the message, a few minutes before the next one
    expect(snoozePlan(hourly, kuwait, next, at('2026-11-12T08:55:00Z'), 10)).toEqual({ nextDueAt: next, regularDueAt: null, snoozed: false });
  });

  it('keeps a daily time of day across a clock change: the snoozed run is real minutes, the daily one stays on the wall clock', () => {
    const london = { type: 'daily' as const, time: '08:00', days: [0, 1, 2, 3, 4, 5, 6] };
    // Saturday 24 Oct 2026, 08:00 BST (07:00Z) ran; the next regular one is Sunday 08:00 GMT (08:00Z), after the clocks go back at 02:00
    const next = new Date(zonedToUtc(2026, 10, 25, 8, 0, 'Europe/London'));
    expect(iso(next)).toBe('2026-10-25T08:00:00.000Z');
    const plan = snoozePlan(london, 'Europe/London', next, at('2026-10-24T07:00:00Z'), 30);
    expect(plan).toEqual({ nextDueAt: at('2026-10-24T07:30:00Z'), regularDueAt: next, snoozed: true });
    // 8:00 on the last night itself: 90 minutes from 00:30Z crosses the change and lands at 02:00 GMT, still real minutes
    expect(snoozePlan(london, 'Europe/London', next, at('2026-10-25T00:30:00Z'), 90)).toEqual({ nextDueAt: at('2026-10-25T02:00:00Z'), regularDueAt: next, snoozed: true });
  });

  it('is not for one that does not repeat: a one-off moves itself', () => {
    expect(snoozePlan({ type: 'once', at: '2026-11-12T10:00:00.000Z' }, kuwait, null, at('2026-11-12T08:00:00Z'), 10)).toBeNull();
    expect(snoozePlan({ type: 'none' }, kuwait, null, at('2026-11-12T08:00:00Z'), 10)).toBeNull();
  });
});

describe('a repeat that keeps to hours of the day', () => {
  const day = { type: 'every' as const, minutes: 240, from: '08:00', to: '23:00' };
  const kuwait = (text: string) => new Date(`${text}+03:00`);

  it('is read only with both ends, different, on a wait shorter than a day', () => {
    expect(readCadence(day)).toEqual(day);
    expect(hasHours(day)).toBe(true);
    for (const bad of [{ type: 'every', minutes: 240, to: '23:00' }, { type: 'every', minutes: 240, from: '8:00', to: '23:00' }, { type: 'every', minutes: 240, from: '08:00', to: '08:00' }, { type: 'every', minutes: 1440, from: '08:00', to: '23:00' }]) {
      expect(readCadence(bad)).toBeNull();
    }
  });

  it('runs at the start and every step after it up to the end, on the clock of its zone, and not at night', () => {
    // Set at 10:02 PM: nothing more today
    expect(iso(firstDue(day, 'Asia/Kuwait', kuwait('2026-11-12T22:02:00')))).toBe(kuwait('2026-11-13T08:00:00').toISOString());
    const due: string[] = [];
    let at = kuwait('2026-11-13T08:00:00');
    for (let run = 0; run < 4; run++) {
      at = nextDue(day, 'Asia/Kuwait', at, at)!;
      due.push(at.toISOString());
    }
    expect(due).toEqual(['2026-11-13T12:00:00', '2026-11-13T16:00:00', '2026-11-13T20:00:00', '2026-11-14T08:00:00'].map((one) => kuwait(one).toISOString()));
    // After an outage, only the next one still to come
    expect(iso(nextDue(day, 'Asia/Kuwait', kuwait('2026-11-13T12:00:00'), kuwait('2026-11-15T02:00:00')))).toBe(kuwait('2026-11-15T08:00:00').toISOString());
  });

  it('runs over midnight when the start is after the end', () => {
    const night = { type: 'every' as const, minutes: 120, from: '22:00', to: '03:00' };
    expect(iso(firstDue(night, 'Asia/Kuwait', kuwait('2026-11-12T23:00:00')))).toBe(kuwait('2026-11-13T00:00:00').toISOString());
    expect(iso(nextDue(night, 'Asia/Kuwait', kuwait('2026-11-13T02:00:00'), kuwait('2026-11-13T02:00:00')))).toBe(kuwait('2026-11-13T22:00:00').toISOString());
    expect(withinHours(night, 'Asia/Kuwait', kuwait('2026-11-13T01:00:00'))).toBe(true);
    expect(withinHours(night, 'Asia/Kuwait', kuwait('2026-11-13T12:00:00'))).toBe(false);
  });

  it.each([
    ['Asia/Kuwait', '08:00', '12:00', '2026-11-12T09:00:00Z'],
    ['Asia/Kuwait', '22:00', '02:00', '2026-11-12T23:00:00Z'],
    ['Europe/London', '23:00', '02:00', '2026-03-29T01:00:00Z'],
    ['Europe/London', '23:00', '01:30', '2026-10-25T00:30:00Z'],
  ])('includes the closing instant only once in %s from %s to %s', (zone, from, to, end) => {
    const hours = { ...day, from, to };
    const close = Date.parse(end);
    expect(withinHours(hours, zone, new Date(close))).toBe(true);
    expect(withinHours(hours, zone, new Date(close + 1))).toBe(false);
    expect(withinHours(hours, zone, new Date(close + 60_000))).toBe(false);
  });

  it('does not reopen during the repeated hour after closing on the first occurrence', () => {
    expect(withinHours({ ...day, from: '23:00', to: '01:30' }, 'Europe/London', new Date('2026-10-25T01:15:00Z'))).toBe(false);
  });

  it('keeps the wall clock across a clock change', () => {
    // London goes forward on 29 Mar 2026
    expect(iso(nextDue(day, 'Europe/London', new Date('2026-03-28T20:00:00Z'), new Date('2026-03-28T20:00:00Z')))).toBe('2026-03-29T07:00:00.000Z');
  });

  it('counts the shortest gap, also the one round to the next day', () => {
    expect(repeatMinutes(day)).toBe(240);
    expect(repeatMinutes({ type: 'every', minutes: 600, from: '00:00', to: '23:00' })).toBe(240);
    expect(repeatMinutes({ type: 'every', minutes: 600, from: '09:00', to: '12:00' })).toBe(1440);
  });
});
