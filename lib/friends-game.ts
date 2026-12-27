import { reportFailure } from '@/lib/report-failure';
/**
 * Tells the game that two people's friends lists changed outside it (a Brick sent a request), through the game's admin
 * endpoint. Without PLAY_URL or ADMIN_API_TOKEN, or when the game can't be reached, the lists show it at their next load.
 */
export async function tellGameFriendsChanged(userUuids: string[]): Promise<void> {
  const playUrl = process.env.PLAY_URL;
  const token = process.env.ADMIN_API_TOKEN;
  if (!playUrl || !token) return;
  try {
    const response = await fetch(new URL('/friends/changed', playUrl), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: token },
      body: JSON.stringify({ userUuids }),
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) {
      console.error(`The game did not take the friends list change (${response.status})`);
      reportFailure('lib/friends-game', 'The game did not take the friends list change', { status: response.status });
    }
  } catch (error) {
    console.error('Could not tell the game that friends lists changed:', error);
    reportFailure('lib/friends-game', 'Could not tell the game that friends lists changed', error);
  }
}
