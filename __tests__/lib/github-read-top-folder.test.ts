import { GITHUB_TOOLS, runGitHubTool } from '@/lib/github/tools';

/** A pretend GitHub that answers every call with the same folder list, and keeps the addresses it was asked. */
function folderGitHub() {
  const urls: string[] = [];
  const impl = (async (url: string) => {
    urls.push(url);
    return new Response(
      JSON.stringify([
        { name: 'README.md', path: 'README.md', type: 'file' },
        { name: 'lib', path: 'lib', type: 'dir' },
      ]),
      { status: 200 },
    );
  }) as unknown as typeof fetch;
  return { impl, urls };
}

describe('Read a file on the top folder of a repository', () => {
  const TOP: [string, Record<string, unknown>][] = [
    ['left out', {}],
    ['empty', { path: '' }],
    ['/', { path: '/' }],
  ];

  it.each(TOP)('lists it when path is %s', async (_name, args) => {
    const github = folderGitHub();
    const result = await runGitHubTool('t', 'github_read_file', { repo: 'o/r', ...args }, github.impl);
    expect(result.isError).toBe(false);
    expect(JSON.parse(result.text)).toEqual([
      { path: 'README.md', type: 'file' },
      { path: 'lib', type: 'dir' },
    ]);
    expect(github.urls).toEqual(['https://api.github.com/repos/o/r/contents/']);
  });

  it.each(TOP)('lists it at a branch when path is %s', async (_name, args) => {
    const github = folderGitHub();
    const result = await runGitHubTool('t', 'github_read_file', { repo: 'o/r', ref: 'feature/x', ...args }, github.impl);
    expect(result.isError).toBe(false);
    expect(github.urls).toEqual(['https://api.github.com/repos/o/r/contents/?ref=feature%2Fx']);
  });

  it('asks only for the repository, and says what leaving path out does', () => {
    const schema = GITHUB_TOOLS.find((tool) => tool.name === 'github_read_file')?.inputSchema as { required: string[]; properties: { path: { description?: string } } };
    expect(schema.required).toEqual(['repo']);
    expect(schema.properties.path.description).toMatch(/top folder when left out/);
  });

  it('still turns down a path that is not text before asking GitHub', async () => {
    const github = folderGitHub();
    const result = await runGitHubTool('t', 'github_read_file', { repo: 'o/r', path: 7 }, github.impl);
    expect(result).toEqual({ text: 'path must be text.', isError: true, changedNothing: true });
    expect(github.urls).toHaveLength(0);
  });
});
