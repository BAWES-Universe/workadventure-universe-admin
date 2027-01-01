'use client';

import { ChevronRight, ExternalLink, KeyRound, Loader2, LogIn, TestTube, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog';
import { cn } from '@/lib/utils';
import { appStatus, tokenRanOutAt, type AppStatus, type AppStatusKind, type CardTestResult } from '@/lib/mcp/app-status';
import { GOOGLE_KEY_HEADER, isGoogleApi } from '@/lib/mcp/key-header';
import type { AppCardWords } from './app-card-words';

export interface McpServer {
  id: string;
  botId: string;
  name: string;
  serverUrl: string;
  authType: string;
  oauthConnected?: boolean;
  /** True when refreshing is impossible and only a human re-authorization can fix it. */
  oauthReconnectRequired?: boolean;
  oauthReconnectReason?: string | null;
  /** Access-token expiry (ISO). Absent for non-OAuth and for configs predating expiry capture. */
  oauthExpiresAt?: string | null;
  enabled: boolean;
  headers?: Record<string, string> | null;
  /** Sent with the list, also where `headers` itself is not shown. */
  hasHeaders?: boolean;
  headerStandsIn?: boolean;
  /** The header an API key is sent under */
  keyHeader?: string;
  /** Set for an app lent to this Brick: its key is changed on the app's own page */
  connectionId?: string | null;
  /** Lent by someone else: the person looking cannot sign it in again or change it */
  borrowed?: boolean;
  testRevision?: string;
  lastTestedAt?: string | null;
  lastTestResult?: CardTestResult | null;
  /** What the bot server saw when it really used the server (game #1819) */
  signInLostAt?: string | null;
  noAnswerAt?: string | null;
  reconnectedAt?: string | null;
  lastWorkedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

/** A key or token a person typed, on the Brick's own app: it can be replaced here. */
export const hasOwnKey = (server: McpServer) => (server.authType === 'api-key' || server.authType === 'bearer') && !server.connectionId;

/** The time today; the day too when it was not today. */
export function when(iso: string, arabic: boolean, now = new Date()): string {
  const date = new Date(iso);
  const locale = arabic ? 'ar' : [];
  const time = date.toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit' });
  return date.toDateString() === now.toDateString() ? time : `${date.toLocaleDateString(locale, { day: 'numeric', month: 'short' })}, ${time}`;
}

const TONE: Record<AppStatusKind, 'green' | 'red' | 'amber' | 'quiet'> = {
  working: 'green',
  refused: 'red',
  'signin-expired': 'red',
  failed: 'red',
  'not-answering': 'amber',
  'signin-needed': 'amber',
  'not-signed-in': 'amber',
  unchecked: 'amber',
  'signed-in': 'quiet',
  'not-tested': 'quiet',
  off: 'quiet',
};
const PILL = {
  green: ['border-green-600/40 bg-green-500/10 text-green-700 dark:text-green-300', 'bg-green-500'],
  red: ['border-red-600/45 bg-red-500/10 text-red-700 dark:text-red-300', 'bg-red-500'],
  amber: ['border-amber-600/45 bg-amber-500/10 text-amber-700 dark:text-amber-300', 'bg-amber-500'],
  quiet: ['border-border bg-muted/50 text-muted-foreground', 'bg-muted-foreground'],
} as const;
/** The states that began at a moment worth saying */
const SINCE = new Set<AppStatusKind>(['refused', 'signin-expired', 'not-answering']);

/** Whether extra headers are saved: said by the list also where the headers themselves are not shown. */
const sendsHeaders = (server: McpServer) => server.hasHeaders ?? Object.keys(server.headers ?? {}).length > 0;

/** What a refusal turned away is an extra header: nothing else is sent to sign in, or one goes in the key's place. */
const refusesHeader = (server: McpServer) => server.authType === 'none' || !!server.headerStandsIn;

/** The states only whoever manages a lent App can put right */
const NEEDS_OWNER = new Set<AppStatusKind>(['refused', 'signin-expired', 'signin-needed', 'not-signed-in']);

function line(server: McpServer, status: AppStatus, words: AppCardWords, arabic: boolean): string {
  const name = server.name;
  // Someone else's App has no Test here, so no line asks for one
  if (server.borrowed && (status.kind === 'not-tested' || (status.kind === 'unchecked' && !status.tested))) return '';
  if (server.borrowed && NEEDS_OWNER.has(status.kind)) {
    return status.kind === 'refused' && refusesHeader(server) ? words.borrowedHeader(name) : words.borrowedReconnect(name);
  }
  switch (status.kind) {
    case 'off':
      return words.offLine;
    case 'working':
      // The saved key or sign-in was never sent, so nothing is said of it
      if (server.headerStandsIn) return '';
      if (server.authType === 'none' && !sendsHeaders(server)) return words.answersNoKey(name);
      if (!status.at) return words.answersNoKey(name);
      return server.authType === 'oauth' ? words.signInAccepted(name, when(status.at, arabic)) : words.keyAccepted(name, when(status.at, arabic));
    case 'refused':
      // With no sign-in set there is no key to replace: only the extra headers were sent
      if (refusesHeader(server)) return server.connectionId ? words.refusedExtraShared(name) : words.refusedExtra(name);
      return server.connectionId ? words.refusedShared(name) : words.refused(name);
    case 'signin-expired':
      return words.expired(name);
    case 'signin-needed':
      return server.connectionId ? words.needsSignInShared(name) : words.needsSignIn(name);
    case 'not-signed-in':
      return words.notSignedIn(name);
    case 'signed-in':
      return words.signedIn(name);
    case 'unchecked':
      if (server.headerStandsIn) return status.tested ? '' : words.pressTest;
      return status.tested ? words.cantTell(name) : words.pressTestKey;
    case 'not-answering':
      return words.notAnswering(name);
    case 'failed':
      return words.failed(name);
    case 'not-tested':
      return words.pressTest;
  }
}

/** A sentence with each header name kept on one line, reading left to right inside Arabic too. */
function keepWhole(sentence: string, names: string[]) {
  const escaped = names.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return sentence.split(new RegExp(`(${escaped.join('|')})`)).map((part, index) =>
    index % 2 ? (
      <span key={index} dir="ltr" className="whitespace-nowrap text-foreground">
        {part}
      </span>
    ) : (
      part
    ),
  );
}

function Fold({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <details className="group min-w-0">
      <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 text-sm text-muted-foreground hover:text-foreground [&::-webkit-details-marker]:hidden">
        <ChevronRight className="h-4 w-4 shrink-0 transition-transform group-open:rotate-90 rtl:rotate-180 rtl:group-open:rotate-90" aria-hidden="true" />
        {title}
      </summary>
      <div className="min-w-0 pb-2 ps-6 text-sm text-muted-foreground">{children}</div>
    </details>
  );
}

export function AppCard({
  server,
  words,
  arabic,
  testing,
  testBroke,
  signingIn,
  onTest,
  onToggle,
  onDelete,
  onReplaceKey,
  onSignIn,
}: {
  server: McpServer;
  words: AppCardWords;
  arabic: boolean;
  testing: boolean;
  testBroke: boolean;
  signingIn: boolean;
  onTest: () => void;
  onToggle: () => void;
  onDelete: () => void;
  onReplaceKey: () => void;
  onSignIn: () => void;
}) {
  const status = appStatus({ ...server, hasHeaders: sendsHeaders(server) });
  const [pill, dot] = PILL[TONE[status.kind]];
  const ranOut = tokenRanOutAt(server);
  const test = server.lastTestResult;
  const ownKey = hasOwnKey(server);
  const refused = status.kind === 'refused';
  // Also under another status: an app that did not answer can be signed out too, and only signing in again mends that
  const needsSignIn = server.authType === 'oauth' && !server.borrowed && !(refused && server.headerStandsIn) && (status.kind === 'signin-expired' || status.kind === 'not-signed-in' || server.oauthConnected === false);
  const header = server.keyHeader;
  const said = test && !test.success ? test.errorBody || test.error : null;
  const names = test?.toolNames ?? [];
  const statusLine = line(server, status, words, arabic);

  return (
    <article dir={arabic ? 'rtl' : undefined} lang={arabic ? 'ar' : undefined} className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-4 rounded-2xl border bg-card p-4 sm:p-5" data-testid="app-card">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 space-y-1.5">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <h3 className="orbit-display text-lg font-semibold [overflow-wrap:anywhere]">
              <bdi>{server.name}</bdi>
            </h3>
            <span className={cn('inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border px-2.5 py-1 text-[13px] font-semibold', pill)} data-testid="app-status">
              <i className={cn('h-2 w-2 rounded-full', dot)} aria-hidden="true" />
              {status.kind === 'refused' && refusesHeader(server) ? words.extraRejected : words.status[status.kind]}
              {SINCE.has(status.kind) && status.at ? ` · ${when(status.at, arabic)}` : ''}
            </span>
          </div>
          {server.serverUrl && (
            <a
              href={server.serverUrl}
              target="_blank"
              rel="noopener noreferrer"
              dir="ltr"
              className="inline-flex max-w-full items-center gap-1 text-sm text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
            >
              <span className="truncate">{server.serverUrl}</span>
              <ExternalLink className="h-3 w-3 shrink-0" aria-hidden="true" />
            </a>
          )}
        </div>
        <label className="flex min-h-11 shrink-0 items-center gap-2 text-sm">
          <Switch dir="ltr" aria-label={words.switchLabel(server.name)} checked={server.enabled} onCheckedChange={onToggle} />
          {server.enabled ? words.on : words.off}
        </label>
      </div>

      {statusLine && (
        <p className="max-w-2xl text-[15px] leading-relaxed" data-testid="app-status-line">
          {statusLine}
        </p>
      )}
      {ranOut && <p className="-mt-2 text-sm text-muted-foreground">{words.tokenRanOut(server.name)}</p>}
      {status.kind === 'failed' && test?.error && <p className="-mt-2 text-sm text-muted-foreground [overflow-wrap:anywhere]">{test.error}</p>}
      {server.authType === 'oauth' && server.oauthReconnectRequired && server.oauthReconnectReason && (
        <p className="-mt-2 text-sm text-amber-700 dark:text-amber-300">{server.oauthReconnectReason}</p>
      )}

      {needsSignIn && (
        <div>
          <Button className="h-11 px-5 max-sm:w-full" onClick={onSignIn} disabled={signingIn}>
            {signingIn ? <Loader2 className="animate-spin" aria-hidden="true" /> : <LogIn aria-hidden="true" />}
            {status.kind === 'signin-expired' || server.oauthReconnectRequired ? words.reconnect : words.connect}
          </Button>
        </div>
      )}

      {refused && ownKey && !server.headerStandsIn && (
        <>
          <div>
            <Button className="h-11 px-5 max-sm:w-full" onClick={onReplaceKey}>
              <KeyRound aria-hidden="true" /> {words.replaceKey}
            </Button>
          </div>
          <div className="max-w-2xl rounded-xl border bg-background/50 px-4 pb-1 pt-3.5" data-testid="app-what-to-check">
            <p className="text-sm font-semibold">{words.whatToCheck}</p>
            <ol className="mt-2 grid gap-2 text-sm leading-relaxed text-muted-foreground">
              <li className="flex gap-2.5">
                <b className="w-3 shrink-0 text-foreground" aria-hidden="true">1</b>
                <span>
                  <b className="font-semibold text-foreground">{words.checkKey}</b> {words.checkKeyHow}
                </span>
              </li>
              {server.authType === 'api-key' && header && (
                <li className="flex gap-2.5">
                  <b className="w-3 shrink-0 text-foreground" aria-hidden="true">2</b>
                  <span>
                    <b className="font-semibold text-foreground">{words.checkHeader}</b>{' '}
                    {keepWhole(
                      isGoogleApi(server.serverUrl) && header.toLowerCase() !== GOOGLE_KEY_HEADER.toLowerCase()
                        ? words.googleLooksFor(GOOGLE_KEY_HEADER, header)
                        : words.headerSetTo(header),
                      [GOOGLE_KEY_HEADER, header],
                    )}
                  </span>
                </li>
              )}
            </ol>
            {said ? (
              <div className="mt-2 border-t">
                <Fold title={words.appSaid}>
                  <pre dir="ltr" className="whitespace-pre-wrap font-mono text-xs [overflow-wrap:anywhere]">
                    {said}
                  </pre>
                </Fold>
              </div>
            ) : (
              <div className="pb-2.5" />
            )}
          </div>
        </>
      )}

      {names.length > 0 && (
        <div className="-my-2 min-w-0">
          <Fold title={words.things(test?.toolCount ?? names.length, !!test?.incomplete)}>
            <span dir="ltr" className="block [overflow-wrap:anywhere]">
              {names.join(', ')}
            </span>
          </Fold>
        </div>
      )}

      {testBroke && (
        <p role="alert" className="text-sm text-red-600 dark:text-red-400">
          {words.testBroke}
        </p>
      )}

      <div className="flex flex-wrap items-center gap-2 border-t pt-4">
        {!server.borrowed && (
          <Button variant="outline" className="h-11" onClick={onTest} disabled={testing}>
            {testing ? <Loader2 className="animate-spin" aria-hidden="true" /> : <TestTube aria-hidden="true" />}
            {testing ? words.testing : words.test}
          </Button>
        )}
        {ownKey && !refused && (
          <Button variant="outline" className="h-11" onClick={onReplaceKey}>
            <KeyRound aria-hidden="true" /> {words.replaceKey}
          </Button>
        )}
        <AlertDialog>
          <AlertDialogTrigger asChild>
            <Button variant="ghost" className="h-11 text-destructive hover:text-destructive" aria-label={words.deleteLabel(server.name)}>
              <Trash2 aria-hidden="true" />
              {words.delete}
            </Button>
          </AlertDialogTrigger>
          {/* The box is drawn outside the card, so it is told the card's language again */}
          <AlertDialogContent dir={arabic ? 'rtl' : undefined} lang={arabic ? 'ar' : undefined}>
            <AlertDialogHeader className="sm:text-start">
              <AlertDialogTitle>{words.deleteTitle}</AlertDialogTitle>
              <AlertDialogDescription>{words.deleteBody(server.name)}</AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter className="sm:gap-2 sm:space-x-0">
              <AlertDialogCancel>{words.cancel}</AlertDialogCancel>
              <AlertDialogAction className="bg-destructive text-destructive-foreground hover:bg-destructive/90" onClick={onDelete}>
                {words.delete}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </div>
    </article>
  );
}
