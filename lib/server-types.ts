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
  | 'stopped'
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
}

export type BackupState = 'ok' | 'failed' | 'late';

export interface BackupCard {
  /** The name the backup job was given: small letters, digits and dashes. */
  source: string;
  state: BackupState;
  problem: BackupProblem | null;
  /** When it last ran, well or not. */
  lastTryAt: string | null;
  /** Failed, and the job has been heard from recently enough to be trying again. */
  retrying: boolean;
  lastGoodAt: string | null;
  items: BackupItemView[];
}

export type ServiceName = 'game' | 'rooms' | 'maps';
/** `unchecked`: Orbit was not told where it is. */
export type ServiceState = 'answering' | 'down' | 'unchecked';

export interface ServerView {
  backups: BackupCard[];
  settings: { hourUtc: number; keepDaily: number; keepWeekly: number; keepMonthly: number };
  ranges: Record<'hourUtc' | 'keepDaily' | 'keepWeekly' | 'keepMonthly', [number, number]>;
  working: { service: ServiceName; state: ServiceState }[];
  databaseBytes: number | null;
  version: string;
}
