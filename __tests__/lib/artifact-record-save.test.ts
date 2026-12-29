import { recordArtifact } from '@/lib/artifact-analytics/record';
import { captureArtifact } from '@/lib/artifact-analytics/events';
import { recordFact, recordSave } from '@/lib/artifact-analytics/facts';

jest.mock('next/server', () => ({ after: (work: () => Promise<void>) => work() }));
jest.mock('@/lib/artifact-analytics/events', () => ({ captureArtifact: jest.fn() }));
jest.mock('@/lib/artifact-analytics/facts', () => ({ recordFact: jest.fn(async () => undefined), recordSave: jest.fn() }));

const save = { name: 'discover_activity', kind: 'artifact', action: 'star', artifactId: 'page-1', version: 3 } as const;

describe('a member\'s save is exported only when it is a new fact', () => {
  beforeEach(() => jest.clearAllMocks());

  it('exports the first save of a version, and not the same member saving it again after removing it', async () => {
    jest.mocked(recordSave).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await recordArtifact(save, 'sara', 1000);
    await recordArtifact(save, 'sara', 2000);
    expect(captureArtifact).toHaveBeenCalledTimes(1);
    expect(captureArtifact).toHaveBeenCalledWith(save, 'sara', 1000, false);
    expect(recordFact).not.toHaveBeenCalled();
  });

  it('exports nothing for a save the database did not take, and keeps Do Not Track for the one it did', async () => {
    jest.mocked(recordSave).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    await recordArtifact(save, 'sara', 1000);
    expect(captureArtifact).not.toHaveBeenCalled();
    await recordArtifact(save, 'omar', 3000, true);
    expect(captureArtifact).toHaveBeenCalledWith(save, 'omar', 3000, true);
    await recordArtifact(save, null, 4000);
    expect(captureArtifact).toHaveBeenCalledTimes(1);
  });

  it('still exports every other event first, then writes its fact', async () => {
    const opened = { name: 'discover_activity', kind: 'artifact', action: 'open', artifactId: 'page-1', version: 3 } as const;
    await recordArtifact(opened, 'sara', 1000);
    expect(captureArtifact).toHaveBeenCalledWith(opened, 'sara', 1000, false);
    expect(recordFact).toHaveBeenCalledWith(opened, 'sara', 1000);
    expect(recordSave).not.toHaveBeenCalled();
  });
});
