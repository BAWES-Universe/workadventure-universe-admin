/** The one place the screens ask Orbit to move, close or group a problem. */
export type Change =
  | { state: 'new' | 'ignored' | 'not_planned' | 'not_a_problem' }
  | { state: 'working'; issue?: string }
  | { state: 'fixed'; by?: 'game' | 'orbit' | 'setting'; release?: string; done?: string; since?: string }
  | { state: 'same_as'; other: string }
  | { level: 'high' | 'medium' | 'low' | null }
  | { pair: string; same: boolean };

/** `moved`: it is not as the operator read it any more (another operator, or its reports were taken back), so read it again. */
export async function moveProblem(id: string, change: Change): Promise<'done' | 'moved' | 'failed'> {
  try {
    const { authenticatedFetch } = await import('@/lib/client-auth');
    const response = await authenticatedFetch(`/api/admin/brick-reports/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(change),
    });
    if (response.ok) return 'done';
    return response.status === 409 || response.status === 404 ? 'moved' : 'failed';
  } catch {
    return 'failed';
  }
}
