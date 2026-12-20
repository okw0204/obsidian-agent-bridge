import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { inflateSync } from 'node:zlib';
import { createApp } from '../dist/app.js';
import { isolatedMove } from '../dist/isolated-move.js';
import { moveNotes } from '../dist/obsidian-move.js';

const branch = 'vault-notes';

function readerEnv(root) {
  return {
    PATH: process.env.PATH, BRIDGE_GIT_DIR: root, BRIDGE_BRANCH: branch,
    BRIDGE_ALLOWED_NOTES: JSON.stringify([livePath]), BRIDGE_MUSE_TOKEN: museToken,
    BRIDGE_CHATGPT_ORIGIN: 'https://reader.example', BRIDGE_CHATGPT_DATABASE: join(root, 'oauth.sqlite'),
    BRIDGE_CHATGPT_CONNECTION_KEY: 'b'.repeat(64), BRIDGE_CHATGPT_REDIRECT_URI: 'https://client.example/callback',
  };
}

test('Public reader rejects missing HTTPS or write credentials before listening, without logging keys', async t => {
  const root = await mkdtemp(join(tmpdir(), 'reader-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '--quiet', '--bare', root]);
  for (const override of [{ BRIDGE_CHATGPT_ORIGIN: 'http://127.0.0.1:8788' },
  { BRIDGE_CHATGPT_WRITE: '1' }, { BRIDGE_MUSE_WRITE_TOKEN: 'c'.repeat(64) },
  { BRIDGE_ISOLATED_MOVE: '1' }]) {
    const child = spawn(process.execPath, ['dist/main.js', 'public-reader'], {
      timeout: 5000,
      env: { ...readerEnv(root), ...override },
    });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { output += data; });
    assert.deepEqual(await once(child, 'close'), [1, null]);
    assert.equal(output, 'Bridge の設定またはコマンド引数を確認してください。\n');
  }
});
const museToken = 'local-acceptance-test-token-not-a-secret';
const livePath = 'Notes/共有🚲.md';
const largePath = 'Notes/Large.md';
const invisiblePath = 'Notes/Private.md';
const archivedPrivatePath = 'Archive/Notes/Private.md';
const missingPath = 'Notes/Missing.md';
const symlinkPath = 'Notes/Link.md';
const relatedPath = 'Archive/関連 ノート.md';
const markdownTargets = [relatedPath, `../${relatedPath}`, '関連 ノート.md'];
const nestedLink = 'Sub/Target.md';
const nestedPath = `Notes/${nestedLink}`;
const unlinkedPath = 'Archive/Code.md';
const relatedText = '# 見出し\n\n共有する本文。\n';
const privateText = 'exclusive secret marker';
const initialText = '# 共有ノート\n';
const liveWithLinks = `${initialText}
[[Large|本文]] ![[Large#π]] [関連](../Archive/${encodeURIComponent('関連 ノート')}.md#heading)
[[関連 ノート#見出し]] [参照形式][related] [[Private|非公開]] [[Missing]] [[Link]]
[見えない](./Private.md) [外部](https://example.invalid/Archive/Code.md)
\`[[Code]]\` \\[[Code]] <!-- [[Code]] -->

\`\`\`md
[[Code]]
\`\`\`

[related]: </Archive/関連 ノート.md#heading>
`;
// Its string length fits the whole-note limit, but its UTF-8 byte length does not.
const tail = '\r\nLate Search Needle\r\n';
const largeNote = Buffer.from('---\r\nstatus: test\r\n---\r\n# π🚲\\\r\n'.padEnd(262_144 - tail.length, 'x') + tail);

const imagePath = 'Notes/pixel.png';
const jpegPath = 'Notes/motion.jpg';
const pdfPath = 'Notes/pages.pdf';
const hiddenImage = 'Notes/private.png';
const linkedSymlink = 'Notes/alias.png';
const pdfSymlink = 'Notes/alias.pdf';
const attachmentCases = [
  { args: { path: imagePath }, color: [255, 0, 0] },
  { args: { path: pdfPath, page: 2 }, color: [0, 0, 255] },
];
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC', 'base64');

function firstRgbPixel(encoded) {
  const bytes = Buffer.from(encoded, 'base64');
  assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.deepEqual([...bytes.subarray(24, 26)], [8, 2]);
  const data = [];
  for (let offset = 8; offset < bytes.length;) {
    const length = bytes.readUInt32BE(offset);
    if (bytes.toString('ascii', offset + 4, offset + 8) === 'IDAT') {
      data.push(bytes.subarray(offset + 8, offset + 8 + length));
    }
    offset += length + 12;
  }
  // For the first pixel, every PNG row filter predicts zero.
  return [...inflateSync(Buffer.concat(data)).subarray(1, 4)];
}

function twoPagePdf(paddingKiB = 37 * 1024) {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>',
    ...[5, 6].map(id => `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 50 50] /Contents ${id} 0 R >>`),
    ...['1 0 0', '0 0 1'].map(color => {
      const stream = `${color} rg 0 0 50 50 re f\n`;
      return `<< /Length ${stream.length} >>\nstream\n${stream}endstream`;
    }),
  ];
  // Match the size of the largest sampled Vault PDF without rendering thousands of pages.
  let pdf = `%PDF-1.4\n${`%${' '.repeat(1022)}\n`.repeat(paddingKiB)}`;
  const offsets = objects.map((object, index) => {
    const offset = pdf.length;
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  return `${pdf}xref\n0 7\n0000000000 65535 f \n${offsets.map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size 7 /Root 1 0 R >>\nstartxref\n${pdf.length}\n%%EOF\n`;
}

function initChatGPT(database) {
  execFileSync(process.execPath, ['dist/main.js', 'init-chatgpt'], {
    env: { PATH: process.env.PATH, BRIDGE_CHATGPT_DATABASE: database }, timeout: 5000,
  });
}

test('Startup and revocation never recreate missing or damaged OAuth state', async t => {
  const root = await mkdtemp(join(tmpdir(), 'oauth-recovery-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '--quiet', '--bare', root]);
  const env = readerEnv(root);
  const database = env.BRIDGE_CHATGPT_DATABASE;
  function expectRecovery(...args) {
    const result = spawnSync(process.execPath, ['dist/main.js', ...args], { encoding: 'utf8', timeout: 5000, env });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /OAuth.*復旧/);
    assert.doesNotMatch(result.stderr + result.stdout, /private marker|b{64}/);
  }
  for (const args of [['revoke-chatgpt', 'client'], ['public-reader']]) {
    expectRecovery(...args);
    await assert.rejects(access(database), { code: 'ENOENT' });
  }
  initChatGPT(database);
  const intact = await readFile(database);
  expectRecovery('init-chatgpt');
  assert.ok(intact.equals(await readFile(database)));
  for (const damage of ['', 'private marker', 'DELETE FROM secrets', 'DROP TABLE revoked',
    "INSERT INTO revoked VALUES ('')", "INSERT INTO records VALUES ('Client','id','private marker',NULL)",
    "INSERT INTO records VALUES ('Client','id','{}',NULL)",
    `INSERT INTO records VALUES ('Client','user','{"client_id":"user","token_endpoint_auth_method":"none","redirect_uris":["https://client.example/callback"]}',NULL);
     INSERT INTO records VALUES ('AccessToken','read','{"kind":"AccessToken","jti":"write","clientId":"user"}',4102444800000)`,
    `INSERT INTO records VALUES ('AccessToken','read','{"kind":"AccessToken","jti":"read","clientId":"lost"}',4102444800000)`]) {
    await writeFile(database, intact);
    if (damage === '' || damage === 'private marker') await writeFile(database, damage);
    else {
      const db = new DatabaseSync(database);
      db.exec(damage);
      db.close();
    }
    const before = await readFile(database);
    expectRecovery('public-reader');
    assert.ok(before.equals(await readFile(database)));
  }
});

const museWriteToken = 'local-write-acceptance-token-not-a-secret';
async function fixture(t, chatgptEnabled = false, extraPaths = [], allowedAttachments, writable = false, runMove, seed) {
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
  await mkdir(join(work, 'Archive'));
  await writeFile(join(work, livePath), initialText);
  await writeFile(join(work, largePath), largeNote);
  await writeFile(join(work, invisiblePath), privateText);
  await writeFile(join(work, relatedPath), relatedText);
  await writeFile(join(work, unlinkedPath), 'Only literal examples mention this note.');
  await symlink('Private.md', join(work, symlinkPath));
  if (allowedAttachments) {
    await writeFile(join(work, imagePath), png);
    await writeFile(join(work, pdfPath), twoPagePdf());
    if (allowedAttachments.includes(jpegPath)) {
      const jpeg = execFileSync('pdftoppm', ['-f', '1', '-l', '1', '-singlefile', '-scale-to', '1', '-jpeg', join(work, pdfPath)]);
      await writeFile(join(work, jpegPath), Buffer.concat([jpeg, Buffer.from('motion trailer')]));
    }
    await writeFile(join(work, hiddenImage), 'private attachment marker');
    await symlink('private.png', join(work, linkedSymlink));
    await symlink('pages.pdf', join(work, pdfSymlink));
  }
  if (seed) await seed(work);
  const initialCommit = commitWork('Publish initial notes');
  // Only the configured branch advances, not the remote's default branch.
  git(work, 'push', '--quiet', 'origin', `HEAD:refs/heads/${branch}`, 'HEAD:refs/heads/main');
  git(root, 'init', '--quiet', '--bare', repo);
  git(repo, 'remote', 'add', 'origin', remote);
  git(repo, '-c', 'fetch.unpackLimit=1000', 'fetch', '--quiet', 'origin', branch);

  server = createServer();
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listening;
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const chatgpt = chatgptEnabled ? {
    origin: baseUrl, database: join(root, 'oauth.sqlite'),
    connectionKey: 'b'.repeat(64), redirectUri: `${baseUrl}/client-callback`
  } : undefined;
  if (chatgpt) initChatGPT(chatgpt.database);
  const app = (excluded = [], overrides) => createApp({
    runMove: runMove ?? moveNotes.bind(null, join(root, 'scratch')),
    owner: writable ? { origin: baseUrl, userId: '12345', clientId: 'local-client', clientSecret: 'a'.repeat(40) } : undefined,
    repo, branch, allowedPaths: [livePath, largePath, missingPath, symlinkPath, unlinkedPath, relatedPath, ...extraPaths]
      .filter(path => !excluded.includes(path)), museToken, chatgpt,
    allowedAttachments, museWriteToken: writable ? museWriteToken : undefined, chatgptWrite: writable,
    ...overrides,
  });
  server.on('request', await app());

  async function restart(excluded, overrides) {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    server = createServer(await app(excluded, overrides));
    const ready = once(server, 'listening');
    server.listen(port, '127.0.0.1');
    await ready;
  }

  return {
    initialCommit,
    baseUrl, chatgpt,
    async enableMoves({ corrupt = false } = {}) {
      const vault = join(root, 'scratch');
      await mkdir(vault);
      await writeFile(join(root, 'obsidian'), `#!/usr/bin/env node
import { appendFileSync, readdirSync, readFileSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
const vault = ${JSON.stringify(vault)};
const [, , name, command, a, b] = process.argv;
if (name !== 'vault=scratch') process.exit(1);
const paths = readdirSync(vault, { recursive: true, withFileTypes: true }).filter(e => e.isFile())
  .map(e => join(e.parentPath, e.name).slice(vault.length + 1));
const files = paths.filter(p => p.endsWith('.md'));
if (files.includes(${JSON.stringify(invisiblePath)})) process.exit(1);
if (command === 'move') {
  renameSync(join(vault, a.slice(5)), join(vault, b.slice(3)));
  if (${corrupt}) appendFileSync(join(vault, b.slice(3)), 'unexpected change');
} else if (command === 'eval') {
  const notes = files.map(path => ({ path, text: readFileSync(join(vault, path), 'utf8') }));
  for (const note of notes) {
    const links = Array.from(note.text.matchAll(/\\[\\[([^|\\]]+)(?:\\|[^\\]]+)?\\]\\]/g), m => ({
      original: m[0], link: m[1], position: { start: { offset: m.index }, end: { offset: m.index + m[0].length } },
    }));
    const position = m => ({ start: { offset: m.index }, end: { offset: m.index + m[0].length } });
    const referenceLinks = Array.from(note.text.matchAll(/^\\[([^\\]]+)\\]: (\\S+)/gm),
      m => ({ id: m[1], link: m[2], position: position(m) }));
    const embeds = Array.from(note.text.matchAll(/!\\[.*?\\]\\(([^)]+)\\)/g),
      m => ({ original: m[0], link: m[1], position: position(m) }));
    const front = /^---\\nrelated: "(\\[\\[([^\\]]+)\\]\\])".*\\n---/.exec(note.text);
    note.cache = {
      headings: Array.from(note.text.matchAll(/^#+ (.+)$/gm), m => ({ heading: m[1] })),
      blocks: Object.fromEntries(Array.from(note.text.matchAll(/ \\^([\\w-]+)$/gm), m => [m[1], {}])),
      links: front ? links.filter(l => l.position.start.offset >= front[0].length) : links,
      referenceLinks, embeds, frontmatterPosition: front && position(front),
      frontmatterLinks: front && [{ original: front[1], link: front[2] }] };
  }
  const app = {
    vault: { adapter: { getBasePath: () => vault }, getMarkdownFiles: () => notes,
      getFiles: () => paths.map(path => ({ path })), read: file => file.text },
    metadataCache: {
      getFileCache: file => file.cache,
      getFirstLinkpathDest(name, source) {
        name = decodeURIComponent(name);
        if (name.startsWith('.')) name = join(dirname(source), name);
        const path = paths.find(p => p === name || p === name + '.md') ?? paths.find(p => p.endsWith('/' + name + '.md'));
        return path && { path };
      },
    },
  };
  const output = await runInNewContext(a.slice(5), { app, require: createRequire(import.meta.url) });
  console.log('=> ' + output);
} else process.exit(1);`, { mode: 0o700 });
      const previous = process.env.PATH;
      process.env.PATH = root + ':' + previous;
      t.after(() => { process.env.PATH = previous; });
    },
    restart,
    async rebuild() {
      const fresh = {
        repo: join(root, 'new.git'), museToken: 'c'.repeat(64), museWriteToken: 'd'.repeat(64),
        chatgpt: { ...chatgpt, database: join(root, 'new.sqlite'), connectionKey: 'e'.repeat(64) },
        owner: { origin: baseUrl, userId: '12345', clientId: 'local-client', clientSecret: 'f'.repeat(40) },
      };
      git(root, 'init', '--quiet', '--bare', fresh.repo);
      git(fresh.repo, 'remote', 'add', 'origin', remote);
      git(fresh.repo, 'fetch', '--quiet', 'origin', `refs/heads/${branch}`);
      initChatGPT(fresh.chatgpt.database);
      await restart([], fresh);
      return { baseUrl, ...fresh };
    },
    getNote: (path, { range = {}, ...options } = {}) => get('/api/note', { path, ...range }, options),
    get,
    async publish(path, text, sync = false) {
      if (sync) git(work, 'pull', '--ff-only', '--quiet', 'origin', branch);
      if (text === undefined) await rm(join(work, path));
      else {
        const file = join(work, path);
        await mkdir(dirname(file), { recursive: true });
        await writeFile(file, text);
      }
      const commit = commitWork('Update shared note');
      git(work, 'push', '--quiet', 'origin', `HEAD:refs/heads/${branch}`);
      return commit;
    },
    remoteHead: () => git(remote, 'rev-parse', `refs/heads/${branch}`),
    remoteGit: (...args) => git(remote, ...args),
    remoteBytes: (commit, path) => execFileSync('git', ['show', `${commit}:${path}`], {
      cwd: remote, env: gitEnv, maxBuffer: 10 * 1024 * 1024,
    }),
    serviceGit: (...args) => git(repo, ...args),
    async receivePack(script) {
      const wrapper = join(root, 'receive-pack');
      await writeFile(wrapper, `#!/bin/sh\n${script}\n`, { mode: 0o700 });
      git(repo, 'config', 'remote.origin.receivepack', wrapper);
    },
    async auditTrackingUpdate() {
      await writeFile(join(repo, 'hooks', 'reference-transaction'), `#!/bin/sh
if [ "$1" = committed ]; then
  while read -r old new ref; do
    if [ "$ref" = refs/remotes/origin/${branch} ]; then
      printf '%s\\n' "$new" > tracking-update
    fi
  done
fi
`, { mode: 0o700 });
      return async () => (await readFile(join(repo, 'tracking-update'), 'utf8')).trim();
    },
    async postReceive(script) {
      await writeFile(join(remote, 'hooks', 'post-receive'), `#!/bin/sh\n${script}\n`, { mode: 0o700 });
    },
    breakJournal: () => writeFile(join(repo, 'bridge-edit.json'), '{"edit":'),
    breakPending: () => writeFile(join(repo, 'refs/bridge/pending'), 'private marker\n'),
    async corruptText(byte) {
      const file = join(repo, 'bridge-edit.json');
      const bytes = await readFile(file);
      bytes[bytes.indexOf('中断')] = byte;
      await writeFile(file, bytes);
    },
    async interrupt(command) {
      const gitPath = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
      await writeFile(join(root, 'git'), `#!/bin/sh
if [ "$1" = "${command}" ] || [ "$3" = "${command}" ]; then kill -KILL "$PPID"; exit 1; fi
exec "${gitPath}" "$@"
`, { mode: 0o700 });
      const child = spawn(process.execPath, ['--input-type=module', '-e', `
        import { createApp } from ${JSON.stringify(new URL('../dist/app.js', import.meta.url).href)};
        const app = await createApp(${JSON.stringify({ repo, branch, allowedPaths: [livePath], museToken, museWriteToken })});
        const server = app.listen(0, '127.0.0.1', () => process.send(server.address().port));
      `], { env: { ...process.env, PATH: root + ':' + process.env.PATH }, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
      t.after(() => child.kill());
      const exit = once(child, 'exit');
      const [port] = await Promise.race([once(child, 'message'), exit]);
      await assert.rejects(fetch(`http://127.0.0.1:${port}/api/notes/edit`, {
        method: 'POST', headers: { authorization: `Bearer ${museWriteToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ commit: initialCommit, operations: [{ op: 'append', path: livePath, text: '中断' }] }),
        signal: AbortSignal.timeout(5000),
      }));
      assert.deepEqual(await exit, [null, 'SIGKILL']);
    },
    async retry(retry, token = museWriteToken) {
      const response = await fetch(`${baseUrl}/api/notes/edit`, {
        method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ retry }),
      });
      return { status: response.status, body: await response.json() };
    },
    async edit(commit, operations, token = museWriteToken, resolve, requestId) {
      const response = await fetch(`${baseUrl}/api/notes/edit`, {
        method: 'POST', headers: { connection: 'close', authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ commit, operations, resolve, requestId }),
      });
      return { status: response.status, body: await response.json() };
    },
    disconnectRemote: () => rename(remote, join(root, 'disconnected.git')),
    reconnectRemote: () => rename(join(root, 'disconnected.git'), remote),
    excludedBlob() {
      const oid = git(work, 'rev-parse', `HEAD:${invisiblePath}`);
      return join(repo, 'objects', oid.slice(0, 2), oid.slice(2));
    },
  };

  async function get(route, params = {}, { token = museToken } = {}) {
    const url = new URL(route, baseUrl);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    const headers = { connection: 'close', ...(token === null ? {} : { authorization: `Bearer ${token}` }) };
    const response = await fetch(url, { headers, signal: AbortSignal.timeout(5_000) });
    return { status: response.status, body: response.ok ? await response.json() : await response.text() };
  }
}

test('Muse moves a note and repairs heading and block links without copying private notes', async t => {
  const shadow = `Archive/${livePath}`;
  const { enableMoves, edit, publish, remoteGit, remoteHead } = await fixture(t, false, [shadow], undefined, true);
  await enableMoves();
  await publish(shadow, initialText);
  await publish(livePath, initialText + '本文 ^id\n');
  const commit = await publish(relatedPath, '[[Notes/共有🚲#共有ノート|別名]] [[Notes/共有🚲#^id]] [[Future]]');
  const move = { op: 'move', path: livePath, to: missingPath };
  assert.equal((await edit(commit, [{ ...move, to: invisiblePath }])).status, 404);
  assert.equal((await edit(commit, [{ ...move, command: 'delete' }])).status, 400);
  assert.equal((await edit(commit, [{ ...move, to: relatedPath }])).status, 409);
  assert.equal(remoteHead(), commit);
  const result = await edit(commit, [move]);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(remoteGit('show', `${branch}:${missingPath}`), initialText + '本文 ^id');
  assert.match(remoteGit('show', `${branch}:${relatedPath}`),
    /^\[\[(?:\.\.\/)?Notes\/Missing#共有ノート\|別名\]\] \[\[(?:\.\.\/)?Notes\/Missing#\^id\]\] \[\[Future\]\]$/);
  assert.equal(remoteGit('show', `${branch}:${invisiblePath}`), privateText);
});

test('Moving preserves attachment and reference links and ignores a duplicate in a YAML comment', async t => {
  const to = 'Archive/New.md';
  const { enableMoves, publish, edit, remoteGit } = await fixture(t, false, [to], [imagePath], true);
  await enableMoves();
  const front = '---\nrelated: "[[Future]]" # [[Future]]\n---\n';
  await publish(livePath, front + '# Title\n![image](./pixel.png)');
  const commit = await publish(relatedPath, '[Read][id]\n\n[id]: ../Notes/共有🚲.md#Title');
  const result = await edit(commit, [{ op: 'move', path: livePath, to }]);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(remoteGit('show', `${branch}:${to}`), front + '# Title\n![image](../Notes/pixel.png)');
  assert.equal(remoteGit('show', `${branch}:${relatedPath}`), '[Read][id]\n\n[id]: ./New.md#Title');
  assert.equal(remoteGit('rev-parse', `${branch}:${imagePath}`), remoteGit('rev-parse', `${commit}:${imagePath}`));
});

test('A new same-name candidate pins the original target even if the CLI still picks it', async t => {
  const to = 'Z/共有🚲.md';
  const { enableMoves, publish, edit, remoteGit } = await fixture(t, false, [to], undefined, true);
  await enableMoves();
  const commit = await publish(unlinkedPath, '[[共有🚲]]');
  const result = await edit(commit, [{ op: 'move', path: relatedPath, to }]);
  assert.equal(result.status, 200);
  assert.equal(remoteGit('show', `${branch}:${unlinkedPath}`), '[[../Notes/共有🚲]]');
});

test('Official Obsidian CLI preserves references through REST and Git',
  { skip: !process.env.BRIDGE_TEST_MOVE_VAULT && process.env.BRIDGE_TEST_ISOLATED_MOVE !== '1' }, async t => {
    const to = 'Archive/Renamed.md';
    const shadow = `Other/${livePath}`;
    const runMove = process.env.BRIDGE_TEST_ISOLATED_MOVE === '1'
      ? isolatedMove : moveNotes.bind(null, process.env.BRIDGE_TEST_MOVE_VAULT);
    const { publish, edit, remoteGit } = await fixture(t, false, [to, shadow], [imagePath], true, runMove);
    await publish(shadow, initialText);
    const front = '---\nrelated: "[[Future]]" # [[Future]]\n---\n';
    await publish(livePath, front + '# Title\n本文 ^id\n\n![image](./pixel.png)');
    const commit = await publish(relatedPath,
      '---\nrelated: ["[[Notes/共有🚲]]"]\n---\n[[Notes/共有🚲#^id]]\n\n[Read][id]\n\n[id]: ../Notes/共有🚲.md#Title');
    const result = await edit(commit, [{ op: 'move', path: livePath, to }]);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    const moved = remoteGit('show', `${branch}:${to}`);
    assert.ok(moved.startsWith(front));
    const image = /!\[image\]\(([^)]+)\)/.exec(moved)?.[1];
    assert.ok(image);
    // A unique basename is also a valid Obsidian destination.
    const resolved = image === 'pixel.png' ? imagePath : image.startsWith('.') ? join(dirname(to), image) : image;
    assert.equal(resolved, imagePath);
    const updated = remoteGit('show', `${branch}:${relatedPath}`);
    assert.match(updated, /^---\nrelated: \["\[\[[^\n]*Renamed\]\]"\]\n---\n/);
    assert.match(updated, /Renamed.*#\^id[\s\S]*Renamed.*#Title/);
  });

test('An isolated move publishes a folder-qualified shorthand and asks about ambiguous suffixes',
  { skip: process.env.BRIDGE_TEST_ISOLATED_MOVE !== '1' }, async t => {
    const path = 'Notes/Project/Old.md';
    const other = 'Other/Project/Old.md';
    const to = 'Archive/New.md';
    const { publish, edit, remoteHead, remoteGit } = await fixture(t, false, [path, other, to], [], true, isolatedMove);
    await publish(path, '# Old');
    await publish(other, '# Other');
    const commit = await publish(relatedPath, '[[Project/Old]]');
    const operations = [{ op: 'move', path, to }];
    const ambiguous = await edit(commit, operations);
    assert.equal(ambiguous.body.error, 'link_confirmation_required');
    assert.equal(remoteHead(), commit);
    const unique = await publish(other);
    const result = await edit(unique, operations);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(remoteGit('show', `${branch}:${to}`), '# Old');
    assert.match(remoteGit('show', `${branch}:${relatedPath}`), /^\[\[(?:Archive\/|\.\/)?New\]\]$/);
  });

test('An isolated worker cannot publish unrelated content by reporting a successful move', async t => {
  const bin = await mkdtemp(join(tmpdir(), 'worker-'));
  const previous = process.env.PATH;
  t.after(async () => {
    process.env.PATH = previous;
    await rm(bin, { recursive: true, force: true });
  });
  await writeFile(join(bin, 'bridge-isolated-move'), `#!/usr/bin/env node
let data = '';
for await (const chunk of process.stdin) data += chunk;
const { notes, move } = JSON.parse(data.split('\\n')[0]);
const result = new Map(notes);
result.set(move.to, result.get(move.path) + 'unexpected');
result.delete(move.path);
console.log(JSON.stringify([...result]));
`, { mode: 0o700 });
  process.env.PATH = bin + ':' + previous;
  const { initialCommit, edit, remoteHead } = await fixture(t, false, [], [], true, isolatedMove);
  const result = await edit(initialCommit, [{ op: 'move', path: livePath, to: missingPath }]);
  assert.equal(result.status, 503);
  assert.equal(remoteHead(), initialCommit);
});

test('Unexpected changes on Obsidian reread never reach the shared branch', async t => {
  const { enableMoves, edit, remoteHead, initialCommit } = await fixture(t, false, [], undefined, true);
  await enableMoves({ corrupt: true });
  const result = await edit(initialCommit, [{ op: 'move', path: livePath, to: missingPath }]);
  assert.equal(result.status, 503);
  assert.equal(remoteHead(), initialCommit);
});

test('An ambiguous same-name link asks for clarification before sending', async t => {
  const other = 'Other/共有🚲.md';
  const { enableMoves, publish, edit, remoteHead } = await fixture(t, false, [other], undefined, true);
  await enableMoves();
  await publish(other, initialText);
  const commit = await publish(relatedPath, '[[共有🚲#共有ノート]]');
  const result = await edit(commit, [{ op: 'move', path: livePath, to: missingPath }]);
  assert.equal(result.status, 409);
  assert.equal(result.body.error, 'link_confirmation_required');
  assert.ok(result.body.question.includes(relatedPath) && result.body.question.includes('共有🚲'));
  assert.equal(remoteHead(), commit);
});

for (const count of [9, 10]) test(`Move counts ${count} notes including related changes`, async t => {
  const paths = Array.from({ length: count - 1 }, (_, i) => `Archive/Ref${i}.md`);
  const to = 'Archive/Moved.md';
  const isolated = process.env.BRIDGE_TEST_ISOLATED_MOVE === '1';
  const { enableMoves, initialCommit, edit, remoteHead, baseUrl, remoteGit } =
    await fixture(t, false, [...paths, to], undefined, true, isolated ? isolatedMove : undefined);
  if (!isolated) await enableMoves();
  const created = await edit(initialCommit, paths.map(path => ({ op: 'create', path, text: '[[Notes/共有🚲]]' })));
  const commit = created.body.commit;
  const moved = await edit(commit, [{ op: 'move', path: livePath, to }]);
  if (count === 10) {
    assert.equal(moved.body.error, 'approval_required');
    assert.equal(remoteHead(), commit);
    const { open, decide } = await ownerLogin(t, baseUrl);
    const { ticket, html } = await open();
    assert.ok(html.includes(to) && html.includes(paths.at(-1)));
    assert.equal((await decide(ticket, 'approve')).status, 200);
  } else assert.equal(moved.status, 200);
  assert.equal(remoteGit('show', `${branch}:${to}`), initialText.trim());
  for (const path of paths) assert.match(remoteGit('show', `${branch}:${path}`), /Moved/);
});

test('Muse publishes an isolated batch and rejects stale, excluded and read-only edits', async t => {
  const { initialCommit, edit, getNote, remoteHead, remoteGit, remoteBytes, publish } = await fixture(t, false, [], undefined, true);
  const operations = [
    { op: 'create', path: missingPath, text: '# 新規\r\n\\本文\r\n' },
    { op: 'append', path: livePath, text: '追記\n' },
    { op: 'replace', path: largePath, start: 13, end: 17, text: 'provisional' },
    { op: 'replace', path: largePath, start: 13, end: 26, text: '新規\r\n' },
  ];
  assert.equal((await edit(initialCommit, operations, museToken)).status, 403);
  for (const path of [invisiblePath, symlinkPath]) {
    assert.equal((await edit(initialCommit, [...operations, { op: 'create', path, text: 'no' }])).status, 404);
    assert.equal(remoteHead(), initialCommit);
  }
  const huge = Buffer.concat([largeNote, Buffer.alloc(8.25 * 1024 * 1024, 'x')]);
  await publish(largePath, huge);
  const latest = await publish(relatedPath, 'PC 先行更新\n');
  assert.equal((await edit(initialCommit, operations)).status, 409);
  const [a, b] = await Promise.all([edit(latest, operations), edit(latest, operations)]);
  assert.deepEqual([a.status, b.status].sort(), [200, 409]);
  const { commit, source } = (a.status === 200 ? a : b).body;
  assert.equal(source, 'muse');
  assert.equal(remoteHead(), commit);
  assert.equal(remoteGit('rev-parse', `${commit}^`), latest);
  assert.equal(remoteGit('show', `${commit}:${invisiblePath}`), privateText);
  assert.equal(remoteGit('rev-parse', 'refs/heads/main'), initialCommit);
  assert.deepEqual(remoteGit('diff', '--name-only', '-z', latest, commit).split('\0').filter(Boolean).sort(),
    [largePath, livePath, missingPath].sort());
  assert.equal((await getNote(missingPath)).body.text, operations[0].text);
  assert.equal((await getNote(livePath)).body.text, `${initialText}追記\n`);
  const actual = remoteBytes(commit, largePath);
  assert.deepEqual(actual, Buffer.concat([Buffer.from('---\r\nstatus: 新規'), huge.subarray(17)]));
  assert.equal((await edit(commit, [{ op: 'replace', path: livePath, start: 3, end: 3, text: 'no' }])).status, 416);
  assert.partialDeepStrictEqual(await edit(commit, [{ op: 'replace', path: livePath, start: 0, end: Buffer.byteLength(`${initialText}追記\n`), text: '---\nstatus: test\n---\n' }]),
    { status: 409, body: { error: 'approval_required' } });
  assert.equal(remoteHead(), commit);
});

test('Approval recognizes body text after an empty Properties block', async t => {
  const { edit, publish, remoteHead } = await fixture(t, false, [], undefined, true);
  const text = '---\r\n---\r\n本文\r\n---\r\n';
  const commit = await publish(livePath, text);
  assert.partialDeepStrictEqual(await edit(commit, [{ op: 'replace', path: livePath, start: 10, end: Buffer.byteLength(text), text: '' }]),
    { status: 409, body: { error: 'approval_required' } });
  assert.equal(remoteHead(), commit);
});

test('A normal push refuses a rewind between the last fetch and the remote advertisement', async t => {
  const { initialCommit, edit, publish, remoteHead, receivePack, get } = await fixture(t, false, [], undefined, true);
  const commit = await publish(livePath, 'PC update\n');
  await receivePack(`git -C "$1" update-ref refs/heads/${branch} ${initialCommit} ${commit} || exit 1
exec git receive-pack "$@"`);
  assert.deepEqual(await edit(commit, [{ op: 'append', path: livePath, text: 'AI update\n' }]),
    { status: 409, body: { error: 'revision_changed' } });
  assert.equal(remoteHead(), initialCommit);
  const { candidate } = (await get('/api/proposal')).body;
  assert.equal((await get('/api/proposal', { candidate, path: livePath })).body.text, 'PC update\nAI update\n');
});

test('A published edit is reported as superseded when the shared note changes before confirmation', async t => {
  const { initialCommit, edit, remoteHead, remoteGit, getNote, postReceive } = await fixture(t, false, [], undefined, true);
  await postReceive(`read -r old new ref
tree=$(git rev-parse "$old^{tree}") || exit 1
next=$(git -c user.name=PC -c user.email=pc@example.invalid commit-tree "$tree" -p "$new" -m "PC follow-up") || exit 1
git update-ref "$ref" "$next" "$new"`);
  const result = await edit(initialCommit, [{ op: 'append', path: livePath, text: 'AI update\n' }]);
  assert.equal(result.status, 200);
  assert.equal(result.body.commit, remoteGit('rev-parse', `${remoteHead()}^`));
  assert.equal(result.body.superseded, true);
  assert.deepEqual(result.body.paths, [livePath]);
  assert.equal(result.body.source, 'muse');
  assert.equal(remoteGit('show', `${result.body.commit}:${livePath}`), `${initialText}AI update`);
  assert.equal((await getNote(livePath)).body.text, initialText);
});

test('Approval counts changed notes instead of operations', async t => {
  const paths = Array.from({ length: 10 }, (_, i) => `Notes/batch-${i}.md`);
  const { initialCommit, edit, getNote, remoteHead, auditTrackingUpdate } = await fixture(t, false, paths, undefined, true);
  const trackingUpdate = await auditTrackingUpdate();
  const create = paths.map(path => ({ op: 'create', path, text: '# new\n' }));
  const nine = await edit(initialCommit, [...create.slice(0, 9), { op: 'append', path: paths[0], text: 'more\n' },
  { op: 'append', path: livePath, text: '' }]);
  assert.equal(nine.status, 200);
  assert.deepEqual(nine.body.paths, paths.slice(0, 9));
  assert.equal(await trackingUpdate(), nine.body.commit);
  assert.equal((await getNote(paths[0])).body.text, '# new\nmore\n');
  assert.equal((await getNote(paths[9])).status, 404);
  const ten = [...paths.slice(0, 9).map(path => ({ op: 'append', path, text: 'more' })), create[9]];
  assert.partialDeepStrictEqual(await edit(nine.body.commit, ten), { status: 409, body: { error: 'approval_required' } });
  assert.equal(remoteHead(), nine.body.commit);
});

test('An unpublished proposal survives restart and blocks edits but not shared or candidate reads', async t => {
  const { initialCommit, edit, get, getNote, restart, remoteHead } = await fixture(t, false, [], undefined, true);
  const merge = { op: 'merge', path: livePath, from: relatedPath, text: '統合後\n' };
  assert.equal((await edit(initialCommit, [{ ...merge, from: invisiblePath }])).status, 404);
  assert.equal((await edit(initialCommit, [{ ...merge, approved: true }])).status, 400);
  const quote = await edit(initialCommit, [{ op: 'append', path: livePath, text: relatedText }]);
  assert.equal(quote.status, 200);
  const { commit } = quote.body;
  assert.equal((await edit(commit, [merge])).body.error, 'approval_required');
  await restart();
  assert.equal((await edit(commit, [{ op: 'append', path: livePath, text: '別案' }])).body.error, 'approval_pending');
  assert.equal((await getNote(livePath)).body.text, initialText + relatedText);
  assert.equal((await getNote(relatedPath)).body.text, relatedText);
  const { body: proposal } = await get('/api/proposal');
  assert.equal(proposal.base, commit);
  assert.equal(proposal.status, 'pending');
  assert.deepEqual(proposal.paths, [relatedPath, livePath]);
  const args = { path: livePath, candidate: proposal.candidate };
  assert.equal((await get('/api/proposal', args)).body.text, merge.text);
  const range = await get('/api/proposal', { ...args, offset: 3, limit: 3 });
  assert.equal(Buffer.from(range.body.data, 'base64').toString(), '合');
  assert.equal((await get('/api/proposal', { ...args, path: relatedPath })).body.deleted, true);
  assert.equal((await get('/api/proposal', { ...args, path: invisiblePath })).status, 404);
  assert.equal((await get('/api/proposal', { ...args, candidate: commit })).status, 409);
  assert.equal((await get('/api/proposal', args, { token: null })).status, 401);
  assert.equal(remoteHead(), commit);
});

// Exercise the full browser redirects and session checks. Only GitHub's two HTTPS responses are local.
async function ownerLogin(t, baseUrl) {
  const request = (path, cookie = '') => fetch(new URL(path, baseUrl), { headers: { cookie, connection: 'close' }, redirect: 'manual' });
  const cookies = response => response.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (String(url) === 'https://github.com/login/oauth/access_token') {
      return Response.json({ access_token: 'local-test', token_type: 'bearer' });
    }
    if (String(url) === 'https://api.github.com/user') return Response.json({ id: userId });
    return realFetch(url, options);
  });
  let userId = 98765;
  async function login() {
    const start = await request('/owner/login');
    const authorize = new URL(start.headers.get('location'));
    assert.equal(authorize.origin, 'https://github.com');
    assert.equal(authorize.searchParams.get('code_challenge_method'), 'S256');
    const callback = new URL(authorize.searchParams.get('redirect_uri'));
    callback.searchParams.set('code', 'test-code');
    callback.searchParams.set('state', authorize.searchParams.get('state'));
    assert.equal((await request(callback)).status, 403);
    const result = await request(callback, cookies(start));
    assert.equal((await request(callback, cookies(start))).status, 403);
    return result;
  }
  assert.equal((await login()).status, 403);
  userId = 12345;
  const response = await login();
  assert.equal(response.status, 303);
  const cookie = cookies(response);
  return {
    history: (commit = '') => request(`/owner/history${commit ? `/${commit}` : ''}`, cookie),
    async open() {
      const page = await request('/owner', cookie);
      const html = await page.text();
      assert.equal(page.status, 200);
      return { html, ticket: /name="ticket" value="([^"]+)"/.exec(html)?.[1] };
    },
    decide(ticket, action, origin = baseUrl) {
      return fetch(`${baseUrl}/owner/decision`, {
        method: 'POST', headers: { cookie, origin, connection: 'close' },
        body: new URLSearchParams({ ticket, action })
      });
    },
  };
}

test('The owner can trace one request across batches without confusing later edits with the published changes', async t => {
  const { edit, initialCommit, baseUrl, publish, restart, remoteHead } = await fixture(t, false, [], undefined, true);
  const first = await edit(initialCommit, [{ op: 'append', path: livePath, text: '<first>\n' }]);
  const { requestId, commit } = first.body;
  assert.match(requestId, /^[a-f0-9]{64}$/);
  const other = await edit(commit, [{ op: 'append', path: relatedPath, text: 'separate request' }]);
  const second = await edit(other.body.commit, [
    { op: 'append', path: livePath, text: 'second\n' },
    { op: 'append', path: relatedPath, text: '' },
  ], undefined, undefined, requestId);
  assert.equal(second.body.requestId, requestId);
  const pc = await publish(livePath, 'PC update', true);
  await restart();
  assert.equal((await fetch(`${baseUrl}/owner/history`, { headers: { authorization: `Bearer ${museWriteToken}` } })).status, 401);
  const { history, open } = await ownerLogin(t, baseUrl);
  assert.match((await open()).html, /href="\/owner\/history"/);
  const list = await (await history()).text();
  const group = list.split('<section>').find(section => section.includes(requestId)).split('</section>')[0];
  assert.ok(group.includes(`/owner/history/${commit}`));
  assert.ok(group.includes(`/owner/history/${second.body.commit}`));
  assert.ok(!group.includes(other.body.commit));
  const original = await (await history(commit)).text();
  assert.ok(original.includes(initialCommit) && original.includes(commit));
  assert.match(original, /共有ノート\n<\/code>[\s\S]*共有ノート\n&lt;first&gt;\n<\/code>/);
  assert.match(original, /後続変更[\s\S]*PC update/);
  assert.ok(original.includes(pc));
  assert.doesNotMatch(original, /second|<first>|<form/);
  const updated = await (await history(second.body.commit)).text();
  assert.match(updated, /&lt;first&gt;\n<\/code>[\s\S]*&lt;first&gt;\nsecond\n<\/code>/);
  assert.doesNotMatch(updated, /separate request/);
  assert.equal((await history(pc)).status, 404);
  assert.equal(remoteHead(), pc);
});

test('The owner can inspect pre-request-ID Bridge edits with plain messages and UUID batch IDs', async t => {
  const { initialCommit, baseUrl, publish, remoteGit, edit } = await fixture(t, false, [], undefined, true);
  const firstTree = await publish(livePath, '旧版の通常編集');
  const secondTree = await publish(livePath, '旧版の承認済み編集');
  const legacy = (tree, parent, message) => remoteGit('-c', 'user.name=Obsidian Bridge',
    '-c', 'user.email=bridge@users.noreply.github.com', 'commit-tree', `${tree}^{tree}`, '-p', parent, '-m', message);
  const first = legacy(firstTree, initialCommit, 'Publish note edit (chatgpt)');
  const id = 'f4263b3f-8c4d-488b-a431-d32f60e96d20';
  const second = legacy(secondTree, first, JSON.stringify({ source: 'muse', branch, reasons: [], merges: [], id }));
  remoteGit('update-ref', `refs/heads/${branch}`, second, secondTree);
  const next = await edit(second, [{ op: 'append', path: livePath, text: '別依頼' }], undefined, undefined, first);
  assert.equal(next.status, 200);
  const { history } = await ownerLogin(t, baseUrl);
  const list = await (await history()).text();
  const group = list.split('<section>').find(section => section.includes(`/owner/history/${first}`));
  assert.ok(!group.includes(next.body.commit) && !group.includes(`/owner/history/${second}`));
  assert.ok(list.includes(`/owner/history/${first}`) && list.includes(`/owner/history/${second}`));
  assert.match(await (await history(first)).text(), /ChatGPT[\s\S]*共有ノート[\s\S]*旧版の通常編集/);
  const html = await (await history(second)).text();
  assert.ok(html.includes(id));
  assert.match(html, /旧版の通常編集[\s\S]*旧版の承認済み編集/);
});

test('History follows moves after restart without substituting a new note at the old path', async t => {
  const destination = 'Archive/移動先.md';
  const { edit, enableMoves, initialCommit, baseUrl, restart, publish } =
    await fixture(t, false, [destination], undefined, true);
  await enableMoves();
  const first = await edit(initialCommit, [{ op: 'append', path: livePath, text: '最初の追記' }]);
  const moved = await edit(first.body.commit, [{ op: 'move', path: livePath, to: missingPath }]);
  assert.equal(moved.status, 200);
  const renamed = await edit(moved.body.commit, [{ op: 'move', path: missingPath, to: destination }]);
  assert.equal(renamed.status, 200);
  const last = await publish(destination, '移動後の PC 編集', true);
  await publish(livePath, '別のノート');
  await restart();
  const owner = await ownerLogin(t, baseUrl);
  const html = await (await owner.history(first.body.commit)).text();
  assert.match(html, /最初の追記[\s\S]*移動先\.md[\s\S]*移動後の PC 編集/);
  assert.ok(html.includes(`最終変更：<code>${last}</code>`));
  assert.doesNotMatch(html, /別のノート/);
  await restart([destination]);
  const restricted = await (await ownerLogin(t, baseUrl)).history(first.body.commit);
  assert.equal(restricted.status, 403);
  assert.doesNotMatch(await restricted.text(), /移動先\.md|移動後の PC 編集/);
});

test('History makes a final newline visible when it is the only change', async t => {
  const { edit, publish, baseUrl } = await fixture(t, false, [], undefined, true);
  const before = await publish(livePath, '末尾');
  const { body } = await edit(before, [{ op: 'append', path: livePath, text: '\n' }]);
  const { history } = await ownerLogin(t, baseUrl);
  const html = await (await history(body.commit)).text();
  assert.match(html, /変更前<\/h3>[\s\S]*末尾に改行なし[\s\S]*変更後（反映時）[\s\S]*末尾\n/);
  assert.equal(html.match(/末尾に改行なし/g).length, 1);
  const cr = await publish(livePath, '末尾\r', true);
  const changed = await edit(cr, [{ op: 'append', path: livePath, text: '\n' }]);
  const crlf = await (await history(changed.body.commit)).text();
  assert.match(crlf, /末尾の改行：CR<\/small>[\s\S]*末尾の改行：CRLF<\/small>/);
});

test('A merge restoring the published text still counts as a later change', async t => {
  const { initialCommit, baseUrl, edit, publish, remoteGit, remoteHead } = await fixture(t, false, [], undefined, true);
  const { commit } = (await edit(initialCommit, [{ op: 'append', path: livePath, text: 'AI' }])).body;
  const pc = await publish(livePath, 'PC', true);
  const make = (...args) => remoteGit('-c', 'user.name=PC', '-c', 'user.email=pc@example.invalid',
    'commit-tree', `${commit}^{tree}`, ...args, '-m', 'PC');
  const side = make('-p', commit);
  const merge = make('-p', pc, '-p', side);
  remoteGit('update-ref', `refs/heads/${branch}`, merge, pc);
  const html = await (await (await ownerLogin(t, baseUrl)).history(commit)).text();
  assert.match(html, /後続変更があります/);
  assert.ok(html.includes(`最終変更：<code>${remoteHead()}</code>`));
});

test('Muse can continue a request even when the owner approves before the first proposal lookup', async t => {
  const { initialCommit, baseUrl, edit, remoteHead } = await fixture(t, false, [], undefined, true);
  const result = await edit(initialCommit, [{ op: 'delete', path: relatedPath }]);
  assert.equal(result.status, 409);
  assert.equal(result.body.error, 'approval_required');
  const { requestId } = result.body;
  assert.match(requestId, /^[a-f0-9]{64}$/);
  const owner = await ownerLogin(t, baseUrl);
  assert.equal((await owner.decide((await owner.open()).ticket, 'approve')).status, 200);
  const first = remoteHead();
  const other = await edit(first, [{ op: 'create', path: missingPath, text: '別の依頼' }]);
  const next = await edit(other.body.commit, [{ op: 'append', path: livePath, text: '続き' }], undefined, undefined, requestId);
  assert.equal(next.status, 200);
  const list = await (await owner.history()).text();
  const group = list.split('<section>').find(section => section.includes(requestId)).split('</section>')[0];
  assert.ok(group.includes(first) && group.includes(next.body.commit) && !group.includes(other.body.commit));
});

test('History excludes unpublished drafts and protects notes removed from the allowlist', async t => {
  const { initialCommit, baseUrl, edit, get, restart, publish, remoteHead } = await fixture(t, false, [], undefined, true);
  const created = await edit(initialCommit, [{ op: 'create', path: missingPath, text: 'created' }]);
  const { commit, requestId } = created.body;
  const deletion = await edit(commit, [{ op: 'delete', path: missingPath }], undefined, undefined, requestId);
  assert.equal(deletion.body.error, 'approval_required');
  assert.equal(deletion.body.requestId, requestId);
  const pending = (await get('/api/proposal')).body;
  assert.equal(pending.requestId, requestId);
  const owner = await ownerLogin(t, baseUrl);
  assert.equal((await owner.history(pending.candidate)).status, 404);
  assert.match(await (await owner.history(commit)).text(), /ファイルなし[\s\S]*created[\s\S]*後続変更はありません/);
  assert.equal((await owner.decide((await owner.open()).ticket, 'approve')).status, 200);
  const deleted = remoteHead();
  await publish(missingPath, 'restored', true);
  const removed = await publish(missingPath, undefined);
  const html = await (await owner.history(deleted)).text();
  assert.match(html, /created[\s\S]*ファイルなし[\s\S]*後続変更後/);
  assert.ok(html.includes(removed));
  await restart([missingPath]);
  const restricted = await (await ownerLogin(t, baseUrl)).history(deleted);
  assert.equal(restricted.status, 403);
  assert.doesNotMatch(await restricted.text(), /Missing\.md|created/);
});

test('Only the logged-in owner can send the exact proposal shown, once', async t => {
  const { edit, get, getNote, baseUrl, initialCommit, remoteHead, remoteGit } = await fixture(t, false, [], undefined, true);
  const text = '<script>not markup</script>\n';
  const ops = [{ op: 'merge', from: relatedPath, path: livePath, text }];
  assert.equal((await edit(initialCommit, ops)).body.error, 'approval_required');
  const anonymous = await fetch(`${baseUrl}/owner`, { headers: { authorization: `Bearer ${museWriteToken}` } });
  assert.doesNotMatch(await anonymous.text(), /共有ノート/);
  const { open, decide } = await ownerLogin(t, baseUrl);
  const { html, ticket } = await open();
  assert.ok(ticket);
  assert.match(html, /共有ノート/);
  assert.match(html, /&lt;script&gt;not markup&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<script>|exclusive secret marker/);
  const unauth = await fetch(`${baseUrl}/owner/decision`, {
    method: 'POST', body: new URLSearchParams({ ticket, action: 'approve' }),
    headers: { authorization: `Bearer ${museWriteToken}`, origin: baseUrl }
  });
  assert.ok([401, 403].includes(unauth.status));
  assert.equal((await decide(ticket, 'approve', 'https://other.invalid')).status, 403);
  assert.equal((await decide(`${ticket}x`, 'approve')).status, 403);
  assert.equal(remoteHead(), initialCommit);
  const { candidate } = (await get('/api/proposal')).body;
  assert.ok(html.includes(candidate));
  const responses = await Promise.all([decide(ticket, 'approve'), decide(ticket, 'approve')]);
  assert.deepEqual(responses.map(res => res.status).sort(), [200, 409]);
  assert.match(await responses.find(res => res.ok).text(), /送信しました/);
  assert.equal(remoteHead(), candidate);
  assert.equal(remoteGit('rev-parse', `${remoteHead()}^`), initialCommit);
  assert.equal((await getNote(livePath)).body.text, text);
  assert.equal((await getNote(relatedPath)).status, 404);
  assert.equal(remoteGit('show', `${remoteHead()}:${invisiblePath}`), privateText);
  assert.equal((await open()).ticket, undefined);
});

test('Rejection, cancellation and expiration never authorize a later proposal or a changed base', async t => {
  const { edit, publish, baseUrl, initialCommit, remoteHead } = await fixture(t, false, [], undefined, true);
  const { open, decide } = await ownerLogin(t, baseUrl);
  const remove = () => edit(initialCommit, [{ op: 'delete', path: livePath }]);
  assert.equal((await remove()).body.error, 'approval_required');
  const old = (await open()).ticket;
  assert.equal((await decide(old, 'reject')).status, 200);
  assert.equal((await remove()).body.error, 'approval_required');
  assert.equal((await decide(old, 'approve')).status, 409);
  const { ticket } = await open();
  const now = Date.now();
  const clock = t.mock.method(Date, 'now', () => now + 601_000);
  assert.equal((await decide(ticket, 'approve')).status, 409);
  clock.mock.restore();
  assert.equal(remoteHead(), initialCommit);
  const fresh = (await open()).ticket;
  await publish(unlinkedPath, 'unrelated change');
  assert.equal((await decide(fresh, 'approve')).status, 409);
  const latest = await publish(livePath, Buffer.from([0xff]));
  const stale = await open();
  assert.doesNotMatch(stale.html, /<button[^>]+value="approve"/);
  assert.match(stale.html, /UTF-8/);
  assert.equal((await decide(stale.ticket, 'approve')).status, 403);
  assert.equal((await decide(stale.ticket, 'cancel')).status, 200);
  assert.equal((await decide(fresh, 'approve')).status, 409);
  assert.equal(remoteHead(), latest);
  assert.equal((await edit(latest, [{ op: 'append', path: relatedPath, text: '続き' }])).status, 200);
});

test('A conflict resolution needs fresh approval even after an unrelated update during push', async t => {
  const { edit, publish, get, getNote, baseUrl, initialCommit, remoteHead, receivePack, remoteGit } =
    await fixture(t, false, [], undefined, true);
  const { open, decide } = await ownerLogin(t, baseUrl);
  await edit(initialCommit, [{ op: 'delete', path: livePath }]);
  const proposal = async () => (await get('/api/proposal')).body;
  const old = await proposal();
  const pc = await publish(livePath, 'PC\n');
  assert.equal((await edit(pc, [{ op: 'append', path: relatedPath, text: 'other' }], undefined, old.candidate)).body.error,
    'proposal_changed');
  const ops = [{ op: 'append', path: livePath, text: 'AI\n' }];
  assert.equal((await edit(pc, ops, undefined, old.candidate)).body.error, 'approval_required');
  const resolved = await proposal();
  assert.equal(resolved.base, pc);
  assert.equal(resolved.requestId, old.requestId);
  assert.deepEqual(resolved.reasons, ['競合の解消']);
  assert.equal((await edit(pc, ops, undefined, old.candidate)).body.error, 'proposal_changed');
  assert.equal((await getNote(livePath)).body.text, 'PC\n');
  const page = await open();
  assert.match(page.html, /PC\nAI/);
  await receivePack(`set -e
cd "$1"
export GIT_INDEX_FILE="$PWD/temporary-index"
git read-tree ${pc}
oid=$(printf unrelated | git hash-object -w --stdin)
git update-index --add --cacheinfo "100644,$oid,${unlinkedPath}"
next=$(git -c user.name=PC -c user.email=pc@example.org commit-tree "$(git write-tree)" -p ${pc} -m PC)
git update-ref refs/heads/${branch} "$next" ${pc}
exec git receive-pack .`);
  assert.equal((await decide(page.ticket, 'approve')).status, 409);
  const latest = remoteHead();
  assert.notEqual(latest, pc);
  await receivePack('exec git receive-pack "$@"');
  assert.equal((await edit(latest, ops, undefined, resolved.candidate)).body.error, 'approval_required');
  assert.equal((await decide(page.ticket, 'approve')).status, 409);
  assert.equal(remoteHead(), latest);
  assert.equal((await decide((await open()).ticket, 'approve')).status, 200);
  assert.equal(remoteGit('rev-parse', 'refs/heads/' + branch + '^'), latest);
  assert.equal((await getNote(livePath)).body.text, 'PC\nAI\n');
  assert.equal((await edit(remoteHead(), ops)).status, 200);
});

test('Adding a PC-edited path to a new draft requires approval and keeps the first draft readable', async t => {
  const { edit, publish, get, initialCommit, remoteHead, baseUrl, restart } = await fixture(t, false, [], undefined, true);
  await edit(initialCommit, [{ op: 'delete', path: livePath }]);
  const { candidate } = (await get('/api/proposal')).body;
  const pc = await publish(relatedPath, 'PC');
  const ops = [livePath, relatedPath].map(path => ({ op: 'append', path, text: 'AI' }));
  assert.equal((await edit(pc, ops, undefined, candidate)).body.error, 'approval_required');
  await restart();
  assert.equal((await get('/api/proposal', { candidate, path: livePath })).body.deleted, true);
  const { open, decide } = await ownerLogin(t, baseUrl);
  const page = await open();
  assert.match(page.html, /最初の AI 案[^]*ファイルなし/);
  assert.equal((await decide(page.ticket, 'cancel')).status, 200);
  assert.equal((await get('/api/proposal', { candidate, path: livePath })).status, 409);
  assert.equal(remoteHead(), pc);
});

for (const command of ['read-tree', 'hash-object', 'write-tree', 'push']) {
  test(`An interrupted edit at ${command} waits for explicit retry`, { timeout: 15000 }, async t => {
    const { interrupt, restart, edit, get, getNote, initialCommit, remoteHead, baseUrl, retry } =
      await fixture(t, false, [], undefined, true);
    await interrupt(command);
    await restart();
    const { candidate, reason } = (await get('/api/proposal')).body;
    assert.equal(reason, command === 'push' ? 'publication_unconfirmed' : 'preparation_interrupted');
    assert.equal((await edit(initialCommit, [{ op: 'delete', path: livePath }])).body.error, reason);
    const { open, decide } = await ownerLogin(t, baseUrl);
    const page = await open();
    assert.match(page.html, /再送/);
    assert.equal((await decide(page.ticket, 'approve')).status, 403);
    assert.equal(remoteHead(), initialCommit);
    if (command === 'hash-object') assert.equal((await retry(candidate)).status, 200);
    else assert.equal((await decide(page.ticket, 'retry')).status, 200);
    assert.equal((await getNote(livePath)).body.text, initialText + '中断');
    assert.equal((await retry(candidate)).status, command === 'push' ? 200 : 409);
  });
}

test('Recovery keeps the draft separate when the PC has advanced', async t => {
  const { interrupt, publish, get, retry, remoteHead } = await fixture(t, false, [], undefined, true);
  await interrupt('write-tree');
  const pc = await publish(livePath, 'PC');
  const request = (await get('/api/proposal')).body;
  assert.equal((await retry(request.candidate)).body.error, 'revision_changed');
  const { candidate, reason } = (await get('/api/proposal')).body;
  assert.equal(reason, 'revision_changed');
  assert.equal((await get('/api/proposal', { candidate, path: livePath })).body.text, initialText + '中断');
  assert.equal(remoteHead(), pc);
});

test('An incomplete request record blocks edits and explains recovery', async t => {
  const { breakJournal, edit, initialCommit, get, baseUrl, remoteHead, restart } = await fixture(t, false, [], undefined, true);
  await breakJournal();
  assert.equal((await get('/api/proposal')).body.reason, 'recovery_required');
  assert.equal((await edit(initialCommit, [{ op: 'delete', path: livePath }])).body.error, 'recovery_required');
  const { open } = await ownerLogin(t, baseUrl);
  assert.match((await open()).html, /復旧/);
  await assert.rejects(restart(), /編集.*復旧/);
  assert.equal(remoteHead(), initialCommit);
});

test('Offline restart keeps the proposal, but a broken pending ref stops startup', async t => {
  const { edit, initialCommit, get, restart, disconnectRemote, reconnectRemote, breakPending, remoteHead } =
    await fixture(t, false, [], undefined, true);
  assert.equal((await edit(initialCommit, [{ op: 'delete', path: livePath }])).body.error, 'approval_required');
  await disconnectRemote();
  await restart();
  assert.equal((await get('/api/proposal')).body.reason, 'shared_state_unavailable');
  await reconnectRemote();
  assert.equal((await get('/api/proposal')).body.reason, 'approval_required');
  await breakPending();
  await assert.rejects(restart(), /編集.*復旧/);
  assert.equal(remoteHead(), initialCommit);
});

for (const damage of ['missing', 'unrelated']) test(`Startup refuses a resolution when the original proposal is ${damage}`, async t => {
  const { edit, initialCommit, get, publish, restart, serviceGit, remoteHead } = await fixture(t, false, [], undefined, true);
  const other = await edit(initialCommit, [{ op: 'append', path: relatedPath, text: 'other' }]);
  await edit(other.body.commit, [{ op: 'delete', path: livePath }]);
  const old = (await get('/api/proposal')).body;
  const pc = await publish(livePath, 'PC', true);
  assert.equal((await edit(pc, [{ op: 'append', path: livePath, text: 'AI' }], undefined, old.candidate)).body.error,
    'approval_required');
  const { candidate } = (await get('/api/proposal')).body;
  const ref = `refs/bridge/original/${candidate}`;
  if (damage === 'missing') serviceGit('update-ref', '-d', ref);
  else serviceGit('update-ref', ref, other.body.commit);
  await assert.rejects(restart(), /編集.*復旧/);
  assert.equal(remoteHead(), pc);
});

test('An unpublished proposal cannot also be the last approved publication', async t => {
  const { edit, initialCommit, get, restart, serviceGit, remoteHead } = await fixture(t, false, [], undefined, true);
  const { commit } = (await edit(initialCommit, [{ op: 'append', path: livePath, text: 'AI' }])).body;
  await edit(commit, [{ op: 'delete', path: livePath }]);
  serviceGit('update-ref', `refs/bridge/last-approved/${branch}`, (await get('/api/proposal')).body.candidate);
  await assert.rejects(restart(), /編集.*復旧/);
  assert.equal(remoteHead(), commit);
});

test('Losing the receipt for an approved publication stops startup without replaying it', async t => {
  const { edit, initialCommit, restart, serviceGit, remoteHead, baseUrl } = await fixture(t, false, [], undefined, true);
  await edit(initialCommit, [{ op: 'delete', path: livePath }]);
  const owner = await ownerLogin(t, baseUrl);
  assert.equal((await owner.decide((await owner.open()).ticket, 'approve')).status, 200);
  const published = remoteHead();
  serviceGit('update-ref', '-d', `refs/bridge/last-approved/${branch}`);
  await assert.rejects(restart(), /編集.*復旧/);
  assert.equal(remoteHead(), published);
});

for (const ref of ['last-published', 'last-approved', 'approval-attempt']) {
  test(`Startup refuses an invalid ${ref} receipt even when its Git object exists`, async t => {
    const { initialCommit, edit, restart, serviceGit, remoteHead } = await fixture(t, false, [], undefined, true);
    const { commit } = (await edit(initialCommit, [{ op: 'append', path: livePath, text: 'AI' }])).body;
    const invalid = ref === 'last-published' ? serviceGit('rev-parse', `${commit}:${livePath}`) : commit;
    serviceGit('update-ref', `refs/bridge/${ref}/${branch}`, invalid);
    await assert.rejects(restart(), /編集.*復旧/);
    assert.equal(remoteHead(), commit);
  });
}

for (const byte of [0xff, 0xe5]) {
  test(`A corrupted append cannot be sent even when its bytes still decode (${byte})`, async t => {
    const { interrupt, get, corruptText, retry, initialCommit, remoteHead } = await fixture(t, false, [], undefined, true);
    await interrupt('read-tree');
    const { candidate } = (await get('/api/proposal')).body;
    await corruptText(byte);
    assert.equal((await retry(candidate)).body.error, 'recovery_required');
    assert.equal(remoteHead(), initialCommit);
  });
}

test('History and retry report a later update to a merge destination even when only the source was removed', async t => {
  const { edit, publish, initialCommit, remoteHead, retry, baseUrl } = await fixture(t, false, [], undefined, true);
  await edit(initialCommit, [{ op: 'merge', path: livePath, from: relatedPath, text: initialText }]);
  const { open, decide, history } = await ownerLogin(t, baseUrl);
  assert.equal((await decide((await open()).ticket, 'approve')).status, 200);
  const candidate = remoteHead();
  const next = await publish(livePath, '統合後の PC 編集', true);
  const html = await (await history(candidate)).text();
  assert.match(html, /削除[\s\S]*関連 ノート\.md[\s\S]*ファイルなし/);
  assert.match(html, /統合先（本文の変更なし）[\s\S]*共有🚲\.md[\s\S]*統合元：[\s\S]*関連 ノート\.md[\s\S]*統合後の PC 編集/);
  assert.ok(html.includes(`最終変更：<code>${next}</code>`));
  assert.equal(html.match(/変更前<\/h3>/g).length, 1);
  assert.equal((await retry(candidate)).body.superseded, true);
  assert.equal(remoteHead(), next);
});

test('A narrowed allowlist permits only discard of an interrupted request', async t => {
  const { interrupt, restart, get, baseUrl, remoteHead, initialCommit } = await fixture(t, false, [], undefined, true);
  await interrupt('read-tree');
  await restart([livePath]);
  assert.deepEqual((await get('/api/proposal')).body, { status: 'restricted' });
  const { open, decide } = await ownerLogin(t, baseUrl);
  const page = await open();
  assert.doesNotMatch(page.html, /再送/);
  assert.equal((await decide(page.ticket, 'cancel')).status, 200);
  assert.equal((await get('/api/proposal')).body.status, 'none');
  assert.equal(remoteHead(), initialCommit);
});

test('After confirmation the last receipt survives restart and a later PC update', async t => {
  const { edit, publish, initialCommit, remoteHead, restart, retry, get, baseUrl } = await fixture(t, false, [], undefined, true);
  await edit(initialCommit, [{ op: 'append', path: livePath, text: 'AI' }]);
  const candidate = remoteHead();
  const next = await publish(livePath, 'PC', true);
  await restart();
  assert.equal((await get('/api/proposal')).body.lastPublished, candidate);
  const { open } = await ownerLogin(t, baseUrl);
  assert.ok((await open()).html.includes(candidate));
  const receipt = (await retry(candidate)).body;
  assert.equal(receipt.commit, candidate);
  assert.equal(receipt.superseded, true);
  assert.equal(remoteHead(), next);
});

test('A rejected approved push requires fresh owner action and reports the failed attempt', async t => {
  const { edit, initialCommit, receivePack, restart, get, baseUrl, retry } = await fixture(t, false, [], undefined, true);
  await receivePack('exit 1');
  await edit(initialCommit, [{ op: 'delete', path: livePath }]);
  const first = await ownerLogin(t, baseUrl);
  assert.equal((await first.decide((await first.open()).ticket, 'approve')).status, 503);
  await restart();
  const proposal = (await get('/api/proposal')).body;
  assert.equal(proposal.reason, 'publication_unconfirmed');
  assert.equal((await retry(proposal.candidate)).body.error, 'approval_required');
  t.mock.restoreAll();
  const second = await ownerLogin(t, baseUrl);
  assert.match((await second.open()).html, /再承認/);
});

test('A lost response followed by another commit never replays the append', async t => {
  const { edit, publish, initialCommit, remoteHead, postReceive, reconnectRemote, restart, retry, getNote } =
    await fixture(t, false, [], undefined, true);
  await postReceive('mv "$PWD" "$(dirname "$PWD")/disconnected.git"');
  assert.equal((await edit(initialCommit, [{ op: 'append', path: livePath, text: 'AI' }])).status, 503);
  await reconnectRemote();
  const candidate = remoteHead();
  await postReceive('exit 0');
  const next = await publish(relatedPath, 'PC', true);
  await restart();
  const receipt = (await retry(candidate)).body;
  assert.equal(receipt.status, 'published');
  assert.equal(receipt.commit, candidate);
  assert.match(receipt.requestId, /^[a-f0-9]{64}$/);
  assert.equal(remoteHead(), next);
  assert.equal((await getNote(livePath)).body.text, initialText + 'AI');
});

test('A rejected automatic push survives loss of the confirmation fetch', async t => {
  const { edit, get, initialCommit, receivePack, reconnectRemote, remoteHead, restart, retry } = await fixture(t, false, [], undefined, true);
  await receivePack('mv "$1" "$(dirname "$1")/disconnected.git"; exit 1');
  assert.equal((await edit(initialCommit, [{ op: 'append', path: livePath, text: 'AI' }])).status, 503);
  await reconnectRemote();
  const { candidate } = (await get('/api/proposal')).body;
  assert.equal((await get('/api/proposal', { candidate, path: livePath })).body.text, initialText + 'AI');
  assert.equal(remoteHead(), initialCommit);
  await receivePack('exec git receive-pack "$@"');
  await restart();
  assert.equal((await get('/api/proposal')).body.reason, 'publication_unconfirmed');
  assert.equal((await retry(candidate, museToken)).status, 403);
  assert.equal((await edit(initialCommit, [{ op: 'append', path: livePath, text: '別案' }], undefined, candidate)).status, 409);
  assert.equal(remoteHead(), initialCommit);
  assert.equal((await retry(candidate)).body.commit, candidate);
  assert.equal(remoteHead(), candidate);
});

test('Restoring a temporarily omitted path cannot bypass a PC conflict', async t => {
  const { edit, get, initialCommit, publish, remoteHead, baseUrl } = await fixture(t, false, [], undefined, true);
  const ops = [livePath, relatedPath].map(path => ({ op: 'append', path, text: 'AI' }));
  await edit(initialCommit, [ops[0], { op: 'delete', path: relatedPath }]);
  async function revise(commit, operations) {
    const { candidate } = (await get('/api/proposal')).body;
    assert.equal((await edit(commit, operations, undefined, candidate)).body.error, 'approval_required');
  }
  await revise(await publish(unlinkedPath, 'one'), [ops[0]]);
  await revise(await publish(relatedPath, 'PC'), [ops[0]]);
  const { open } = await ownerLogin(t, baseUrl);
  assert.match((await open()).html, /今回の変更対象外[^]*>PC</);
  const pc = await publish(unlinkedPath, 'two');
  await revise(pc, ops);
  assert.equal(remoteHead(), pc);
});

test('An automatic resubmission is recognized after losing the confirmation fetch', async t => {
  const { edit, publish, get, initialCommit, remoteHead, postReceive, reconnectRemote } = await fixture(t, false, [], undefined, true);
  const { body: { requestId } } = await edit(initialCommit, [{ op: 'delete', path: livePath }]);
  const { candidate } = (await get('/api/proposal')).body;
  const pc = await publish(relatedPath, 'PC');
  await postReceive('mv "$PWD" "$(dirname "$PWD")/disconnected.git"');
  assert.equal((await edit(pc, [{ op: 'append', path: livePath, text: 'AI' }], undefined, candidate)).status, 503);
  await reconnectRemote();
  assert.notEqual(remoteHead(), pc);
  assert.deepEqual((await get('/api/proposal')).body, { status: 'published', candidate: remoteHead(), requestId });
});

test('The owner can identify a merge destination even when only its source changes', async t => {
  const source = 'Notes/A  B.md';
  const target = 'Notes/A B.md';
  const { edit, publish, baseUrl, get, restart } = await fixture(t, false, [source, target], undefined, true);
  await publish(source, '同じ本文');
  const commit = await publish(target, '同じ本文');
  assert.equal((await edit(commit, [{ op: 'merge', from: source, path: target, text: '同じ本文' }])).body.error, 'approval_required');
  await restart();
  const { body } = await get('/api/proposal');
  assert.deepEqual(body.paths, [source]);
  assert.deepEqual(body.merges, [{ from: source, path: target }]);
  const { open } = await ownerLogin(t, baseUrl);
  const { html } = await open();
  assert.ok(html.includes(source) && html.includes(target));
  const latest = await publish(source);
  assert.equal((await edit(latest, [{ op: 'append', path: target, text: '解消' }], undefined, body.candidate)).body.error,
    'approval_required');
  assert.equal((await get('/api/proposal', { candidate: body.candidate, path: source })).body.deleted, true);
  assert.equal((await get('/api/proposal', { candidate: body.candidate, path: target })).body.text, '同じ本文');
  const next = await publish(source, '再作成');
  const { candidate } = (await get('/api/proposal')).body;
  assert.equal((await edit(next, [{ op: 'merge', from: source, path: target, text: '同じ本文' }], undefined, candidate)).body.error,
    'approval_required');
});

test('After a lost confirmation the owner sees publication, not a proposal that can be discarded', async t => {
  const { edit, baseUrl, initialCommit, remoteHead, get, postReceive, reconnectRemote, restart } =
    await fixture(t, false, [], undefined, true);
  await postReceive('mv \"$PWD\" \"$(dirname \"$PWD\")/disconnected.git\"');
  const { open, decide } = await ownerLogin(t, baseUrl);
  assert.equal((await edit(initialCommit, [{ op: 'delete', path: livePath }])).body.error, 'approval_required');
  const { candidate } = (await get('/api/proposal')).body;
  const { ticket } = await open();
  assert.equal((await decide(ticket, 'approve')).status, 503);
  await reconnectRemote();
  assert.equal(remoteHead(), candidate);
  assert.equal((await get('/api/proposal', { candidate, path: livePath })).status, 409);
  const result = await open();
  assert.match(result.html, /送信済み/);
  assert.ok(result.html.includes(candidate));
  assert.equal(result.ticket, undefined);
  assert.equal((await decide(ticket, 'cancel')).status, 409);
  await restart();
  assert.equal((await get('/api/proposal')).body.status, 'none');
  assert.equal(remoteHead(), candidate);
});

test('Narrowing permissions hides the proposal but still lets the owner discard it', async t => {
  const { edit, get, baseUrl, initialCommit, restart, remoteHead } = await fixture(t, false, [], undefined, true);
  const append = [{ op: 'append', path: relatedPath, text: '追加' }];
  assert.equal((await edit(initialCommit, [{ op: 'delete', path: livePath }])).body.error, 'approval_required');
  await restart([livePath]);
  assert.equal((await edit(initialCommit, append)).body.error, 'approval_pending');
  assert.deepEqual((await get('/api/proposal')).body, { status: 'restricted' });
  const { open, decide } = await ownerLogin(t, baseUrl);
  const { html, ticket } = await open();
  assert.doesNotMatch(html, /共有ノート|共有🚲|<button[^>]+value=\"approve\"/);
  assert.equal((await decide(ticket, 'approve')).status, 403);
  assert.equal((await decide(ticket, 'cancel')).status, 200);
  assert.equal(remoteHead(), initialCommit);
  assert.equal((await edit(initialCommit, append)).status, 200);
});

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

test('Muse discovers and opens a note with Unicode line separators in its name', async t => {
  const path = 'Notes/Separator\u2028and\u2029.md';
  const { get, getNote, publish } = await fixture(t, false, [path]);
  const text = 'A distinct searchable body.\n';
  const commit = await publish(path, text);

  assert.ok((await get('/api/notes')).body.paths.includes(path));
  const search = await get('/api/notes/search', { q: 'searchable body' });
  assert.deepEqual(search, { status: 200, body: { commit, paths: [path] } });
  assert.deepEqual(await getNote(search.body.paths[0]), {
    status: 200, body: { path, commit, totalBytes: Buffer.byteLength(text), text },
  });
});

test('Link discovery limits full-note parsing without disabling ranged reads', async t => {
  const { get, getNote, publish } = await fixture(t);
  const maxBytes = 16 * 1024 * 1024;
  const totalBytes = maxBytes + 1;
  const source = Buffer.alloc(totalBytes, 'x');
  source.write('```\n');
  source.write('\n```\n', maxBytes - 5);
  const links = () => get('/api/note/links', { path: livePath });

  const commit = await publish(livePath, source.subarray(0, maxBytes));
  assert.deepEqual(await links(), { status: 200, body: { commit, paths: [] } });
  const published = await publish(livePath, source);
  const oversized = await links();
  assert.equal(oversized.status, 413);
  assert.deepEqual(JSON.parse(oversized.body), { error: 'link_source_too_large', totalBytes, maxBytes });
  assert.deepEqual(await getNote(livePath, { range: { offset: 0, limit: 4 } }), {
    status: 200, body: { path: livePath, commit: published, totalBytes, offset: 0, encoding: 'base64', data: 'YGBgCg==' },
  });
});

test('Markdown subdirectory links support source-relative and vault-root paths', async t => {
  const { get, publish } = await fixture(t, false, [nestedPath, nestedLink]);
  await publish(nestedPath, 'Source-relative note.\n');
  const links = () => get('/api/note/links', { path: livePath });
  const commit = await publish(livePath, `[Target](${nestedLink})\n`);
  assert.deepEqual(await links(), { status: 200, body: { commit, paths: [nestedPath] } });

  const withRoot = await publish(nestedLink, 'Vault-root note.\n');
  assert.deepEqual(await links(), { status: 200, body: { commit: withRoot, paths: [nestedPath] } });
  const rooted = await publish(livePath, `[Target](/${nestedLink})\n`);
  assert.deepEqual(await links(), { status: 200, body: { commit: rooted, paths: [nestedLink] } });
  const explicit = await publish(livePath, `[Target](./${nestedLink})\n`);
  assert.deepEqual(await links(), { status: 200, body: { commit: explicit, paths: [nestedPath] } });
  await publish(livePath, `[[${nestedLink}]]\n`);
  const withoutRoot = await publish(nestedLink);
  assert.deepEqual(await links(), { status: 200, body: { commit: withoutRoot, paths: [] } });
});

test('Folder-qualified links never substitute a note at a different path', async t => {
  const { get, publish } = await fixture(t, false, [archivedPrivatePath]);
  await publish(archivedPrivatePath, 'Unrelated archive copy.\n');
  const commit = await publish(livePath, '[[Notes/Private]] [Private](Notes/Private.md)\n');
  const links = () => get('/api/note/links', { path: livePath });
  const withExcluded = await links();
  const removed = await publish(invisiblePath);
  const withMissing = await links();

  assert.deepEqual(withExcluded, { status: 200, body: { commit, paths: [] } });
  assert.deepEqual(withMissing, { status: 200, body: { commit: removed, paths: [] } });
});

test('Links honor Obsidian shortest paths, comments and explicit attachments', async t => {
  const attachmentLookalike = 'Notes/Report.pdf.md';
  const dottedNote = 'Notes/Version 1.2.md';
  const { get, publish } = await fixture(t, false, [attachmentLookalike, dottedNote]);
  await publish(attachmentLookalike, 'Note, not the PDF.\n');
  await publish('Notes/Report.pdf', '%PDF-1.7\n');
  await publish(dottedNote, 'Version notes.\n');

  for (const [label, source, paths] of [
    ['shortest Markdown path', '[関連](関連%20ノート.md)', [relatedPath]],
    ['inline and multiline comments', 'Visible %% [[Code]] %% [[Large]]\n\n%%\n\n# [[Code]]\n\n%%\n', [largePath]],
    ['explicit attachment and dotted note', '![[Report.pdf]] [PDF](Report.pdf) [[Version 1.2]]', [dottedNote]],
  ]) {
    await t.test(label, async () => {
      const commit = await publish(livePath, `${source}\n`);
      assert.deepEqual(await get('/api/note/links', { path: livePath }), { status: 200, body: { commit, paths } });
    });
  }
});

test('All Markdown follows new commits without exposing hidden notes, attachments or symlinks', async t => {
  const { restart, get, getNote, publish, edit } = await fixture(t, false, [], [], true);
  await restart([], { allowedPaths: 'all-markdown' });
  const path = 'New/追加.md';
  await publish('New/.hidden/secret.md', 'automatic needle');
  await publish('New/data.txt', 'automatic needle');
  const commit = await publish(path, 'automatic needle');
  const list = (await get('/api/notes')).body.paths;
  assert.ok(list.includes(path));
  for (const excluded of ['New/.hidden/secret.md', 'New/data.txt', symlinkPath]) {
    assert.ok(!list.includes(excluded));
    assert.equal((await getNote(excluded)).status, 404);
  }
  assert.deepEqual((await get('/api/notes/search', { q: 'automatic needle' })).body.paths, [path]);
  assert.equal((await edit(commit, [{ op: 'append', path, text: '!' }])).status, 200);
  assert.equal((await getNote(path)).body.text, 'automatic needle!');
});

test('All Markdown lists and searches a note after more than 1 MiB of attachment entries', async t => {
  const { restart, get, remoteGit, initialCommit } = await fixture(t);
  const remote = remoteGit('rev-parse', '--absolute-git-dir');
  const blob = remoteGit('rev-parse', `${initialCommit}:${livePath}`);
  const attachments = Array.from({ length: 13_000 }, (_, i) =>
    `M 100644 ${blob} Attachments/scanned-document-${i}.pdf`);
  execFileSync('git', ['fast-import', '--quiet'], {
    cwd: remote,
    input: [`commit refs/heads/${branch}`, 'committer Test <test@example.invalid> 1700000000 +0000',
      'data 0', `from ${initialCommit}`, 'deleteall', ...attachments, `M 100644 ${blob} ${livePath}`, '', 'done', ''].join('\n'),
  });
  await restart([], { allowedPaths: 'all-markdown' });
  const expected = { status: 200, body: { commit: remoteGit('rev-parse', branch), paths: [livePath] } };
  assert.deepEqual(await get('/api/notes'), expected);
  assert.deepEqual(await get('/api/notes/search', { q: '共有ノート' }), expected);
});

test('Muse lists, searches and follows links without exposing excluded targets', async t => {
  const { get, getNote, initialCommit, publish, disconnectRemote } = await fixture(t);
  const listed = (commit, paths) => ({ status: 200, body: { commit, paths } });
  const list = '/api/notes', search = '/api/notes/search', links = '/api/note/links';
  for (const route of [list, search, links]) assert.equal((await get(route, {}, { token: null })).status, 401);
  const listing = await get(list);
  assert.deepEqual(listing, listed(initialCommit, [unlinkedPath, relatedPath, largePath, livePath]));
  const found = await get(search, { q: '共有🚲' });
  assert.deepEqual(found, listed(initialCommit, [livePath]));
  assert.deepEqual(await getNote(listing.body.paths.at(-1)), fullNote(initialCommit, initialText));
  assert.deepEqual(await getNote(found.body.paths[0]), fullNote(initialCommit, initialText));
  assert.deepEqual(await get(search, { q: 'late search needle' }), listed(initialCommit, [largePath]));
  for (const q of ['Private', privateText, '.*']) assert.deepEqual(await get(search, { q }), listed(initialCommit, []));
  assert.deepEqual(await get(search, { q: '\nPrivate' }), { status: 400, body: '{"error":"invalid_query"}' });

  const commit = await publish(livePath, liveWithLinks);
  const targets = await get(links, { path: livePath });
  assert.deepEqual(targets, listed(commit, [relatedPath, largePath]));
  const [related] = targets.body.paths;
  assert.deepEqual((await getNote(related)).body, {
    path: relatedPath, commit, totalBytes: Buffer.byteLength(relatedText), text: relatedText,
  });
  for (const target of markdownTargets) {
    const markdownOnly = await publish(livePath, `[関連](${encodeURI(target)}#heading)\n`);
    assert.deepEqual(await get(links, { path: livePath }), listed(markdownOnly, [relatedPath]));
  }
  const wikiOnly = await publish(livePath, '[[関連 ノート#^block-id]]\n');
  assert.deepEqual(await get(links, { path: livePath }), listed(wikiOnly, [relatedPath]));
  for (const path of [invisiblePath, missingPath, symlinkPath]) {
    assert.deepEqual(await get(links, { path }), { status: 404, body: '{"error":"not_found"}' });
  }
  const removed = await publish(relatedPath);
  assert.deepEqual(await get(links, { path: livePath }), listed(removed, []));
  assert.deepEqual(await get(search, { q: '共有する本文' }), listed(removed, []));
  await disconnectRemote();
  for (const [route, params] of [[list], [search, { q: 'Large' }], [links, { path: livePath }]]) {
    assert.deepEqual(await get(route, params), { status: 503, body: '{"error":"shared_state_unavailable"}' });
  }
});

test('Link discovery works when the excluded note body is unavailable', async t => {
  const { get, publish, excludedBlob } = await fixture(t);
  const commit = await publish(livePath, '[[Private]] [[Large]]\n');
  // Fetch the latest commit, then remove only the excluded note's blob from the test repository.
  assert.equal((await get('/api/notes')).body.commit, commit);
  const blob = excludedBlob();
  await rm(blob);
  assert.deepEqual(await get('/api/note/links', { path: livePath }), {
    status: 200, body: { commit, paths: [largePath] },
  });
  assert.deepEqual(await get('/api/notes/search', { q: privateText }), {
    status: 200, body: { commit, paths: [] },
  });
  await assert.rejects(access(blob), { code: 'ENOENT' });
});

test('Muse reads only permitted images and individual PDF pages without changing shared state', async t => {
  const { get, publish, remoteHead } = await fixture(t, false, [], [imagePath, jpegPath, pdfPath, linkedSymlink, pdfSymlink]);
  const commit = await publish(livePath, `![[${hiddenImage}]]`);
  const read = (path, page) => get('/api/attachment', page === undefined ? { path } : { path, page });
  assert.equal((await get('/api/attachment', { path: imagePath }, { token: null })).status, 401);
  assert.deepEqual(await read(imagePath), {
    status: 200, body: {
      path: imagePath, commit, mimeType: 'image/png', data: png.toString('base64'),
    }
  });
  const motionPhoto = await read(jpegPath);
  assert.equal(motionPhoto.status, 200);
  assert.equal(motionPhoto.body.mimeType, 'image/jpeg');
  assert.equal(Buffer.from(motionPhoto.body.data, 'base64').subarray(-14).toString(), 'motion trailer');
  const first = await read(pdfPath, 1);
  const second = await read(pdfPath, 2);
  for (const [page, response, color] of [[1, first, [255, 0, 0]], [2, second, [0, 0, 255]]]) {
    assert.equal(response.status, 200);
    assert.equal(response.body.page, page);
    assert.equal(response.body.commit, commit);
    assert.equal(response.body.mimeType, 'image/png');
    assert.deepEqual(firstRgbPixel(response.body.data), color);
  }
  for (const page of [undefined, 0, '1.5']) assert.equal((await read(pdfPath, page)).status, 400);
  assert.equal((await read(pdfPath, 3)).status, 422);
  for (const path of [hiddenImage, linkedSymlink, pdfSymlink, 'Notes/missing.png', 'Notes/../Notes/pixel.png']) {
    assert.deepEqual(await read(path), { status: 404, body: '{"error":"not_found"}' });
  }
  assert.equal(remoteHead(), commit);
  await publish(imagePath, Buffer.alloc(5 * 1024 * 1024 + 1));
  assert.deepEqual(await read(imagePath), { status: 413, body: '{"error":"attachment_too_large"}' });
  await publish(imagePath, png.subarray(0, 8));
  assert.deepEqual(await read(imagePath), { status: 422, body: '{"error":"invalid_image"}' });
  await publish(pdfPath, 'not a PDF');
  assert.deepEqual(await read(pdfPath, 1), { status: 422, body: '{"error":"pdf_page_unavailable"}' });
});

test('After total loss only shared notes and history return; both clients must reconnect and approvals expire', async t => {
  const site = await fixture(t, true, [], undefined, true);
  const { baseUrl, edit, initialCommit, get, getNote, remoteHead } = site;
  const old = await connectChatGPT(site, true);
  const { commit, requestId } = (await edit(initialCommit, [{ op: 'append', path: livePath, text: '共有済み' }])).body;
  const deletion = [{ op: 'delete', path: livePath }];
  assert.equal((await edit(commit, deletion)).body.error, 'approval_required');
  const pending = (await get('/api/proposal')).body;
  const first = await ownerLogin(t, baseUrl);
  const { ticket } = await first.open();
  assert.ok(ticket);
  t.mock.restoreAll();

  const fresh = await site.rebuild();
  assert.equal((await getNote(livePath)).status, 401);
  assert.equal((await old.mcp(old.tokens.access_token, 'tools/list')).status, 401);
  assert.equal((await first.decide(ticket, 'approve')).status, 401);
  const restored = fullNote(commit, initialText + '共有済み').body;
  assert.deepEqual((await getNote(livePath, { token: fresh.museToken })).body, restored);
  const next = await connectChatGPT(fresh, true);
  assert.notDeepEqual(next.keys, old.keys);
  assert.deepEqual(await next.result(next.tokens.access_token, livePath), restored);
  assert.deepEqual((await next.tool(next.tokens.access_token, 'read_proposal', {})).body, { status: 'none' });
  assert.equal((await site.retry(pending.candidate, fresh.museWriteToken)).body.error, 'proposal_changed');
  const owner = await ownerLogin(t, baseUrl);
  assert.ok((await (await owner.history()).text()).includes(requestId));
  assert.match(await (await owner.history(commit)).text(), /共有済み/);
  assert.equal((await edit(commit, deletion, fresh.museWriteToken)).body.error, 'approval_required');
  assert.equal((await owner.decide(ticket, 'approve')).status, 403);
  assert.equal(remoteHead(), commit);
});

test('Muse and ChatGPT editing the same revision publish only the first edit', async t => {
  const site = await fixture(t, true, [], undefined, true);
  const { call } = await connectChatGPT(site, true);
  const commit = site.initialCommit;
  const append = text => [{ op: 'append', path: livePath, text }];
  const [muse, chat] = await Promise.all([
    site.edit(commit, append('REST')),
    call('edit_notes', { commit, operations: append('MCP') }),
  ]);
  const museWon = muse.status === 200;
  assert.equal(muse.status, museWon ? 200 : 409);
  assert.equal(chat.isError, museWon);
  const [winner, refused] = museWon ? [muse, chat] : [chat, muse];
  assert.equal(refused.body.error, 'revision_changed');
  assert.equal(winner.body.commit, site.remoteHead());
  assert.equal(site.remoteGit('rev-parse', `${winner.body.commit}^`), commit);
  assert.equal((await site.getNote(livePath)).body.text, initialText + (museWon ? 'REST' : 'MCP'));
});

const maximumPath = 'Notes/Maximum.md';
const maximumBytes = 8.5 * 1024 * 1024;

async function vaultFixture(t) {
  // The shared fixture already has 5 regular notes, 1 PDF and 2 image paths.
  const notes = Array.from({ length: 404 }, (_, i) => `Notes/Entry-${i}.md`);
  const pdfs = Array.from({ length: 20 }, (_, i) => `Notes/Document-${i}.pdf`);
  const images = ['Notes/A.png', 'Notes/B.png', 'Notes/C.png'];
  const site = await fixture(t, true, [...notes, maximumPath], [imagePath, pdfPath, ...pdfs, ...images], true, undefined,
    async work => {
      await writeFile(join(work, maximumPath), 'x'.repeat(maximumBytes - tail.length) + tail);
      for (const name of notes) await writeFile(join(work, name), name.padEnd(20 * 1024, 'x'));
      for (const [i, name] of pdfs.entries()) await writeFile(join(work, name), twoPagePdf(2569 + i));
      for (const name of [...images, hiddenImage]) await writeFile(join(work, name), png);
      for (let i = 0; i < 75; i++) await writeFile(join(work, `other-${i}.bin`), Buffer.alloc(4096, i));
    });
  const files = site.remoteGit('ls-tree', '-rlz', site.initialCommit).split('\0')
    .filter(line => line.startsWith('100644 '));
  const sizes = extension => files.filter(line => line.endsWith(extension))
    .map(line => Number(line.split(/\s+/, 4)[3]));
  const markdown = sizes('.md');
  const pdf = sizes('.pdf');
  assert.deepEqual([markdown.length, pdf.length, sizes('.png').length, sizes('.bin').length], [410, 21, 5, 75]);
  const mib = sizes('').reduce((total, size) => total + size, 0) / 1024 ** 2;
  t.diagnostic(`${files.length} regular files, ${mib.toFixed(2)} MiB, max Markdown ${Math.max(...markdown)} B, max PDF ${Math.max(...pdf)} B`);
  assert.equal((await site.get('/api/notes')).body.paths.length, 409);
  return site;
}

test('Vault acceptance: both APIs find, read and edit the largest note without losing other bytes',
  { skip: process.env.BRIDGE_TEST_VAULT !== '1' }, async t => {
    const site = await vaultFixture(t);
    const { get, getNote, edit, initialCommit, remoteHead, remoteGit } = site;
    const { call, readAttachment } = await connectChatGPT(site, true);
    const path = maximumPath;
    const offset = maximumBytes - tail.length;
    const range = { offset, limit: tail.length, commit: initialCommit };
    async function measure(label, operation) {
      const start = performance.now();
      const result = await operation();
      t.diagnostic(`${label}: ${Math.round(performance.now() - start)} ms`);
      return result;
    }

    const q = 'Late Search Needle';
    for (const { api, search, read, attachment } of [
      {
        api: 'REST',
        search: () => get('/api/notes/search', { q }),
        read: () => getNote(path, { range }),
        attachment: async args => (await get('/api/attachment', args)).body.data,
      },
      {
        api: 'MCP',
        search: () => call('search_notes', { q }),
        read: () => call('read_note', { path, ...range }),
        attachment: async args => (await readAttachment(args)).content[1].data,
      },
    ]) {
      const match = await measure(`${api} search`, search);
      assert.deepEqual(match.body.paths.sort(), [largePath, path]);
      const note = await measure(`${api} range`, read);
      assert.equal(note.body.totalBytes, offset + tail.length);
      assert.equal(Buffer.from(note.body.data, 'base64').toString(), tail);
      for (const { args, color } of attachmentCases) {
        const data = await measure(`${api} ${args.page ? 'PDF' : 'PNG'}`, () => attachment(args));
        assert.deepEqual(firstRgbPixel(data), color);
      }
    }

    const replace = { op: 'replace', path, start: offset, end: offset + 2, text: '改' };
    const first = await measure('REST edit', () => edit(initialCommit, [replace]));
    assert.equal(first.status, 200);
    assert.equal(first.body.commit, remoteHead());
    const second = await measure('MCP edit', () => call('edit_notes', {
      commit: first.body.commit, operations: [{ op: 'append', path, text: '追記' }],
    }));
    assert.equal(second.isError, false);
    assert.equal(second.body.commit, remoteHead());
    const expected = Buffer.from('x'.repeat(offset) + '改' + tail.slice(2) + '追記');
    const actual = site.remoteBytes(remoteHead(), path);
    assert.ok(actual.equals(expected), 'The published note must match byte for byte');
    assert.equal(remoteGit('diff', '--name-only', initialCommit, remoteHead()), path);

    const published = { offset, limit: 64, commit: second.body.commit };
    const readRest = token => getNote(path, { range: published, token });
    const readMcp = () => call('read_note', { path, ...published });
    function checkPublished({ body }) {
      assert.equal(body.commit, published.commit);
      assert.ok(Buffer.from(body.data, 'base64').equals(expected.subarray(offset)));
    }
    const start = performance.now();
    for (let tick = 0; tick <= 5; tick++) {
      const delay = start + tick * 1000 - performance.now();
      if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
      checkPublished(await readRest());
      checkPublished(await readMcp());
    }
    t.diagnostic(`6 REST + MCP pairs: ${Math.round(performance.now() - start)} ms`);
    await measure('restart and REST read', async () => {
      await site.restart();
      checkPublished(await readRest());
    });
    checkPublished(await readMcp());
    await measure('rebuild and REST read', async () => {
      const fresh = await site.rebuild();
      checkPublished(await readRest(fresh.museToken));
    });
  });

async function connectChatGPT({ baseUrl, chatgpt }, write) {
  const resource = `${baseUrl}/mcp`;
  const request = (path, options = {}) => fetch(new URL(path, baseUrl), {
    redirect: 'manual', signal: AbortSignal.timeout(4000), ...options,
    headers: { connection: 'close', ...options.headers },
  });
  const jsonPost = (path, body, headers = {}) => request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body)
  });
  const mcp = (token, method, params) => jsonPost('/mcp', { jsonrpc: '2.0', id: 1, method, params },
    { authorization: `Bearer ${token}`, accept: 'application/json, text/event-stream' });
  const denied = await mcp(museToken, 'tools/list');
  assert.equal(denied.status, 401);
  const challenge = denied.headers.get('www-authenticate');
  assert.match(challenge, /resource_metadata=/);
  const advertisedScope = /scope="([^"]+)"/.exec(challenge)?.[1];
  assert.equal(advertisedScope, 'notes:read notes:write');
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
  authorize.search = new URLSearchParams({
    client_id, response_type: 'code', redirect_uri: chatgpt.redirectUri,
    resource, scope: write ? advertisedScope : 'notes:read', state: 'client-state', code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(verifier).digest('base64url')
  });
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
  const consentPage = await request(interaction, { headers: { cookie: cookie() } });
  assert.equal(consentPage.status, 200);
  assert.equal(consentPage.headers.get('referrer-policy'), 'same-origin');
  const consentText = await consentPage.text();
  assert.match(consentText, /ノートと添付ファイルの読み取りを許可/);
  assert.equal(consentText.includes('通常編集も許可'), write);
  const consent = key => request(interaction, {
    method: 'POST', headers: { origin: baseUrl, cookie: cookie() },
    body: new URLSearchParams({ key })
  });
  const opaqueOrigin = await request(interaction, {
    method: 'POST', headers: { origin: 'null', cookie: cookie() },
    body: new URLSearchParams({ key: chatgpt.connectionKey }),
  });
  assert.equal(opaqueOrigin.status, 403);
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
  const issued = await tokenRequest({
    grant_type: 'authorization_code', code: callback.searchParams.get('code'),
    code_verifier: verifier, redirect_uri: chatgpt.redirectUri, resource
  });
  assert.equal(issued.status, 200, await issued.clone().text());
  const tokens = await issued.json();
  assert.ok(tokens.refresh_token);
  const { keys } = await (await request(discovery.jwks_uri)).json();
  const tool = async (token, name, args) => {
    const call = await mcp(token, 'tools/call', { name, arguments: args });
    assert.equal(call.status, 200, await call.clone().text());
    const { result } = await call.json();
    return { isError: result.isError, body: JSON.parse(result.content[0].text) };
  };
  const result = async (token, path, range = {}) => (await tool(token, 'read_note', { path, ...range })).body;
  async function readAttachment(args) {
    const response = await mcp(tokens.access_token, 'tools/call', { name: 'read_attachment', arguments: args });
    const { result } = await response.json();
    assert.equal(result.isError, false);
    return result;
  }
  const call = (name, args = {}) => tool(tokens.access_token, name, args);
  return { request, resource, discovery, client_id, tokenRequest, tokens, keys, mcp, tool, result, readAttachment, call };
}

for (const write of [false, true]) test(`ChatGPT ${write ? 'edits' : 'reads'} with explicitly granted scope and OAuth survives restart and revocation`, async t => {
  const site = await fixture(t, true, [archivedPrivatePath, nestedPath], [imagePath, pdfPath], true);
  const { baseUrl, chatgpt, get, getNote, publish, restart, remoteHead, enableMoves } = site;
  const { request, resource, discovery, client_id, tokenRequest, tokens, keys, mcp, tool, result, readAttachment, call } =
    await connectChatGPT(site, write);
  assert.deepEqual(await result(tokens.access_token, livePath), (await getNote(livePath)).body);
  const range = { offset: 0, limit: 29 };
  assert.deepEqual(await result(tokens.access_token, largePath, range), (await getNote(largePath, { range })).body);
  assert.deepEqual(await result(tokens.access_token, invisiblePath), { error: 'not_found' });
  assert.deepEqual(await result(tokens.access_token, symlinkPath), { error: 'not_found' });
  assert.equal((await getNote(livePath, { token: tokens.access_token })).status, 401);
  const tools = await (await mcp(tokens.access_token, 'tools/list')).json();
  assert.deepEqual(tools.result.tools.map(tool => tool.name), ['read_note', 'list_notes', 'search_notes', 'list_note_links', 'read_attachment', 'read_proposal', ...(write ? ['edit_notes', 'retry_proposal'] : [])]);
  for (const { args, color } of attachmentCases) {
    const result = await readAttachment(args);
    const { body: { data, ...meta } } = await get('/api/attachment', args);
    assert.deepEqual(result.content[1], { type: 'image', mimeType: meta.mimeType, data });
    assert.deepEqual(firstRgbPixel(result.content[1].data), color);
    assert.deepEqual(JSON.parse(result.content[0].text), meta);
  }
  assert.deepEqual(await tool(tokens.access_token, 'read_attachment', { path: hiddenImage }),
    { isError: true, body: { error: 'not_found' } });
  const { body: listing } = await call('list_notes');
  assert.deepEqual(listing, (await get('/api/notes')).body);
  assert.equal((await result(tokens.access_token, listing.paths.find(path => path === livePath))).text, initialText);
  const { body: match } = await call('search_notes', { q: '共有する本文' });
  assert.deepEqual(match.paths, [relatedPath]);
  assert.equal((await result(tokens.access_token, match.paths[0])).text, relatedText);
  for (const q of ['Private', privateText]) assert.deepEqual((await call('search_notes', { q })).body.paths, []);
  await publish(livePath, liveWithLinks);
  const targets = await call('list_note_links', { path: livePath });
  assert.deepEqual(targets, { isError: false, body: (await get('/api/note/links', { path: livePath })).body });
  assert.deepEqual(targets.body.paths, [relatedPath, largePath]);
  assert.equal((await result(tokens.access_token, targets.body.paths[0])).text, relatedText);
  for (const target of markdownTargets) {
    const commit = await publish(livePath, `[関連](${encodeURI(target)}#heading)\n`);
    assert.deepEqual(await call('list_note_links', { path: livePath }), {
      isError: false, body: { commit, paths: [relatedPath] },
    });
  }
  await publish(archivedPrivatePath, 'Unrelated archive copy.\n');
  await publish(nestedPath, 'Source-relative note.\n');
  const nested = await publish(livePath, `[Target](${nestedLink})\n`);
  assert.deepEqual(await call('list_note_links', { path: livePath }), {
    isError: false, body: { commit: nested, paths: [nestedPath] },
  });
  const linkedPrivate = await publish(livePath, '[[Notes/Private]]\n');
  assert.deepEqual(await call('list_note_links', { path: livePath }), {
    isError: false, body: { commit: linkedPrivate, paths: [] },
  });
  const removedPrivate = await publish(invisiblePath);
  assert.deepEqual(await call('list_note_links', { path: livePath }), {
    isError: false, body: { commit: removedPrivate, paths: [] },
  });
  for (const path of [invisiblePath, missingPath, symlinkPath]) {
    assert.deepEqual(await call('list_note_links', { path }), { isError: true, body: { error: 'not_found' } });
  }
  await restart();
  assert.deepEqual((await (await request(discovery.jwks_uri)).json()).keys, keys);
  assert.deepEqual(await result(tokens.access_token, livePath), (await getNote(livePath)).body);
  const refresh = token => tokenRequest({ grant_type: 'refresh_token', refresh_token: token, resource });
  const refreshed = await refresh(tokens.refresh_token);
  assert.equal(refreshed.status, 200, await refreshed.clone().text());
  const next = await refreshed.json();
  const beforeEdit = remoteHead();
  const args = {
    commit: beforeEdit, requestId: 'oauth-edit', operations: [
      { op: 'append', path: livePath, text: '\r\nOAuth 追記\\\r\n' },
      { op: 'replace', path: largePath, start: 5, end: 17, text: 'status: OAuth' },
    ]
  };
  if (write) {
    const edited = await tool(next.access_token, 'edit_notes', args);
    assert.deepEqual(edited, {
      isError: false, body: {
        commit: remoteHead(), paths: [largePath, livePath], source: 'chatgpt', requestId: 'oauth-edit',
      }
    });
    assert.notEqual(remoteHead(), beforeEdit);
    const note = await result(next.access_token, livePath);
    assert.deepEqual(note, (await getNote(livePath)).body);
    assert.equal(note.text, '[[Notes/Private]]\n\r\nOAuth 追記\\\r\n');
    const rangedNote = await result(next.access_token, largePath, range);
    assert.deepEqual(rangedNote, (await getNote(largePath, { range })).body);
    assert.equal(Buffer.from(rangedNote.data, 'base64').subarray(0, 18).toString(),
      '---\r\nstatus: OAuth');
    await enableMoves();
    const moved = await tool(next.access_token, 'edit_notes', {
      commit: remoteHead(), operations: [{ op: 'move', path: relatedPath, to: missingPath }],
    });
    assert.equal(moved.isError, false, JSON.stringify(moved.body));
    assert.equal((await result(next.access_token, missingPath)).text, relatedText);
    const deletion = { commit: remoteHead(), operations: [{ op: 'delete', path: livePath }] };
    const approval = await tool(next.access_token, 'edit_notes', deletion);
    assert.equal(approval.body.error, 'approval_required');
    assert.match(approval.body.requestId, /^[a-f0-9]{64}$/);
    const pending = (await tool(next.access_token, 'read_proposal', {})).body;
    assert.equal(pending.source, 'chatgpt');
    assert.equal(pending.requestId, approval.body.requestId);
    const retry = await tool(next.access_token, 'retry_proposal', { retry: pending.candidate });
    assert.equal(retry.body.error, 'approval_required');
    assert.equal(retry.body.requestId, pending.requestId);
    assert.equal((await tool(next.access_token, 'read_proposal', { candidate: pending.candidate, path: livePath })).body.deleted, true);
    assert.deepEqual(await result(next.access_token, livePath), { ...note, commit: deletion.commit });
    assert.equal(remoteHead(), deletion.commit);
    const pc = await publish(livePath, 'PC\n', true);
    const resolution = await tool(next.access_token, 'edit_notes', {
      commit: pc, resolve: pending.candidate,
      operations: [{ op: 'append', path: livePath, text: 'AI\n' }]
    });
    assert.equal(resolution.body.error, 'approval_required');
    assert.equal(resolution.body.requestId, pending.requestId);
    assert.equal(remoteHead(), pc);
    const { open, decide } = await ownerLogin(t, baseUrl);
    assert.equal((await decide((await open()).ticket, 'cancel')).status, 200);
    assert.equal(remoteHead(), pc);
    assert.equal((await tool(next.access_token, 'edit_notes', {
      commit: pc,
      operations: [{ op: 'append', path: livePath, text: 'next' }]
    })).isError, false);
  } else {
    const call = await mcp(next.access_token, 'tools/call', { name: 'edit_notes', arguments: args });
    const outcome = await call.json();
    assert.ok(outcome.error || outcome.result?.isError);
    assert.equal(remoteHead(), beforeEdit);
  }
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
