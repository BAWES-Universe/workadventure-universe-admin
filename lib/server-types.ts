/**
 * The shapes the Server page reads, shared by the server (lib/backup-view.ts, lib/server-status.ts) and the screens. A backup's error
 * text never travels: it is mapped to one of these fixed codes, and the words are made on the screen.
 */
export type BackupProblemCode =
  | 'database_unreachable'
  | 'store_unreachable'
  | 'unreachable'
  | 'no_room'
  | 'password'
  | 'restore_test'
  | 'not_copied'
  | 'copies_check'
  | 'old_copies'
  | 'deletion_list'
  | 'sign_in'
  | 'no_permission'
  | 'timed_out'
  | 'version'
  | 'busy'
  | 'stepped_aside'
  /** Nothing from the job since a hold was accepted. */
  | 'silent'
  | 'cannot_open'
  /** Far less than before: the older copies are kept until it recovers or is accepted. */
  | 'held'
  | 'stopped'
  /** The job will not run until its working space has a disk of its own. */
  | 'no_work_disk'
  /** Late: nothing good for two days, nothing good ever, or the hourly list went quiet. */
  | 'quiet'
  | 'never'
  | 'list_quiet';

export interface BackupProblem {
  code: BackupProblemCode;
  /** The copied thing it happened to, when it was one. */
  item: { name: string; database: boolean } | null;
  /** How long it has been quiet. */
  days?: number;
  hours?: number;
  /** Held: how many there were at the last good copy, and how many now. */
  before?: number;
  now?: number;
  unit?: 'rows' | 'files' | 'keys';
}

export interface BackupItemView {
  name: string;
  database: boolean;
  ok: boolean;
  bytes: number | null;
  files: number | null;
  restored: boolean;
  /** Stored, but the restore test failed. */
  restoreFailed: boolean;
  held: boolean;
}

/** `held`: nothing failed, but something suddenly has far less than before. */
export type BackupState = 'ok' | 'failed' | 'held' | 'late';

/** One thing whose copy is held, with how much there was and is. */
export interface HeldThing {
  name: string;
  database: boolean;
  before?: number;
  now?: number;
  unit?: 'rows' | 'files' | 'keys';
}

export interface BackupCard {
  /** The name the backup job was given: small letters, digits and dashes. */
  source: string;
  state: BackupState;
  problem: BackupProblem | null;
  /** When it last ran, well or not. */
  lastTryAt: string | null;
  /** Failed, and the job has been heard from recently, so it is still trying. */
  retrying: boolean;
  lastGoodAt: string | null;
  items: BackupItemView[];
  held: HeldThing[];
  /** Everything held here was accepted since it was reported: it clears at the next nightly backup. */
  accepted: boolean;
  /** When the newest thing held here was taken. Accepting covers up to here, and nothing taken after. */
  heldAt: string | null;
}

export type ServiceName = 'game' | 'rooms' | 'maps';
/** `unchecked`: Orbit was not told where it is. */
export type ServiceState = 'answering' | 'down' | 'unchecked';

export type BackupValue = 'hourUtc' | 'keepDaily' | 'keepWeekly' | 'keepMonthly' | 'dropPercent' | 'minimumDays' | 'commandMinutes';

export interface ServerView {
  backups: BackupCard[];
  settings: Record<BackupValue, number>;
  ranges: Record<BackupValue, [number, number]>;
  working: { service: ServiceName; state: ServiceState }[];
  databaseBytes: number | null;
  version: string;
}
