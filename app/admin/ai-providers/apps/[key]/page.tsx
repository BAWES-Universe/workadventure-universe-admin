'use client';

import React, { use, useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Bell, Check, CircleDollarSign, Users } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Radio } from '@/components/ui/choice';
import { useReplacePage } from '@/app/admin/orbit-frame-context';
import { LoadError, LoadingRows } from '../../../components/ds';
import styles from '../../../components/ds/ds.module.css';
import { connectWords, connectWordsAr, type ConnectWords, type RefusalReason } from '@/lib/app-demand-words';
import type { ConnectCheck, ConnectPageView } from '@/lib/app-connect-page';

type View = ConnectPageView & { brick: { name: string; playUrl: string } | null };
/** A link that was checked and is shown before it is used: found on a website, or with a sign-in that finishes at another site. */
type Found = Extract<ConnectCheck, { status: 'works' }> & { looked: boolean };
/** Registering at the App: the address the codes are for, where its page for developers is, and whether the codes it had stopped working. */
type Register = { serverUrl: string; developerUrl: string | null; help: string; ended?: boolean };

const shown = (address: string) => address.replace(/^https:\/\//i, '').replace(/\/$/, '');
const hostOf = (address: string) => shown(address).split('/')[0];
const onLanguageChange = (changed: () => void) => {
  window.addEventListener('languagechange', changed);
  return () => window.removeEventListener('languagechange', changed);
};

/** The page's words in the reader's browser language: Arabic, right to left, or English. */
function useWords(): { words: ConnectWords; lang: 'ar' | 'en'; dir: 'rtl' | 'ltr' } {
  const arabic = useSyncExternalStore(onLanguageChange, () => navigator.language.startsWith('ar'), () => false);
  return arabic ? { words: connectWordsAr, lang: 'ar', dir: 'rtl' } : { words: connectWords, lang: 'en', dir: 'ltr' };
}

async function call(path: string, init?: { method: string; body: unknown }): Promise<Response> {
  const { authenticatedFetch } = await import('@/lib/client-auth');
  return authenticatedFetch(path, init ? { method: init.method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(init.body) } : undefined);
}

/** A super admin chooses, for one App, how new sign-ins connect: straight to the App's own MCP link, or through Composio. */
export default function AppConnectPage({ params }: { params: Promise<{ key: string }> }) {
  const { key } = use(params);
  const { words, lang, dir } = useWords();
  /** "today, 9:14 AM": when this page checked the address, in the reader's clock */
  const checkedWhen = (at: string) => words.today(new Date(at).toLocaleTimeString(lang, { hour: 'numeric', minute: '2-digit' }));
  const path = `/api/admin/apps-sign-in/${encodeURIComponent(key)}`;
  const replacePage = useReplacePage();
  const [view, setView] = useState<View | null>(null);
  const [failed, setFailed] = useState<'load' | 'missing' | null>(null);
  const [check, setCheck] = useState<ConnectCheck | null>(null);
  const [checking, setChecking] = useState(false);
  const [typed, setTyped] = useState('');
  const [editing, setEditing] = useState(false);
  const [found, setFound] = useState<Found | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** An address that is not secure, waiting for "Use it anyway" */
  const [insecure, setInsecure] = useState<Record<string, unknown> | null>(null);
  /** The App wants Universe registered first: the page shows how, for this address */
  const [register, setRegister] = useState<Register | null>(null);
  const addressBox = useRef<HTMLInputElement>(null);
  // Only the latest check may speak: an address changed meanwhile has its own
  const latestCheck = useRef(0);
  // Only the latest choice may save: a check that was to be followed by a save drops it when something else was picked meanwhile
  const latestChoice = useRef(0);
  /** The address `check` was asked about: an answer, or none, says nothing of any other */
  const [checkedAddress, setCheckedAddress] = useState<string | null>(null);

  const runCheck = useCallback(async (address: string): Promise<ConnectCheck | null> => {
    const mine = ++latestCheck.current;
    setChecking(true);
    setCheckedAddress(address);
    try {
      const response = await call(path, { method: 'POST', body: { address } });
      if (!response.ok) throw new Error('check');
      const result = (await response.json()) as ConnectCheck;
      if (mine !== latestCheck.current) return null;
      setCheck(result);
      return result;
    } catch {
      if (mine === latestCheck.current) setCheck(null);
      return null;
    } finally {
      if (mine === latestCheck.current) setChecking(false);
    }
  }, [path]);

  const load = useCallback(async () => {
    setFailed(null);
    try {
      const response = await call(path);
      if (response.status === 401 || response.status === 403) return replacePage('/admin');
      if (response.status === 404) return setFailed('missing');
      if (!response.ok) throw new Error('load');
      const next = (await response.json()) as View;
      setView(next);
      setTyped(next.address);
      // Codes the App stopped accepting: the page opens at the steps that bring new ones
      if (next.on && next.codesEnded) setRegister({ serverUrl: next.address, developerUrl: next.codesEnded.developerUrl, help: next.codesEnded.help, ended: true });
      if (next.address) void runCheck(next.address);
    } catch {
      setFailed('load');
    }
  }, [path, replacePage, runCheck]);

  useEffect(() => {
    void load();
  }, [load]);

  /** Saves the choice. True when it is saved. */
  const save = async (body: Record<string, unknown>): Promise<boolean> => {
    setSaving(true);
    setError(null);
    setInsecure(null);
    try {
      const response = await call(path, { method: 'PUT', body });
      if (response.status === 409) {
        setInsecure(body);
        setError(words.insecure);
        return false;
      }
      if (response.status === 422) {
        const said = (await response.json().catch(() => null)) as { code?: string; reason?: RefusalReason; developerUrl?: string | null; help?: string; message?: string } | null;
        const why = said?.reason ? words.refusals[said.reason](view?.name ?? '') : (said?.message ?? words.failed);
        if (said?.code === 'changed') {
          // Looked at again now: what was shown is out of date, and the next save names where sign-ins finish today
          setError(why);
          setFound(null);
          await runCheck(String(body.serverUrl));
        } else if (said?.code !== 'register' || !said.help) setError(why);
        else {
          // The save is what tried to register, so its answer opens the steps; the check only says where the codes will go
          const serverUrl = String(body.serverUrl);
          setRegister({ serverUrl, developerUrl: said.developerUrl ?? null, help: said.help });
          await runCheck(serverUrl);
        }
        return false;
      }
      if (!response.ok) throw new Error('save');
      setRegister(null);
      setFound(null);
      setEditing(false);
      await load();
      return true;
    } catch {
      setError(words.failed);
      return false;
    } finally {
      setSaving(false);
    }
  };

  /**
   * The address typed: checked, then used (picked because it works), or the way to register first is shown. A link the person did not
   * type, or one whose sign-in finishes at another site, is shown first and used by the next tap.
   */
  const submitTyped = async () => {
    const address = typed.trim();
    if (!address || checking || saving) return;
    setError(null);
    if (found && found.serverUrl === address) {
      await save({ on: true, serverUrl: found.serverUrl, tokenHost: found.tokenHost });
      return;
    }
    const mine = ++latestChoice.current;
    const result = await runCheck(address);
    if (mine !== latestChoice.current) return;
    if (!result) return setError(words.checkFailed);
    if (result.status === 'register') return setRegister({ serverUrl: result.serverUrl, developerUrl: result.developerUrl, help: result.help });
    if (result.status !== 'works') return;
    const looked = shown(result.serverUrl) !== shown(address);
    if (looked || result.tokenElsewhere) {
      setTyped(result.serverUrl);
      setFound({ ...result, looked });
      return;
    }
    await save({ on: true, serverUrl: result.serverUrl, tokenHost: result.tokenHost });
  };

  if (failed || !view) {
    return (
      <div className="grid gap-6" lang={lang} dir={dir} data-testid="app-connect-page">
        {failed === 'missing' ? <p className="text-sm text-muted-foreground" data-testid="connect-missing">{words.notFound}</p> : failed ? <LoadError label="the App" said={words.loadFailed} again={words.tryAgain} retry={load} /> : <LoadingRows label="the App" said={words.loading} rows={3} />}
      </div>
    );
  }

  const app = view.name;
  const works = check?.status === 'works' && check.serverUrl === view.address;
  // "Working" and "Not working" are what a finished check of the saved link says: with no answer about it, neither is claimed
  const savedChecked = !checking && checkedAddress === view.address;
  const couldNotCheck = savedChecked && !check;
  const straightPicked = view.on;
  // A saved address is shown with its check; with none, or while it is being changed, the box asks for one
  const asking = !view.address || editing;
  const checkProblem =
    check?.status === 'none'
      ? { no_link: words.noLink(app), no_sign_in: words.noSignIn(app), takes_key: words.takesKey(app), not_public: words.notPublic }[check.reason]
      : null;
  // While Composio is picked, an App that waits for its one-time setup connects nobody new: that is not "Working"
  const readyMadeBadge = !view.readyMadeOn ? 'broken' : view.readyMadeNeedsSetup ? 'setup' : 'works';
  const badge = view.on ? (savedChecked && check ? (works ? 'works' : 'broken') : null) : readyMadeBadge;
  const newApp = !!register && !register.ended && view.connected === 0;
  // Where the sign-in of the link being registered finishes, from the check of that same link. No secret is saved before it is known.
  const registerAt = register && check && check.status !== 'none' && check.serverUrl === register.serverUrl ? check : null;

  const pickStraight = () => {
    if (saving || straightPicked) return;
    if (!view.address) return addressBox.current?.focus();
    // A tap that starts nothing must leave the save already on its way alone
    if (checking) return;
    const mine = ++latestChoice.current;
    const turnOnAt = (at: { tokenHost: string }) => void save({ on: true, serverUrl: view.address, tokenHost: at.tokenHost });
    // Turned on only with where sign-ins finish: from the check on screen, or one made now. One that finishes at another site is shown
    // first and used by the next tap
    if (check && check.status !== 'none' && check.serverUrl === view.address) return turnOnAt(check);
    void runCheck(view.address).then((result) => {
      if (mine === latestChoice.current && result && result.status !== 'none' && !result.tokenElsewhere) turnOnAt(result);
    });
  };
  const pickReadyMade = () => {
    // Picked even when it already is: a check still under way must not turn the other on after it
    latestChoice.current += 1;
    if (saving) return;
    // A link waiting for "Use it anyway" is the other choice: it goes with it
    setInsecure(null);
    setError(null);
    if (straightPicked) void save({ on: false });
  };

  return (
    <div className="grid min-w-0 gap-5" lang={lang} dir={dir} data-testid="app-connect-page">
      <header className="flex flex-wrap items-center gap-4">
        <AppPicture name={app} logo={view.logo} />
        <div className="grid min-w-0 flex-1 gap-0.5">
          <h1 className="orbit-display text-3xl">{app}</h1>
          <p className="text-sm text-muted-foreground" data-testid="connect-people">{newApp ? words.newApp : words.people(view.connected)}</p>
        </div>
        {!register && badge && (
          <span className={styles.pill} data-status={badge === 'works' ? 'live' : badge === 'setup' ? 'waiting' : undefined} data-testid="connect-status">
            <i className={styles.statusDot} aria-hidden="true" />
            {badge === 'works' ? words.working : badge === 'setup' ? words.needsSetup : words.notWorking}
          </span>
        )}
      </header>

      {register ? (
        <RegisterFirst
          view={view}
          register={register}
          at={registerAt}
          checking={checking}
          problem={registerAt || checking ? null : checkProblem ?? words.checkFailed}
          onCheckAgain={() => void runCheck(register.serverUrl)}
          saving={saving}
          error={error}
          insecure={!!insecure}
          onSave={(clientId, clientSecret, acceptInsecure) => registerAt && void save({ on: true, serverUrl: register.serverUrl, clientId, clientSecret: clientSecret || undefined, tokenHost: registerAt.tokenHost, acceptInsecure })}
          onKeep={() => {
            setError(null);
            // While the App's own sign-in is on (its codes stopped working, or its link is being changed), going back to Composio is a
            // choice to save, not only a screen to leave
            if (view.on) void save({ on: false });
            else setRegister(null);
          }}
        />
      ) : (
        <section className="grid gap-4 rounded-3xl border bg-card p-4 sm:p-6" aria-labelledby="connect-question">
          <div className="grid gap-1">
            <h2 id="connect-question" className="text-xl font-bold">{words.question(app)}</h2>
            <p className="text-sm text-muted-foreground">{words.same(app)}</p>
          </div>

          <div className="grid gap-4 md:grid-cols-2" role="radiogroup" aria-labelledby="connect-question">
            <Choice picked={straightPicked} title={words.straight(app)} line={words.straightLine(app)} onPick={pickStraight} disabled={saving} testId="connect-straight">
              <ul className="grid gap-2 text-sm">
                <Fact>{words.costsNothing}</Fact>
                {/* Not said of an App a super admin registers at and brings codes back from */}
                {!view.typedIn && check?.status !== 'register' && <Fact>{words.nothingToRenew}</Fact>}
              </ul>
              <div className="grid gap-2 border-t pt-3">
                {asking ? (
                  <form
                    className="grid gap-2"
                    onSubmit={(event) => {
                      event.preventDefault();
                      void submitTyped();
                    }}
                  >
                    <Label htmlFor="connect-address">{words.linkLabel(app)}</Label>
                    {/* Held still while a check or a save is under way: its answer is for the address it was given */}
                    <Input ref={addressBox} id="connect-address" data-testid="connect-address" dir="ltr" autoComplete="off" className="h-11" value={typed} readOnly={checking || saving} onChange={(event) => {
                      setTyped(event.target.value);
                      setFound(null);
                      setInsecure(null);
                      setError(null);
                    }} />
                    {found && (
                      <div role="status" className="grid gap-1 text-sm" data-testid="connect-found">
                        {found.looked && <p>{words.found(app)}</p>}
                        {found.tokenElsewhere && <p className="text-amber-400 [overflow-wrap:anywhere]">{words.elsewhere(found.tokenHost)}</p>}
                      </div>
                    )}
                    <div>
                      <Button type="submit" className="h-11" disabled={!typed.trim() || checking || saving} data-testid="connect-use">
                        {checking ? words.checking : found ? words.useFound : words.useLink}
                      </Button>
                    </div>
                  </form>
                ) : (
                  <>
                    <p className="text-sm font-semibold [overflow-wrap:anywhere]" data-testid="connect-link">
                      <bdi dir="ltr">{shown(view.address)}</bdi>
                    </p>
                    <p className="text-xs text-muted-foreground" data-testid="connect-checked">
                      {checking ? words.checking : check?.status === 'works' ? words.checked(checkedWhen(check.checkedAt)) : ''}
                    </p>
                    {!view.on && check && check.status !== 'none' && check.tokenElsewhere && <p className="text-sm text-amber-400 [overflow-wrap:anywhere]" data-testid="connect-elsewhere">{words.elsewhere(check.tokenHost)}</p>}
                    <div>
                      <button type="button" className="min-h-11 text-sm font-semibold text-primary" onClick={() => setEditing(true)} data-testid="connect-change">
                        {words.changeLink}
                      </button>
                    </div>
                  </>
                )}
                {checkProblem && <p role="alert" className="text-sm text-destructive" data-testid="connect-problem">{checkProblem}</p>}
                {!asking && couldNotCheck && (
                  <div role="alert" className="flex flex-wrap items-center gap-3 text-sm text-destructive" data-testid="connect-unchecked">
                    <span>{words.checkFailed}</span>
                    <Button type="button" variant="outline" className="h-11" onClick={() => void runCheck(view.address)} data-testid="connect-recheck">{words.checkAgain}</Button>
                  </div>
                )}
              </div>
            </Choice>

            <Choice picked={!straightPicked} title={words.composio} line={words.composioLine} onPick={pickReadyMade} disabled={saving} testId="connect-composio">
              <ul className="grid gap-2 text-sm">
                <Fact icon={<CircleDollarSign size={16} aria-hidden="true" className="mt-0.5 shrink-0 text-amber-400" />}>{words.eachUse}</Fact>
                {!view.readyMadeNeedsSetup && <Fact>{words.nothingToRenew}</Fact>}
                {view.actions && <Fact>{view.actions === 'changes' ? words.changes : words.reads}</Fact>}
              </ul>
              <div className="grid gap-1 border-t pt-3">
                <p className="text-sm font-semibold" data-testid="connect-uses">{words.usesThisMonth(view.uses)}</p>
                <p className="text-xs text-muted-foreground">{words.noFee}</p>
              </div>
            </Choice>
          </div>

          {error && (
            <div role="alert" className="flex flex-wrap items-center gap-3 text-sm text-destructive" data-testid="connect-error">
              <span>{error}</span>
              {insecure && (
                <Button variant="outline" className="h-11" onClick={() => void save({ ...insecure, acceptInsecure: true })} data-testid="connect-anyway">
                  {words.useAnyway}
                </Button>
              )}
            </div>
          )}

          <p className="flex items-start gap-2 text-sm text-muted-foreground" data-testid="connect-keep">
            <Users size={16} aria-hidden="true" className="mt-0.5 shrink-0" />
            {words.keep(view.connected)}
          </p>
        </section>
      )}

      {register && (
        <p className="flex items-start gap-2 text-sm text-muted-foreground" data-testid="connect-ends">
          <Bell size={16} aria-hidden="true" className="mt-0.5 shrink-0" />
          {words.ends(app)}
        </p>
      )}
    </div>
  );
}

function AppPicture({ name, logo }: { name: string; logo: string | null }) {
  const [broken, setBroken] = useState(false);
  return (
    <span aria-hidden="true" className="grid h-16 w-16 shrink-0 place-content-center overflow-hidden rounded-2xl bg-white text-2xl font-bold text-black">
      {logo && !broken ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={logo} alt="" className="h-16 w-16 object-contain p-2" onError={() => setBroken(true)} />
      ) : (
        name.slice(0, 1).toUpperCase()
      )}
    </span>
  );
}

