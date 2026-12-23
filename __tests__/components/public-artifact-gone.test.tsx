/** @jest-environment jsdom */
import { render, screen, waitFor } from '@testing-library/react';
import { RememberSeenPage, TakenBackOr } from '@/components/public-artifact-gone';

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
});
