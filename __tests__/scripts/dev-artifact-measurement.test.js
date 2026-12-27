import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

// Install before the CLI loads. No network, database or real credentials.
function mockRequests(https, Readable) {
  globalThis.fetch = () => { throw new Error('Unexpected fetch'); };
  const id = 'edc642c3-cb03-4c03-80fb-d507a8543c2c';
  const api = '/api/artifacts';
  const page = api + '/' + id;
  const steps = [
    ['POST', api], ['POST', page + '/open'], ['PUT', page + '/share'],
    ['POST', page + '/publish'], ['GET', '/a/' + id], ['DELETE', page],
  ];
  if (process.env.OTHER_PAGE) steps.splice(1);
  process.once('beforeExit', () => {
    if (steps.length) process.exitCode = 2;
  });
  let chat;
  function answer(path, headers, body) {
    if (!body && path === '/a/' + id && !headers.Authorization) {
      return process.env.GONE ? 'Unavailable' : '<main data-testid="publicArtifact">';
    }
    if (headers.Authorization !== 'Bearer dev-test') throw new Error('Missing dev token');
    const person = body.person ?? body.viewer.person;
    if (!person.signedIn) throw new Error('Expected an account');
    if (path === page + '/open') {
      if (person.identifier !== 'apps-reader@example.test' || body.viewer.chat.ref !== chat || !body.viewer.inChat ||
          headers['X-Artifact-Intent'] !== 'window') throw new Error('Unexpected reader');
      return { you: { owner: false, copy: true }, version: { number: 1 }, renderToken: 'private-test-token' };
    }
    if (person.identifier !== 'apps-owner@example.test') throw new Error('Unexpected owner');
    if (path === api) {
      chat = body.chat.ref;
      return { artifact: { title: process.env.OTHER_PAGE || body.title, id, version: 1, owner: {}, openScope: 'chat' } };
    }
    if (path === page + '/share') return { artifact: { openScope: body.openScope } };
    if (path === page + '/publish') return { artifact: { published: { version: body.version } } };
    return { deleted: true };
  }
  https.request = (url, init, resolve) => ({
    on() {},
    end(data) {
      const [method, path] = steps.shift();
      if (url !== 'https://orbit.dev.bawes.net' + path || init.method !== method) throw new Error('Unexpected request');
      const result = answer(path, init.headers, data && JSON.parse(data));
      const response = Readable.from([typeof result === 'string' ? result : JSON.stringify(result)]);
      response.statusCode = 200;
      resolve(response);
    },
  });
}

function run(env = {}) {
  const setup = `import https from 'node:https'; import { Readable } from 'node:stream'; (${mockRequests.toString()})(https, Readable)`;
  const mock = Buffer.from(setup).toString('base64');
  return spawnSync(process.execPath, ['--import', 'data:text/javascript;base64,' + mock, join(__dirname, '../../scripts/dev-artifact-measurement.mjs')], {
    env: { DEV_ADMIN_API_TOKEN: 'dev-test', DEV_ARTIFACT_BOT_ID: 'test-brick', ...env },
    encoding: 'utf8',
  });
}

it('prints the expected opens and removes the test page, without logging ids, tokens or addresses', () => {
  const { status, stdout, stderr } = run();
  expect(stderr).toBe('');
  expect(status).toBe(0);
  expect(stdout.match(/^artifact_\w+/gm)).toEqual(['artifact_made', 'artifact_opened', 'artifact_sharing_changed', 'artifact_published', 'artifact_opened']);
  expect(stdout).toContain('Test page removed.');
  expect(stdout).not.toMatch(/edc642c3|private-test-token|dev-test|example\.test|https?:/);
});

it('rejects the unavailable screen even at HTTP 200 and still removes the test page', () => {
  const { status, stdout, stderr } = run({ GONE: 'yes' });
  expect(status).toBe(1);
  expect(stderr).toContain('Public link unavailable.');
  expect(stdout).toBe('Test page removed.\n');
});

it('never publishes or deletes a page that did not match this run', () => {
  const { status, stdout, stderr } = run({ OTHER_PAGE: 'Unrelated' });
  expect(status).toBe(1);
  expect(stderr).toContain('Create did not return the expected test page.');
  expect(stdout).toBe('');
});
