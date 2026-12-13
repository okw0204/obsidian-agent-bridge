import { posix } from 'node:path';

type Link = { start: number; end: number; raw: string; target: string | null; fragment: string; valid: boolean };
export type Snapshot = Map<string, { text: string; links: Link[] }>;
export type Move = { path: string; to: string };

export class UnclearLink extends Error {
  constructor(readonly path: string, readonly raw: string) {
    super('Cannot preserve the destination of an internal link');
  }
}

type Destination = { start: number; end: number; wiki: boolean };
const escaped = /^[!-/:-@\[-`{-~]$/;

// Locate only the file path, leaving fragments, labels, and formatting untouched.
function destination(raw: string): Destination | undefined {
  const open = raw.startsWith('!') ? 1 : 0;
  if (raw.startsWith('[[', open) && raw.endsWith(']]')) {
    const inner = raw.slice(open + 2, -2);
    const path = inner.split(/#|\\?\|/, 1)[0]!;
    const start = open + 2 + path.length - path.trimStart().length;
    return { start, end: start + path.trim().length, wiki: true };
  }
  if (raw[open] !== '[') return;
  let depth = 1;
  let i = open + 1;
  for (; i < raw.length; i++) {
    if (raw[i] === '\\' && escaped.test(raw[i + 1] ?? '')) i++;
    else if (raw[i] === '[') depth++;
    else if (raw[i] === ']' && --depth === 0) break;
  }
  const definition = raw[i + 1] === ':';
  if (!definition && (raw[i + 1] !== '(' || !raw.endsWith(')'))) return;
  i += 2;
  while (/\s/.test(raw[i] ?? '')) i++;
  const angle = raw[i] === '<';
  const start = angle ? ++i : i;
  for (; i < raw.length; i++) {
    const char = raw[i]!;
    if (char === '\\' && escaped.test(raw[i + 1] ?? '')) i++;
    else if (char === '#' || (angle ? char === '>' : (char === ')' && depth === 0) || /\s/.test(char))) {
      return { start, end: i, wiki: false };
    } else if (!angle && char === '(') depth++;
    else if (!angle && char === ')') depth--;
  }
  if (definition) return { start, end: i, wiki: false };
}

const withoutMd = (path: string) => path.replace(/\.md$/i, '');

function ambiguous(link: Link, before: Snapshot, { path: from, to }: Move, changed: boolean) {
  const dest = destination(link.raw);
  if (!dest) return false;
  let name = link.raw.slice(dest.start, dest.end);
  if (!dest.wiki) name = name.replace(/\\([!-/:-@\[-`{-~])/g, '$1');
  try { name = decodeURIComponent(name); } catch { /* A literal percent is also a filename character. */ }
  name = withoutMd(name).toLowerCase();
  if (!name || /^(?:\/|\.\.?\/)/.test(name)) return false;
  const matches = (path: string) => {
    path = withoutMd(path).toLowerCase();
    return path === name || path.endsWith(`/${name}`);
  };
  if (!changed && !matches(from) && !matches(to)) return false;
  let found = false;
  for (const path of before.keys()) {
    if (!matches(path)) continue;
    if (found) return true;
    found = true;
  }
  return false;
}

function encodePath(path: string) {
  return path.split('/').map(part => encodeURIComponent(part).replace(/[!'()*]/g,
    char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)).join('/');
}

function preserve(link: Link, current: Link, before: Snapshot, path: string, sourceMoved: boolean, move: Move) {
  // Obsidian can choose one of several same-name matches even without an explicit path.
  if (ambiguous(link, before, move, sourceMoved || current.raw !== link.raw || current.target !== link.target)) {
    throw new UnclearLink(path, link.raw);
  }
  if (link.target === null) return link.raw;
  const target = link.target === move.path ? move.to : link.target;
  const same = current.target === target && current.fragment === link.fragment && (!link.valid || current.valid);
  if (same && current.raw === link.raw) return current.raw;
  const original = destination(link.raw);
  if (!original) throw new UnclearLink(path, link.raw);
  const updated = current.target === target ? destination(current.raw) : undefined;
  let replacement: string;
  if (original.start === original.end && target === path && link.fragment) {
    replacement = '';
  } else if (updated && updated.wiki === original.wiki && (updated.start !== updated.end || (target === path && link.fragment))) {
    replacement = current.raw.slice(updated.start, updated.end);
  } else {
    const relative = posix.relative(posix.dirname(path), target);
    replacement = relative.startsWith('../') ? relative : `./${relative}`;
    if (original.wiki) {
      const stem = withoutMd(replacement);
      if (!/\.md$/i.test(stem)) replacement = stem;
      if (/[\[\]#|]/.test(replacement)) throw new UnclearLink(path, link.raw);
    } else {
      replacement = encodePath(replacement);
    }
  }
  const raw = link.raw.slice(0, original.start) + replacement + link.raw.slice(original.end);
  if (!same && raw === current.raw) throw new UnclearLink(path, link.raw);
  return raw;
}

function spanMatches(text: string, { start, end, raw }: Link, offset: number) {
  return Number.isSafeInteger(start) && start >= offset && end === start + raw.length
    && raw.length > 0 && text.startsWith(raw, start);
}

// Pass the original snapshot again after writing the returned texts and rereading Obsidian.
export function repair(before: Snapshot, after: Snapshot, move: Move): Map<string, string> {
  const { path: from, to } = move;
  const changed = new Map<string, string>();
  if (before.size !== after.size || !before.has(from) || !after.has(to)
    || from !== to && (before.has(to) || after.has(from))) {
    throw new Error('Unexpected note set after Obsidian move');
  }
  for (const [source, note] of before) {
    const path = source === from ? to : source;
    const current = after.get(path);
    if (!current || current.links.length !== note.links.length) throw new Error('Unexpected links after Obsidian move');
    let oldEnd = 0;
    let newEnd = 0;
    let copyFrom = 0;
    let parts: string[] | undefined;
    const sameText = note.text === current.text;
    for (let i = 0; i < note.links.length; i++) {
      const link = note.links[i]!;
      const updated = current.links[i]!;
      if (!spanMatches(note.text, link, oldEnd) || !spanMatches(current.text, updated, newEnd)
        || link.start - oldEnd !== updated.start - newEnd
        || (!(sameText && oldEnd === newEnd) && !current.text.startsWith(note.text.slice(oldEnd, link.start), newEnd))) {
        throw new Error('Unexpected text outside matched links after Obsidian move');
      }
      const raw = preserve(link, updated, before, path, source !== path, move);
      if (raw !== updated.raw) {
        (parts ??= []).push(current.text.slice(copyFrom, updated.start), raw);
        copyFrom = updated.end;
      }
      oldEnd = link.end;
      newEnd = updated.end;
    }
    if (note.text.length - oldEnd !== current.text.length - newEnd
      || !sameText && !current.text.startsWith(note.text.slice(oldEnd), newEnd)) {
      throw new Error('Unexpected text outside matched links after Obsidian move');
    }
    if (parts) {
      parts.push(current.text.slice(copyFrom));
      changed.set(path, parts.join(''));
    }
  }
  return changed;
}