/** One of the two ways: a card picked by its heading, with what it means under it */
function Choice({ picked, title, line, onPick, disabled, testId, children }: { picked: boolean; title: string; line: string; onPick: () => void; disabled: boolean; testId: string; children: React.ReactNode }) {
  return (
    <div className={`grid content-start gap-3 rounded-2xl border p-4 ${picked ? 'border-[rgba(167,139,250,.7)] bg-[rgba(134,41,252,.16)]' : ''}`} data-picked={picked}>
      {/* Arrow keys move between the two, as in any radio group: Tab stops on the picked one */}
      <button
        type="button"
        role="radio"
        aria-checked={picked}
        disabled={disabled}
        onClick={onPick}
        onKeyDown={(event) => {
          if (!['ArrowDown', 'ArrowRight', 'ArrowUp', 'ArrowLeft'].includes(event.key)) return;
          event.preventDefault();
          const radios = Array.from(event.currentTarget.closest('[role="radiogroup"]')?.querySelectorAll<HTMLButtonElement>('[role="radio"]') ?? []);
          const other = radios.find((radio) => radio !== event.currentTarget);
          other?.focus();
          // Moving to a radio picks it
          other?.click();
        }}
        tabIndex={picked ? 0 : -1}
        className="flex min-h-11 items-start gap-3 text-start focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        data-testid={testId}
      >
        <Radio checked={picked} />
        <span className="grid gap-1">
          <span className="text-base font-bold">{title}</span>
          <span className="text-sm text-muted-foreground">{line}</span>
        </span>
      </button>
      {children}
    </div>
  );
}

