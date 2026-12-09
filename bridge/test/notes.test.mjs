import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createApp } from '../dist/app.js';

const branch = 'vault-notes';
const museToken = 'local-acceptance-test-token-not-a-secret';
const livePath = 'Notes/Live.md';
const largePath = 'Notes/Large.md';
const invisiblePath = 'Notes/Private.md';
const missingPath = 'Notes/Missing.md';
const symlinkPath = 'Notes/Link.md';
const initialText = '# 共有ノート\n';
// Its string length fits the whole-note limit, but its UTF-8 byte length does not.
const largeNote = Buffer.from('---\r\nstatus: test\r\n---\r\n# π🚲\\\r\n'.padEnd(262_144, 'x'));

async function fixture(t) {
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

  server = createServer(createApp({
    repo, branch, allowedPaths: [livePath, largePath, missingPath, symlinkPath], museToken,
  }));
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listening;
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  return {
    initialCommit,
    async getNote(path, { token = museToken, range = {} } = {}) {
      const url = new URL('/api/note', baseUrl);
      url.searchParams.set('path', path);
      for (const [key, value] of Object.entries(range)) url.searchParams.set(key, value);
      const headers = token === null ? {} : { authorization: `Bearer ${token}` };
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
