#!/usr/bin/env node
/**
 * Dev only. Run with node scripts/dev-artifact-measurement.mjs using the dev
 * ADMIN_API_TOKEN as DEV_ADMIN_API_TOKEN and a test Brick's id as DEV_ARTIFACT_BOT_ID.
 * The two accounts below must already exist on dev. The owner (apps-owner@example.test) must OWN
 * the test Brick: nearby chat access is not enough, creating an App through a Brick
 * with no room is refused (HTTP 403) for anyone else. No model call, browser, PostHog API access or real chat.
 */
import { randomUUID } from 'node:crypto';
import https from 'node:https';

const origin = 'https://orbit.dev.bawes.net';
const owner = { signedIn: true, identifier: 'apps-owner@example.test' };
const reader = { signedIn: true, identifier: 'apps-reader@example.test' };
const token = process.env.DEV_ADMIN_API_TOKEN?.trim();
const botId = process.env.DEV_ARTIFACT_BOT_ID?.trim();

class CheckFailed extends Error {}

async function request(step, path, method, body, headers = {}) {
  // HTTPS sends no automatic Sec-Fetch-Mode: cors on the guest page request
  // and never follows a redirect, including on authenticated calls.
  const response = await new Promise((resolve, reject) => {
    const req = https.request(origin + path, {
      method,
      headers: body
        // This check stands in for the game's server, and says it found no opt-out, so the events are exported
        ? { ...headers, 'X-Artifact-Privacy': 'allowed', 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }
        : { Accept: 'text/html', 'User-Agent': 'Universe-Apps-Dev-Check' },
    }, resolve);
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
  response.setEncoding('utf8');
  let text = '';
  for await (const part of response) text += part;
  if (response.statusCode !== 200) throw new CheckFailed(`${step} failed (HTTP ${response.statusCode}).`);
  return body ? JSON.parse(text) : text;
}

async function check() {
  if (!token || !botId) throw new CheckFailed('Set DEV_ADMIN_API_TOKEN and DEV_ARTIFACT_BOT_ID for the dev server.');
  const chat = { kind: 'nearby', ref: randomUUID() };
  const viewer = { person: owner, inChat: true, chat };
  const title = `Apps dev check ${randomUUID()}`;
  const { artifact } = await request('Create', '/api/artifacts', 'POST', {
    person: owner, botId, chat, title, kind: 'page', content: '<p>Blue kite</p>',
  });

  // Only touch the new test page. Never accept a target id from the command line.
  if (artifact?.title !== title || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(artifact.id)) {
    throw new CheckFailed('Create did not return the expected test page.');
  }
  if (!artifact.owner) throw new CheckFailed('The dev owner was treated as a guest. The temporary page will expire.');
  const path = `/api/artifacts/${artifact.id}`;
  try {
    if (artifact.openScope !== 'chat') throw new CheckFailed('The page did not start in the chat.');
    const opened = await request('Open', path + '/open', 'POST',
      { viewer: { ...viewer, person: reader } }, { 'X-Artifact-Intent': 'window' });
    if (!opened.you?.copy || opened.you.owner || opened.version.number !== artifact.version) {
      throw new CheckFailed('Check the separate signed-in dev reader account.');
    }
    const shared = await request('Share', path + '/share', 'PUT', { viewer, openScope: 'public' });
    if (shared.artifact?.openScope !== 'public') throw new CheckFailed('Sharing did not change.');
    const published = await request('Publish', path + '/publish', 'POST', { viewer, version: artifact.version });
    if (published.artifact?.published?.version !== artifact.version) throw new CheckFailed('Unexpected published version.');

    // An unavailable link can also return HTTP 200. Check the public page itself.
    const html = await request('Public link', `/a/${artifact.id}`, 'GET');
    if (!html.includes('data-testid="publicArtifact"')) throw new CheckFailed('Public link unavailable.');
    console.log(`Dev requests passed. Expected events for version ${artifact.version} with the same artifact_hash:`);
    console.log('artifact_made kind=page made_by=brick scope=chat');
    console.log('artifact_opened surface=game viewer=person');
    console.log('artifact_sharing_changed from_scope=chat to_scope=public by_owner=true');
    console.log('artifact_published');
    console.log('artifact_opened surface=public viewer=guest');
    console.log('No render expected. This check only makes HTTP requests.');
  } finally {
    const removed = await request('Remove test page', path, 'DELETE', { viewer });
    if (!removed.deleted) throw new CheckFailed('Could not confirm test page removal.');
    console.log('Test page removed.');
  }
}

check().catch((error) => {
  // Network and JSON errors can contain a URL or parts of the response.
  console.error(error instanceof CheckFailed ? error.message : 'Dev check failed. Check the dev connection and the sample page.');
  process.exitCode = 1;
});