function Fact({ icon, children }: { icon?: React.ReactNode; children: React.ReactNode }) {
  return (
    <li className="flex items-start gap-2">
      {icon ?? <Check size={16} aria-hidden="true" className="mt-0.5 shrink-0 text-emerald-400" />}
      <span>{children}</span>
    </li>
  );
}

/** An App that wants Universe registered first: with the admin's Brick, or by hand. The admin signs in there and presses Create. */
function RegisterFirst({ view, register, at, checking, problem, onCheckAgain, saving, error, insecure, onSave, onKeep }: {
  view: View;
  register: Register;
  /** Where the sign-in of this link finishes; null until the link is checked */
  at: { tokenHost: string; tokenElsewhere: boolean } | null;
  checking: boolean;
  problem: string | null;
  onCheckAgain: () => void;
  saving: boolean;
  error: string | null;
  /** The save was held back: the address is not secure */
  insecure: boolean;
  onSave: (clientId: string, clientSecret: string, acceptInsecure?: boolean) => void;
  onKeep: () => void;
}) {
  const app = view.name;
  const { words } = useWords();
  const [copied, setCopied] = useState(false);
  const [pasting, setPasting] = useState(false);
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const given = view.register;
  const all = [words.nameLine(given.name), given.logo && words.logoLine(given.logo), given.returnAddress && words.returnLine(given.returnAddress)].filter(Boolean).join('\n');

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(all);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };

  return (
    <section className="grid gap-4 rounded-3xl border bg-card p-4 sm:p-6" aria-labelledby="connect-register" data-testid="connect-register">
      <div className="grid gap-1">
        <h2 id="connect-register" className="text-xl font-bold">{register.ended ? words.endedTitle(app) : words.registerTitle(app)}</h2>
        <p className="text-sm text-muted-foreground">{register.ended ? words.endedLine(app) : words.registerLine}</p>
      </div>

      {view.brick && (
        <div className="flex flex-wrap items-center gap-3 rounded-2xl border border-[rgba(167,139,250,.5)] bg-[rgba(134,41,252,.16)] p-4">
          <div className="grid min-w-0 flex-1 gap-0.5">
            <p className="font-bold">{words.brickTitle(view.brick.name)}</p>
            <p className="text-sm text-muted-foreground">{words.brickLine(app)}</p>
          </div>
          <Button asChild className="h-11">
            <a href={`${view.brick.playUrl}/#connectHelp=${register.help}`} target="_blank" rel="noreferrer" data-testid="connect-start">{words.brickStart(view.brick.name)}</a>
          </Button>
        </div>
      )}

      <h3 className="text-sm font-semibold">{words.yourself}</h3>
      <ol className="grid divide-y">
        <Step number={1} title={words.openPage(app)} line={register.developerUrl ? hostOf(register.developerUrl) : words.findPage(app)}>
          {register.developerUrl && (
            <Button asChild variant="outline" className="h-11">
              <a href={register.developerUrl} target="_blank" rel="noreferrer noopener" data-testid="connect-open">{words.open_}</a>
            </Button>
          )}
        </Step>
        <Step number={2} title={words.pasteThere} line={words.pasteThereLine}>
          <Button variant="outline" className="h-11" onClick={() => void copy()} data-testid="connect-copy">{copied ? words.copied : words.copyAll}</Button>
        </Step>
        <Step number={3} title={words.codes(app)} line={words.codesLine(app)}>
          {!pasting && <Button variant="outline" className="h-11" onClick={() => setPasting(true)} data-testid="connect-paste">{words.paste}</Button>}
        </Step>
      </ol>

      {pasting && (
        <form
          className="grid gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (clientId.trim() && at) onSave(clientId.trim(), clientSecret.trim());
          }}
        >
          <p className="text-sm text-muted-foreground [overflow-wrap:anywhere]" data-testid="connect-codes-for">
            {words.codesFor(shown(register.serverUrl))} {at ? words.codesGoTo(at.tokenHost) : checking ? words.checking : null}
          </p>
          {at?.tokenElsewhere && (
            <p role="status" className="text-sm text-amber-400 [overflow-wrap:anywhere]" data-testid="connect-codes-elsewhere">{words.elsewhere(at.tokenHost)}</p>
          )}
          {problem && (
            <div role="alert" className="flex flex-wrap items-center gap-3 text-sm text-destructive" data-testid="connect-codes-problem">
              <span>{problem}</span>
              <Button type="button" variant="outline" className="h-11" onClick={onCheckAgain} data-testid="connect-check-again">{words.checkAgain}</Button>
            </div>
          )}
          <div className="grid gap-1.5">
            <Label htmlFor="connect-client-id">{words.clientId}</Label>
            <Input id="connect-client-id" data-testid="connect-client-id" autoComplete="off" className="h-11" dir="ltr" value={clientId} onChange={(event) => setClientId(event.target.value)} />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="connect-client-secret">{words.clientSecret}</Label>
            <Input id="connect-client-secret" data-testid="connect-client-secret" type="password" autoComplete="off" className="h-11" dir="ltr" value={clientSecret} onChange={(event) => setClientSecret(event.target.value)} />
          </div>
          <div>
            <Button type="submit" className="h-11" disabled={!clientId.trim() || saving || !at} data-testid="connect-save-codes">{words.save}</Button>
          </div>
        </form>
      )}

      {error && (
        <div role="alert" className="flex flex-wrap items-center gap-3 text-sm text-destructive" data-testid="connect-error">
          <span>{error}</span>
          {insecure && at && (
            <Button type="button" variant="outline" className="h-11" disabled={saving} onClick={() => onSave(clientId.trim(), clientSecret.trim(), true)} data-testid="connect-anyway">
              {words.useAnyway}
            </Button>
          )}
        </div>
      )}
      <div>
        <button type="button" className="min-h-11 text-sm font-semibold text-primary" onClick={onKeep} disabled={saving} data-testid="connect-keep-composio">{words.keepReadyMade}</button>
      </div>
    </section>
  );
}

function Step({ number, title, line, children }: { number: number; title: string; line: string; children: React.ReactNode }) {
  return (
    <li className="flex flex-wrap items-center gap-3 py-3">
      <span aria-hidden="true" className="grid h-9 w-9 shrink-0 place-content-center rounded-full bg-muted text-sm font-bold">{number}</span>
      <div className="grid min-w-0 flex-1 gap-0.5">
        <p className="text-sm font-semibold">{title}</p>
        <p className="text-sm text-muted-foreground [overflow-wrap:anywhere]">{line}</p>
      </div>
      {children}
    </li>
  );
}
