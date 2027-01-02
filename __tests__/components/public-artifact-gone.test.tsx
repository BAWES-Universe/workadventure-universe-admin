/** @jest-environment jsdom */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import LogoutButton from '@/app/admin/logout-button';
import { RememberSeenPage, TakenBackOr } from '@/components/public-artifact-gone';
import { forgetSeenPages, rememberSeenPage, seenProofOf } from '@/lib/seen-pages';

const usual = <p>This link is not available</p>;
const answers = (takenBack: boolean) => jest.fn().mockResolvedValue({ json: async () => ({ takenBack }) });

describe('a shared link that no longer opens', () => {
  const realFetch = global.fetch;
  afterEach(() => {
    window.localStorage.clear();
    global.fetch = realFetch;
  });

  it('asks nothing and says the usual when this browser never opened the page', () => {
    global.fetch = answers(true);
    render(<TakenBackOr artifactId="a1">{usual}</TakenBackOr>);
    expect(screen.getByText('This link is not available')).toBeInTheDocument();
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('says it was taken back to a browser that kept the proof, when Orbit says so', async () => {
    render(<RememberSeenPage artifactId="a1" proof="p1" />);
    global.fetch = answers(true);
    render(<TakenBackOr artifactId="a1">{usual}</TakenBackOr>);
    await waitFor(() => expect(screen.getByTestId('publicArtifactTakenBack')).toHaveTextContent('Ask whoever sent it if you still need it.'));
    expect(global.fetch).toHaveBeenCalledWith('/api/artifacts/a1/taken-back', expect.objectContaining({ method: 'POST', body: JSON.stringify({ seen: 'p1' }) }));
  });

  it('keeps the usual answer when Orbit says no', async () => {
    render(<RememberSeenPage artifactId="a1" proof="p1" />);
    global.fetch = answers(false);
    render(<TakenBackOr artifactId="a1">{usual}</TakenBackOr>);
    await waitFor(() => expect(global.fetch).toHaveBeenCalled());
    expect(screen.getByText('This link is not available')).toBeInTheDocument();
    expect(screen.queryByTestId('publicArtifactTakenBack')).toBeNull();
  });

  it('checks each page on its own', async () => {
    rememberSeenPage('a1', 'p1');
    rememberSeenPage('a2', 'p2');
    global.fetch = answers(true);
    const view = render(<TakenBackOr artifactId="a1">{usual}</TakenBackOr>);
    await screen.findByTestId('publicArtifactTakenBack');
    global.fetch = answers(false);
    view.rerender(<TakenBackOr artifactId="a2">{usual}</TakenBackOr>);
    await waitFor(() => expect(global.fetch).toHaveBeenCalled());
    expect(screen.queryByTestId('publicArtifactTakenBack')).toBeNull();
    expect(screen.getByText('This link is not available')).toBeInTheDocument();
  });

  it('goes by the proof held when the answer arrives', async () => {
    rememberSeenPage('a1', 'p1');
    let reply: (value: unknown) => void = () => {};
    global.fetch = jest.fn().mockReturnValue(new Promise((resolve) => (reply = resolve)));
    render(<TakenBackOr artifactId="a1">{usual}</TakenBackOr>);
    forgetSeenPages();
    await act(async () => reply({ json: async () => ({ takenBack: true }) }));
    expect(screen.queryByTestId('publicArtifactTakenBack')).toBeNull();
  });

  it('keeps only the newest 200 pages', () => {
    for (let index = 0; index <= 200; index++) rememberSeenPage(`page-${index}`, `proof-${index}`);
    expect(seenProofOf('page-0')).toBeUndefined();
    expect(seenProofOf('page-1')).toBe('proof-1');
    expect(seenProofOf('page-200')).toBe('proof-200');
  });

  it('forgets every page when someone signs out of Orbit', async () => {
    rememberSeenPage('a1', 'p1');
    global.fetch = jest.fn().mockResolvedValue({ status: 200, ok: true });
    render(<LogoutButton />);
    // jsdom cannot follow the redirect to the sign-in page; it only logs that
    const quiet = jest.spyOn(console, 'error').mockImplementation(() => {});
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    await waitFor(() => expect(seenProofOf('a1')).toBeUndefined());
    quiet.mockRestore();
  });
});
