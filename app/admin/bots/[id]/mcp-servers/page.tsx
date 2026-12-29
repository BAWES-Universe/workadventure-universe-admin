'use client';

import { useState, useEffect, useCallback, useRef } from 'react';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { EmptyCard, Figure, Figures, LoadError, LoadingRows, PageHeader, SectionHeader } from '../../../components/ds';
import { Pill } from '../../bots-ui';
import { resultFromTestAnswer, summarizeTestResult, type McpTestResult } from '@/lib/mcp/test-result';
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
import {
  Loader2,
  Plus,
  Trash2,
  TestTube,
  ExternalLink,
} from 'lucide-react';

interface McpServer {
  id: string;
  botId: string;
  name: string;
  connectionId?: string | null;
  serverUrl: string;
  authType: string;
  oauthConnected?: boolean;
  /** True when refreshing is impossible and only a human re-authorization can fix it. */
  oauthReconnectRequired?: boolean;
  oauthReconnectReason?: string | null;
  /** Access-token expiry (ISO). Absent for non-OAuth and for configs predating expiry capture. */
  oauthExpiresAt?: string | null;
  enabled: boolean;
  headers?: Record<string, string>;
  lastTestedAt?: string | null;
  lastTestResult?: McpTestResult | null;
  /** What the bot server saw when it really used the server (game #1819) */
  signInLostAt?: string | null;
  noAnswerAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export default function BotMcpServersPage({ params }: { params: Promise<{ id: string }> }) {
  const router = useRouter();
  const [botId, setBotId] = useState<string>('');
  const [servers, setServers] = useState<McpServer[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [authChecked, setAuthChecked] = useState(false);

  // Delete dialog state
  const [deleteServerId, setDeleteServerId] = useState<string | null>(null);

  const [testingId, setTestingId] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<
    Record<string, { result: McpTestResult; testedAt: Date }>
  >({});

  useEffect(() => {
    async function init() {
      const resolvedParams = await params;
      setBotId(resolvedParams.id);

      try {
        const { authenticatedFetch } = await import('@/lib/client-auth');
        const response = await authenticatedFetch('/api/auth/me');
        if (!response.ok) {
          router.push('/admin/login');
          return;
        }
        setAuthChecked(true);
      } catch {
        router.push('/admin/login');
      }
    }
    init();
  }, [params, router]);

  const fetchServers = useCallback(async () => {
    if (!botId || !authChecked) return;
    try {
      setLoading(true);
      setError(null);
      const { authenticatedFetch } = await import('@/lib/client-auth');
      const response = await authenticatedFetch(`/api/bots/${botId}/mcp-servers`);
      if (!response.ok) {
        if (response.status === 404) {
          setError('Brick not found');
          return;
        }
        throw new Error('Failed to fetch apps');
      }
      const data = await response.json();
      setServers(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'An error occurred');
    } finally {
      setLoading(false);
    }
  }, [botId, authChecked]);

  useEffect(() => {
    if (botId && authChecked) {
      fetchServers();
    }
  }, [botId, authChecked, fetchServers]);

  async function handleToggle(server: McpServer) {
    try {
      const { authenticatedFetch } = await import('@/lib/client-auth');
      const response = await authenticatedFetch(`/api/bots/${botId}/mcp-servers/${server.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: !server.enabled }),
      });

      if (!response.ok) throw new Error('Failed to update');

      setServers((prev) =>
        prev.map((s) => (s.id === server.id ? { ...s, enabled: !s.enabled } : s))
      );
    } catch (err) {
      console.error('Error toggling server:', err);
    }
  }

  async function handleDelete() {
    if (!deleteServerId) return;

    try {
      const { authenticatedFetch } = await import('@/lib/client-auth');
      const response = await authenticatedFetch(`/api/bots/${botId}/mcp-servers/${deleteServerId}`, {
        method: 'DELETE',
      });

      if (!response.ok) throw new Error('Failed to delete');

      setDeleteServerId(null);
      setServers((prev) => prev.filter((s) => s.id !== deleteServerId));
    } catch (err) {
      console.error('Error deleting server:', err);
    }
  }

  // Bumped for a server when it is reconnected. A test started before the reconnect
  // describes the old authorization, so its result is discarded when it lands (#193 review).
  const testGenerationRef = useRef<Record<string, number>>({});

  async function handleTestConnection(server: McpServer) {
    setTestingId(server.id);
    const generation = testGenerationRef.current[server.id] ?? 0;
    const isCurrent = () => (testGenerationRef.current[server.id] ?? 0) === generation;

    try {
      const { authenticatedFetch } = await import('@/lib/client-auth');
      const response = await authenticatedFetch(`/api/bots/${botId}/mcp-servers/${server.id}/test`, {
        method: 'POST',
      });

      if (!response.ok) {
        const text = await response.text().catch(() => '');
        throw new Error(`HTTP ${response.status}: ${response.statusText}${text ? ' — ' + text : ''}`);
      }

      const data = await response.json();

      // Keep the failure detail the API captured (error code, WWW-Authenticate)
      // so the row shows the cause immediately, not just the status text (#186).
      const result: McpTestResult = resultFromTestAnswer(data);

      if (isCurrent()) {
        setTestResults((prev) => ({ ...prev, [server.id]: { result, testedAt: new Date() } }));
      }
    } catch (err) {
      if (!isCurrent()) return;
      setTestResults((prev) => ({
        ...prev,
        [server.id]: {
          result: {
            success: false,
            toolCount: 0,
            toolNames: [],
            error: err instanceof Error ? err.message : 'Connection failed',
          },
          testedAt: new Date(),
        },
      }));
    } finally {
      setTestingId(null);
    }
  }

  if (!authChecked || (loading && servers.length === 0 && !error)) {
    return (
      <div className="grid min-w-0 gap-6">
        <LoadingRows label="apps" rows={3} />
      </div>
    );
  }

  if (error) {
    return (
      <div className="grid min-w-0 gap-6">
        {error === 'Brick not found' ? (
          <EmptyCard kind="bot" title="This Brick doesn’t exist." text="It may have been deleted." href="/admin/bots" action="All Bricks" />
        ) : (
          <LoadError label="this Brick’s apps" retry={fetchServers} />
        )}
      </div>
    );
  }

  return (
    <div className="grid min-w-0 gap-6">
      <PageHeader
        kind="bot"
        title="Apps"
        context={
          <span>
            An app gives this Brick more it can do. A Brick can have up to five.
          </span>
        }
        stats={
          <Figures>
            <Figure value={`${servers.length} of 5`} label="in use" />
          </Figures>
        }
        actions={
          <Button disabled={servers.length >= 5} onClick={() => router.push('/apps/check#botId=' + encodeURIComponent(botId))}>
            <Plus aria-hidden="true" /> Add your own App
          </Button>
        }
      />

      {servers.length === 0 ? (
        <div className="grid gap-3">
          <EmptyCard kind="bot" title="No apps yet." text="Add one to give this Brick more it can do." />
          <div>
            <Button variant="outline" className="h-11" onClick={() => router.push('/apps/check#botId=' + encodeURIComponent(botId))}>
              <Plus aria-hidden="true" /> Add your own app
            </Button>
          </div>
        </div>
      ) : (
        <section aria-labelledby="mcp-list" className="min-w-0">
          <SectionHeader id="mcp-list" title="Apps" count={servers.length} />
          <div className="grid min-w-0 gap-3">
            {servers.map((server) => {
              const live = testResults[server.id];
              const summary = summarizeTestResult(
                live ? live.result : server.lastTestResult,
                {
                  testedAt: live ? live.testedAt : server.lastTestedAt,
                  // A stored result is judged against the connection's token state:
                  // an expired but renewable token is flagged without a re-authorize
                  // prompt, and a recorded verdict (which clears the expiry) is never
                  // shown as green. A test run just now is newer than that state,
                  // which is not reloaded after a test (a test can renew the token),
                  // so it is shown as it came back.
                  oauthExpiresAt: live ? null : server.oauthExpiresAt,
                  reconnectRequired: live ? undefined : server.oauthReconnectRequired,
                }
              );
              // A live success names the tools inline; a stored one does not.
              const detail =
                live && live.result.success && live.result.toolNames.length > 0
                  ? `${summary.detail ?? `tested ${'just now'}`} · ${live.result.toolNames.join(', ')}`
                  : summary.detail;
              const toneClass =
                summary.tone === 'ok'
                  ? 'text-green-600 dark:text-green-400'
                  : summary.tone === 'stale'
                    ? 'text-amber-600 dark:text-amber-400'
                    : summary.tone === 'error'
                      ? 'text-red-600 dark:text-red-400'
                      : 'text-muted-foreground';
              return (
                <article key={server.id} className="grid min-w-0 gap-4 rounded-2xl border bg-card p-4 sm:p-5">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0 space-y-1">
                      <h3 className="orbit-display text-base font-semibold [overflow-wrap:anywhere]">{server.name}</h3>
                      <a
                        href={server.serverUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex max-w-full items-center gap-1 text-sm text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
                      >
                        <span className="truncate">{server.serverUrl}</span>
                        <ExternalLink className="h-3 w-3 shrink-0" aria-hidden="true" />
                      </a>
                      <div className="flex flex-wrap gap-1.5 pt-1">
                        <Pill>{server.authType === 'none' ? 'No auth' : server.authType}</Pill>
                        {server.authType === 'oauth' && server.oauthConnected && !server.signInLostAt && <Pill tone="ok">Connected</Pill>}
                      </div>
                    </div>
                    <label className="flex min-h-11 items-center gap-2 text-sm">
                      <Switch
                        aria-label={`Toggle ${server.name} enabled`}
                        checked={server.enabled}
                        onCheckedChange={() => handleToggle(server)}
                      />
                      {server.enabled ? 'Enabled' : 'Disabled'}
                    </label>
                  </div>

                  <div className="min-w-0 text-xs">
                    <span className="font-medium text-muted-foreground">What it can do: </span>
                    {testingId === server.id ? (
                      <span className="text-muted-foreground">Testing…</span>
                    ) : (
                      <>
                        <span className={toneClass} title={detail}>
                          {summary.label}
                        </span>
                        {detail && (
                          <span className="mt-0.5 block break-all text-muted-foreground" title={detail}>
                            {detail}
                          </span>
                        )}
                      </>
                    )}
                    {testingId !== server.id && (server.signInLostAt || server.noAnswerAt) && (
                      <span className="mt-1 block text-red-600 dark:text-red-400" data-testid="mcp-live-state">
                        {server.signInLostAt
                          ? `Sign-in expired · since ${new Date(server.signInLostAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`
                          : `Didn’t answer · ${new Date(server.noAnswerAt as string).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`}
                      </span>
                    )}
                    {server.authType === 'oauth' && server.oauthReconnectRequired && server.oauthReconnectReason && (
                      <span className="mt-1 block text-amber-600 dark:text-amber-400">{server.oauthReconnectReason}</span>
                    )}
                  </div>

                  <div className="flex flex-wrap gap-2 border-t pt-4">
                    <Button
                      variant="outline"
                      className="h-11"
                      onClick={() => handleTestConnection(server)}
                      disabled={testingId === server.id}
                    >
                      {testingId === server.id ? (
                        <Loader2 className="animate-spin" aria-hidden="true" />
                      ) : (
                        <TestTube aria-hidden="true" />
                      )}
                      Test
                    </Button>

                    {(!server.connectionId || server.authType === 'oauth') && (
                      <Button variant="outline" className="h-11" onClick={() => {
                        const ref: Record<string, string> = server.connectionId ? { connectionId: server.connectionId } : { botId, serverId: server.id };
                        router.push('/apps/check#' + new URLSearchParams(ref).toString());
                      }}>Check connection</Button>
                    )}

                    <AlertDialog>
                      <AlertDialogTrigger asChild>
                        <Button
                          variant="ghost"
                          className="h-11 text-destructive hover:text-destructive"
                          aria-label={`Delete ${server.name}`}
                          onClick={() => setDeleteServerId(server.id)}
                        >
                          <Trash2 aria-hidden="true" />
                          Delete
                        </Button>
                      </AlertDialogTrigger>
                      <AlertDialogContent>
                        <AlertDialogHeader>
                          <AlertDialogTitle>Delete app</AlertDialogTitle>
                          <AlertDialogDescription>
                            Are you sure you want to delete &ldquo;{server.name}&rdquo;? This action cannot be
                            undone. The Brick will lose access to this app.
                          </AlertDialogDescription>
                        </AlertDialogHeader>
                        <AlertDialogFooter>
                          <AlertDialogCancel onClick={() => setDeleteServerId(null)}>
                            Cancel
                          </AlertDialogCancel>
                          <AlertDialogAction
                            className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
                            onClick={handleDelete}
                          >
                            Delete
                          </AlertDialogAction>
                        </AlertDialogFooter>
                      </AlertDialogContent>
                    </AlertDialog>
                  </div>
                </article>
              );
            })}
          </div>
        </section>
      )}
    </div>
  );
}
