import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createApp } from '../dist/app.js';

const branch = 'vault-notes';
const museToken = 'local-acceptance-test-token-not-a-secret';
const livePath = 'Notes/共有🚲.md';
const largePath = 'Notes/Large.md';
const invisiblePath = 'Notes/Private.md';
const missingPath = 'Notes/Missing.md';
const symlinkPath = 'Notes/Link.md';
const initialText = '# 共有ノート\n';
// Its string length fits the whole-note limit, but its UTF-8 byte length does not.
const largeNote = Buffer.from('---\r\nstatus: test\r\n---\r\n# π🚲\\\r\n'.padEnd(262_144, 'x'));

async function fixture(t, chatgptEnabled = false) {
  const root = await mkdtemp(join(tmpdir(), 'muse-notes-'));
  let server;
  t.after(async () => {
    try {
      if (server?.listening) {
        await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  const work = join(root, 'work');
  const remote = join(root, 'remote.git');
  const repo = join(root, 'service.git');
  const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: join(root, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1' };
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, env: gitEnv, encoding: 'utf8' }).trim();
  const commitWork = message => {
    git(work, 'add', '--all');
    git(work, '-c', 'user.name=Acceptance Test', '-c', 'user.email=acceptance@example.invalid',
      'commit', '--quiet', '--message', message);
    return git(work, 'rev-parse', 'HEAD');
  };

  git(root, 'init', '--quiet', '--initial-branch', branch, work);
  git(root, 'init', '--quiet', '--bare', '--initial-branch', 'main', remote);
  git(work, 'remote', 'add', 'origin', remote);
  await mkdir(join(work, 'Notes'));
  await writeFile(join(work, livePath), initialText);
  await writeFile(join(work, largePath), largeNote);
  await writeFile(join(work, invisiblePath), '# Not available to Muse\n');
  await symlink('Private.md', join(work, symlinkPath));
  const initialCommit = commitWork('Publish initial notes');
  // Only the configured branch advances, not the remote's default branch.
  git(work, 'push', '--quiet', 'origin', `HEAD:refs/heads/${branch}`, 'HEAD:refs/heads/main');
  git(root, 'clone', '--quiet', '--bare', '--no-local', '--origin', 'origin', '--branch', branch, remote, repo);

  server = createServer();
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listening;
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const chatgpt = chatgptEnabled ? { origin: baseUrl, database: join(root, 'oauth.sqlite'),
    connectionKey: 'b'.repeat(64), redirectUri: `${baseUrl}/client-callback` } : undefined;
  const app = () => createApp({
    repo, branch, allowedPaths: [livePath, largePath, missingPath, symlinkPath], museToken, chatgpt,
  });
  server.on('request', app());

  return {
    initialCommit,
    baseUrl, chatgpt,
    async restart() {
      await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      server = createServer(app());
      const ready = once(server, 'listening');
      server.listen(port, '127.0.0.1');
      await ready;
    },
    async getNote(path, { token = museToken, range = {} } = {}) {
      const url = new URL('/api/note', baseUrl);
      url.searchParams.set('path', path);
      for (const [key, value] of Object.entries(range)) url.searchParams.set(key, value);
      const headers = { connection: 'close', ...(token === null ? {} : { authorization: `Bearer ${token}` }) };
      const response = await fetch(url, { headers, signal: AbortSignal.timeout(5_000) });
      return {
        status: response.status,
        body: response.ok ? await response.json() : await response.text(),
      };
    },
    async publish(path, text) {
      if (text === undefined) await rm(join(work, path));
      else await writeFile(join(work, path), text);
      const commit = commitWork('Update shared note');
      git(work, 'push', '--quiet', 'origin', `HEAD:refs/heads/${branch}`);
      return commit;
    },
    disconnectRemote: () => rename(remote, join(root, 'disconnected.git')),
  };
}

function fullNote(commit, text) {
  return { status: 200, body: { path: livePath, commit, totalBytes: Buffer.byteLength(text), text } };
}

test('Muse must authenticate and reads the current commit of the configured branch', async t => {
  const { getNote, initialCommit, publish, disconnectRemote } = await fixture(t);
  assert.equal((await getNote(livePath, { token: null })).status, 401);
  assert.equal((await getNote(livePath, { token: `wrong-${museToken}` })).status, 401);
  assert.deepEqual(await getNote(livePath), fullNote(initialCommit, initialText));

  const updatedText = '# 更新済み\n\nNew content.\n';
  const updatedCommit = await publish(livePath, updatedText);
  assert.deepEqual(await getNote(livePath), fullNote(updatedCommit, updatedText));

  assert.deepEqual(await Promise.all([getNote(livePath), getNote(livePath)]), [
    fullNote(updatedCommit, updatedText), fullNote(updatedCommit, updatedText),
  ]);
  await disconnectRemote();
  assert.equal((await getNote(livePath)).status, 503);
});

test('Muse cannot distinguish an invisible note, a missing note, or an allowed symlink', async t => {
  const { getNote } = await fixture(t);
  const invisible = await getNote(invisiblePath);
  assert.equal(invisible.status, 404);
  assert.deepEqual(await getNote(missingPath), invisible);
  assert.deepEqual(await getNote(symlinkPath), invisible);
  assert.deepEqual(
    await getNote(invisiblePath, { range: { offset: -1, limit: 1 } }),
    await getNote(missingPath, { range: { offset: -1, limit: 1 } }),
  );
});

test('Muse can read byte ranges of a note too large to read whole', async t => {
  const { getNote, initialCommit, publish } = await fixture(t);
  const totalBytes = largeNote.length;
  assert.equal((await getNote(largePath)).status, 413);

  const first = await getNote(largePath, { range: { offset: 0, limit: 26 } });
  assert.equal(first.status, 200);
  const commit = first.body.commit;
  assert.equal(commit, initialCommit);
  const second = await getNote(largePath, { range: { offset: 26, limit: 262_144, commit } });
  assert.equal(second.status, 200);
  assert.equal(second.body.commit, commit);
  assert.deepEqual(Buffer.concat([Buffer.from(first.body.data, 'base64'), Buffer.from(second.body.data, 'base64')]), largeNote);
  const offset = 26;
  const limit = 4;
  const meta = { path: largePath, commit, totalBytes, encoding: 'base64' };
  assert.deepEqual(await getNote(largePath, { range: { offset, limit, commit } }), {
    status: 200,
    body: { ...meta, offset, data: largeNote.subarray(offset, offset + limit).toString('base64') },
  });

  assert.equal((await getNote(largePath, { range: { offset: -1, limit } })).status, 400);
  assert.equal((await getNote(largePath, { range: { offset, limit: 0 } })).status, 400);
  assert.equal((await getNote(largePath, { range: { offset } })).status, 400);
  assert.equal((await getNote(largePath, { range: { offset, limit } })).status, 400);
  assert.equal((await getNote(largePath, { range: { offset: totalBytes + 1, limit, commit } })).status, 416);
  assert.deepEqual(await getNote(largePath, { range: { offset: totalBytes, limit, commit } }), {
    status: 200,
    body: { ...meta, offset: totalBytes, data: '' },
  });
  await publish(largePath);
  assert.deepEqual(await getNote(largePath, { range: { offset, limit, commit } }), {
    status: 409, body: '{"error":"revision_changed"}',
  });
  assert.equal((await getNote(largePath)).status, 404);
});

test('ChatGPT reads the Muse view and OAuth survives restart and revocation', async t => {
  const { baseUrl, chatgpt, getNote, restart } = await fixture(t, true);
  const resource = `${baseUrl}/mcp`;
  const request = (path, options = {}) => fetch(new URL(path, baseUrl), {
    redirect: 'manual', signal: AbortSignal.timeout(4000), ...options,
    headers: { connection: 'close', ...options.headers },
  });
  const jsonPost = (path, body, headers = {}) => request(path, { method: 'POST',
    headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const mcp = (token, method, params) => jsonPost('/mcp', { jsonrpc: '2.0', id: 1, method, params },
    { authorization: `Bearer ${token}`, accept: 'application/json, text/event-stream' });
  const denied = await mcp(museToken, 'tools/list');
  assert.equal(denied.status, 401);
  assert.match(denied.headers.get('www-authenticate'), /resource_metadata=/);
  assert.deepEqual((await (await request('/.well-known/oauth-protected-resource/mcp')).json()).authorization_servers, [baseUrl]);
  const discovery = await (await request('/.well-known/oauth-authorization-server')).json();
  const clientMetadata = {
    redirect_uris: [chatgpt.redirectUri], token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'],
  };
  const unapproved = `${baseUrl}/other-callback`;
  for (const redirect_uris of [[unapproved], [chatgpt.redirectUri, unapproved]]) {
    const rejected = await jsonPost(discovery.registration_endpoint, { ...clientMetadata, redirect_uris });
    assert.equal(rejected.status, 400);
    assert.equal((await rejected.json()).error, 'invalid_client_metadata');
  }
  const registration = await jsonPost(discovery.registration_endpoint, clientMetadata);
  assert.equal(registration.status, 201, await registration.clone().text());
  const { client_id } = await registration.json();
  const verifier = 'a'.repeat(43);
  const authorize = new URL(discovery.authorization_endpoint);
  authorize.search = new URLSearchParams({ client_id, response_type: 'code', redirect_uri: chatgpt.redirectUri,
    resource, scope: 'notes:read', state: 'client-state', code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(verifier).digest('base64url') });
  const cookies = new Map();
  function remember(response) {
    for (const entry of response.headers.getSetCookie()) {
      const pair = entry.split(';', 1)[0];
      cookies.set(pair.split('=', 1)[0], pair);
    }
    return response;
  }
  const cookie = () => [...cookies.values()].join('; ');
  let response = remember(await request(authorize));
  const interaction = response.headers.get('location');
  assert.match(interaction, /\/connect\//);
  assert.equal((await request(interaction, { headers: { cookie: cookie() } })).status, 200);
  const consent = key => request(interaction, { method: 'POST', headers: { origin: baseUrl, cookie: cookie() },
    body: new URLSearchParams({ key }) });
  assert.equal((await consent(museToken)).status, 401);
  response = remember(await consent(chatgpt.connectionKey));
  for (let hop = 0; hop < 5; hop++) {
    const location = response.headers.get('location');
    assert.ok(location, await response.text());
    if (location.startsWith(chatgpt.redirectUri)) break;
    response = remember(await request(location, { headers: { cookie: cookie() } }));
  }
  const callback = new URL(response.headers.get('location'));
  assert.equal(callback.origin + callback.pathname, chatgpt.redirectUri);
  assert.equal(callback.searchParams.get('state'), 'client-state');
  const tokenRequest = args => request(discovery.token_endpoint, { method: 'POST', body: new URLSearchParams({ client_id, ...args }) });
  const issued = await tokenRequest({ grant_type: 'authorization_code', code: callback.searchParams.get('code'),
    code_verifier: verifier, redirect_uri: chatgpt.redirectUri, resource });
  assert.equal(issued.status, 200, await issued.clone().text());
  const tokens = await issued.json();
  assert.ok(tokens.refresh_token);
  const { keys } = await (await request(discovery.jwks_uri)).json();
  const result = async (token, path, range = {}) => {
    const call = await mcp(token, 'tools/call', { name: 'read_note', arguments: { path, ...range } });
    assert.equal(call.status, 200, await call.clone().text());
    return JSON.parse((await call.json()).result.content[0].text);
  };
  assert.deepEqual(await result(tokens.access_token, livePath), (await getNote(livePath)).body);
  const range = { offset: 0, limit: 29 };
  assert.deepEqual(await result(tokens.access_token, largePath, range), (await getNote(largePath, { range })).body);
  assert.deepEqual(await result(tokens.access_token, invisiblePath), { error: 'not_found' });
  assert.deepEqual(await result(tokens.access_token, symlinkPath), { error: 'not_found' });
  assert.equal((await getNote(livePath, { token: tokens.access_token })).status, 401);
  const tools = await (await mcp(tokens.access_token, 'tools/list')).json();
  assert.deepEqual(tools.result.tools.map(tool => tool.name), ['read_note']);
  await restart();
  assert.deepEqual((await (await request(discovery.jwks_uri)).json()).keys, keys);
  assert.deepEqual(await result(tokens.access_token, livePath), (await getNote(livePath)).body);
  const refresh = token => tokenRequest({ grant_type: 'refresh_token', refresh_token: token, resource });
  const refreshed = await refresh(tokens.refresh_token);
  assert.equal(refreshed.status, 200, await refreshed.clone().text());
  const next = await refreshed.json();
  execFileSync(process.execPath, ['dist/main.js', 'revoke-chatgpt', client_id], {
    env: { ...process.env, BRIDGE_CHATGPT_DATABASE: chatgpt.database },
  });
  assert.equal((await mcp(next.access_token, 'tools/list')).status, 401);
  await restart();
  assert.equal((await mcp(next.access_token, 'tools/list')).status, 401);
  const revoked = await refresh(next.refresh_token ?? tokens.refresh_token);
  assert.equal(revoked.status, 401);
  assert.equal((await revoked.json()).error, 'invalid_client');
});
