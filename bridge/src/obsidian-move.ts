import { execFile } from 'node:child_process';
import { constants, type Stats } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, rmdir, unlink } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { promisify } from 'node:util';
import { z } from 'zod';
import { safePath, type NoteSnapshot } from './git-notes.js';
import { attachmentType } from './attachments.js';
import { repair, UnclearLink, type Move, type Snapshot } from './move-links.js';

const exec = promisify(execFile);
const lockName = '.bridge-move';
const snapshotOutput = z.object({
  vault: z.string(), ready: z.boolean(), unclear: z.object({ path: z.string(), raw: z.string() }).optional(),
  attachments: z.array(z.string()).optional(),
  notes: z.array(z.tuple([z.string(), z.object({
    text: z.string(), links: z.array(z.object({
      start: z.number().int().nonnegative(), end: z.number().int().nonnegative(), raw: z.string(),
      target: z.string().nullable(), fragment: z.string(), valid: z.boolean(),
    })),
  })])),
});

// The only substituted value is base64-encoded path data, not executable input.
const snapshotCode = `async expected => {
  const fs = require('node:fs');
  const path = require('node:path');
  const vault = fs.realpathSync(app.vault.adapter.getBasePath());
  const pending = () => JSON.stringify({ vault, ready: false, notes: [] });
  if (vault !== expected) return pending();
  const metadata = app.metadataCache;
  const files = new Map();
  for (const file of app.vault.getMarkdownFiles()) {
    const absolute = path.resolve(vault, file.path);
    let text;
    try {
      if (!absolute.startsWith(vault + path.sep) || fs.realpathSync(absolute) !== absolute) return pending();
      text = await app.vault.read(file);
    } catch (error) {
      if (error.code === 'ENOENT') return pending();
      throw error;
    }
    const cache = metadata.getFileCache(file);
    if (!cache) return pending();
    files.set(file.path, { file, text, cache });
  }
  const notes = [];
  for (const [name, { file, text, cache }] of files) {
    if (metadata.getFileCache(file) !== cache) return pending();
    const links = [];
    function add(reference, start, end) {
      if (reference.link.startsWith('//') || /^[a-z][a-z0-9+.-]*:/i.test(reference.link)) return;
      const linkpath = reference.link.split('#', 1)[0];
      const subpath = reference.link.slice(linkpath.length);
      const dest = linkpath ? metadata.getFirstLinkpathDest(linkpath, name) : file;
      const target = dest ? dest.path : null;
      const destCache = dest && files.get(dest.path)?.cache;
      let fragment = subpath;
      try { fragment = decodeURIComponent(subpath); } catch {}
      const valid = !subpath || (fragment.startsWith('#^')
        ? !!destCache?.blocks && Object.hasOwn(destCache.blocks, fragment.slice(2))
        : !!destCache?.headings?.some(h => h.heading === fragment.slice(1)));
      links.push({ start, end, raw: reference.original, target, fragment, valid });
    }
    for (const reference of [...(cache.links || []), ...(cache.embeds || [])]) {
      const { start, end } = reference.position;
      if (text.slice(start.offset, end.offset) !== reference.original) return pending();
      add(reference, start.offset, end.offset);
    }
    for (const ref of cache.referenceLinks || []) {
      const { start, end } = ref.position;
      const raw = text.slice(start.offset, end.offset);
      const offset = start.offset + raw.length - raw.trimStart().length;
      if (!raw.trimStart().startsWith('[')) return pending();
      add({ link: ref.link, original: raw.trimStart() }, offset, end.offset);
    }
    const properties = new Map();
    for (const reference of cache.frontmatterLinks || []) {
      const raw = reference.original;
      if (!properties.has(raw)) properties.set(raw, []);
      properties.get(raw).push(reference);
    }
    const position = cache.frontmatterPosition;
    for (const [raw, group] of properties) {
      let offsets = [];
      if (position && raw) {
        let index = text.indexOf(raw, position.start.offset);
        while (index >= 0 && index + raw.length <= position.end.offset) {
          offsets.push(index);
          index = text.indexOf(raw, index + raw.length);
        }
      }
      if (offsets.length > group.length) {
        offsets = offsets.filter(index => {
          const line = text.slice(text.lastIndexOf(String.fromCharCode(10), index) + 1, index);
          const unquoted = line.replace(/"(?:[^"\\\\]|\\\\.)*"|'(?:[^']|'')*'/g, '');
          return !/(?:^|\\s)#/.test(unquoted);
        });
      }
      if (offsets.length !== group.length) {
        return JSON.stringify({ vault, ready: true, notes: [], unclear: { path: name, raw } });
      }
      group.forEach((reference, i) => add(reference, offsets[i], offsets[i] + raw.length));
    }
    links.sort((a, b) => a.start - b.start || a.end - b.end);
    notes.push([name, { text, links }]);
  }
  const attachments = app.vault.getFiles().filter(file => !files.has(file.path)).map(file => file.path);
  return JSON.stringify({ vault, ready: true, notes, attachments });
}`.split('\n').map(line => line.trim()).join(' ');

