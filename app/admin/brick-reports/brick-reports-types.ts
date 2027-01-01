/** The types the Brick reports screens read, from the library that answers them. Types only, so no server code reaches the browser. */
export type { Inbox, ProblemDetail, ProblemRow, ReportArea, ReportKind, ReportState, ReportTab, FixKind } from '@/lib/brick-reports';
export type { Fact, Level } from '@/lib/report-level';

/** The ways a problem is closed, as the Closed list filters them. */
export type CloseWay = 'fixed' | 'ignored' | 'not_planned' | 'not_a_problem' | 'same_as' | 'quiet';