const safeNote = (path: string) => safePath(path) && /\.md$/i.test(path);
const same = (a: Stats, b: Stats) => a.dev === b.dev && a.ino === b.ino;
const missing = (error: unknown) => error instanceof Error && 'code' in error && error.code === 'ENOENT';
const statIfPresent = (path: string) => lstat(path).catch(error => { if (!missing(error)) throw error; });
const unsafe = () => new Error('作業用 Vault の安全性を確認できません');

export async function moveNotes(vault: string, notes: Map<string, string>, move: Move,
  attachments: ReadonlyMap<string, string>, view: Pick<NoteSnapshot, 'copyBlob'>): Promise<Map<string, string>> {
  const { path: from, to } = move;
  const name = basename(vault);
  if (!isAbsolute(vault) || !name || /[\\=\x00-\x1f\x7f]/.test(name) || !notes.has(from) || notes.has(to)
    || !safeNote(to) || ![...notes.keys()].every(safeNote)) throw unsafe();
  if (!(await lstat(vault)).isDirectory()) throw unsafe();
  const root = await realpath(vault);
  const dirs = new Map([[root, await lstat(root)]]);
  const files = new Map<string, Stats>();
  const lock = join(root, lockName);
  const cli = async (...args: string[]) => {
    try {
      return (await exec('obsidian', [`vault=${name}`, ...args], { timeout: 10_000, maxBuffer: 256 * 1024 * 1024 })).stdout;
    } catch {
      throw new Error('作業用 Vault の Obsidian CLI を実行できません');
    }
  };
  const encodedRoot = Buffer.from(root).toString('base64');
  const code = `(${snapshotCode})(require('node:buffer').Buffer.from('${encodedRoot}', 'base64').toString('utf8'))`;
  async function snapshot(): Promise<Snapshot | undefined> {
    const out = (await cli('eval', `code=${code}`)).trim().replace(/^=>\s*/, '');
    let value: z.infer<typeof snapshotOutput>;
    try { value = snapshotOutput.parse(JSON.parse(out)); } catch { throw unsafe(); }
    if (value.vault !== root) throw unsafe();
    if (value.unclear) throw new UnclearLink(value.unclear.path, value.unclear.raw);
    if (value.ready && (!value.attachments || value.attachments.length !== staged.size
      || value.attachments.some(path => !staged.has(path)))) return;
    return value.ready ? new Map(value.notes) : undefined;
  }

  async function checkDir(path: string): Promise<void> {
    if (path !== root) await checkDir(dirname(path));
    const owned = dirs.get(path);
    const current = await lstat(path);
    if (!owned || !current.isDirectory() || !same(current, owned)) throw unsafe();
  }
  async function makeDir(path: string): Promise<void> {
    if (dirs.has(path)) return checkDir(path);
    await makeDir(dirname(path));
    await mkdir(path, { mode: 0o700 });
    dirs.set(path, await lstat(path));
  }
  async function checkEmpty(locked: boolean) {
    await checkDir(root);
    const entries = await readdir(root, { withFileTypes: true });
    if (entries.some(entry => !entry.isDirectory() || (entry.name !== '.obsidian' && (!locked || entry.name !== lockName)))) {
      throw unsafe();
    }
  }
  async function ownedFile(path: string, writable = false) {
    const absolute = join(root, path);
    await checkDir(dirname(absolute));
    const owned = files.get(absolute);
    const handle = await open(absolute, (writable ? constants.O_RDWR : constants.O_RDONLY) | constants.O_NOFOLLOW);
    try {
      const current = await handle.stat();
      if (!owned || !current.isFile() || current.nlink !== 1 || !same(current, owned)) throw unsafe();
      return handle;
    } catch (error) {
      await handle.close();
      throw error;
    }
  }
  async function readOwned(path: string) {
    const handle = await ownedFile(path);
    return handle.readFile('utf8').finally(() => handle.close());
  }
  async function reread(paths: ReadonlySet<string>, expected?: ReadonlyMap<string, string>) {
    const deadline = Date.now() + 5_000;
    let unclear: UnclearLink | undefined;
    do {
      let indexed: Snapshot | undefined;
      try {
        indexed = await snapshot();
        unclear = undefined;
      } catch (error) {
        if (!(error instanceof UnclearLink)) throw error;
        unclear = error;
      }
      if (indexed?.size === paths.size && [...paths].every(path => indexed.has(path))) {
        let consistent = true;
        for (const [path, { text, links }] of indexed) {
          if (text !== await readOwned(path) || (expected && text !== expected.get(path)) || links.some(link =>
            link.end <= link.start || link.end > text.length || link.raw !== text.slice(link.start, link.end)
            || (link.target !== null && !paths.has(link.target) && !staged.has(link.target)))) {
            consistent = false;
            break;
          }
        }
        if (consistent) return indexed;
      }
      await setTimeout(100);
    } while (Date.now() < deadline);
    if (unclear) throw unclear;
    throw new Error('Obsidian の索引が作業用 Vault と一致しません');
  }

  const staged = new Set<string>();
  await checkEmpty(false);
  await reread(new Set());
  try {
    await makeDir(lock);
    await checkEmpty(true);
    const destination = join(root, to);
    const source = join(root, from);
    await makeDir(dirname(destination));
    // Resolve relative embeds in Obsidian, but never stage attachments in the Git diff.
    for (const [path, oid] of attachments) {
      if (!safePath(path) || !attachmentType(path)) throw unsafe();
      const absolute = join(root, path);
      await makeDir(dirname(absolute));
      await view.copyBlob(oid, absolute);
      files.set(absolute, await lstat(absolute));
      staged.add(path);
    }
    for (const [path, text] of notes) {
      const absolute = join(root, path);
      await makeDir(dirname(absolute));
      const handle = await open(absolute, 'wx', 0o600);
      try {
        files.set(absolute, await handle.stat());
        await handle.writeFile(text);
      } finally {
        await handle.close();
      }
    }
    const paths = new Set(notes.keys());
    const before = await reread(paths, notes);
    if (await statIfPresent(destination)) throw unsafe();
    // A successful rename preserves the inode, including if the CLI times out after renaming.
    files.set(destination, files.get(source)!);
    await cli('move', `path=${from}`, `to=${to}`);
    paths.delete(from);
    paths.add(to);
    const after = await reread(paths);
    if (await statIfPresent(source)) throw unsafe();
    const final = new Map<string, string>();
    for (const [path, { text }] of after) final.set(path, text);
    const corrections = repair(before, after, move, staged);
    for (const [path, text] of corrections) {
      if (await readOwned(path) !== final.get(path)) throw unsafe();
      const handle = await ownedFile(path, true);
      try {
        await handle.writeFile(text);
        await handle.truncate(Buffer.byteLength(text));
      } finally {
        await handle.close();
      }
      final.set(path, text);
    }
    if (corrections.size && repair(before, await reread(paths, final), move, staged).size) {
      throw new Error('Obsidian のリンク修正を確認できません');
    }
    return final;
  } finally {
    let clean = true;
    for (const [path, owned] of files) {
      try {
        await checkDir(dirname(path));
        const current = await statIfPresent(path);
        if (!current) continue;
        if (!current.isFile() || !same(current, owned) || current.nlink !== 1) throw unsafe();
        await unlink(path);
      } catch { clean = false; }
    }
    for (const path of [...dirs.keys()].reverse()) {
      if (path === root) continue;
      try {
        await checkDir(path);
        await rmdir(path);
      } catch { clean = false; }
    }
    if (!clean) throw new Error('作業用 Vault の一時ファイルを安全に片付けられません');
  }
}
