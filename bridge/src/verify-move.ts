import { posix } from 'node:path';
import { Marked, type Token } from 'marked';
import { parseDocument, visit } from 'yaml';
import { safePath } from './git-notes.js';
import { UnclearLink, type Move } from './move-links.js';

type Link = { raw: string; start: number; end: number; wiki: boolean; offset?: number };
const wikiLink = /^!?\[\[([^\[\]\r\n]+)\]\]/;
const punctuation = /^[!-/:-@\[-`{-~]$/;
const unescape = (path: string) => path.replace(/\\([!-/:-@\[-`{-~])/g, '$1');
const destinationText = ({ raw, start, end }: Link) => raw.slice(start, end);
const markerCount = (raw: string) => raw.match(/%%|\$\$/g)?.length ?? 0;
const markdown = new Marked({
  extensions: [
    {
      name: 'obsidianComment', level: 'inline', start: source => source.indexOf('%%'),
      tokenizer(source) {
        const raw = /^%%[\s\S]*?%%/.exec(source)?.[0];
        if (raw) return { type: 'obsidianComment', raw };
      }
    },
    {
      name: 'obsidianCommentBlock', level: 'block',
      tokenizer(source) {
        const raw = /^ {0,3}%%[\s\S]*?%%[ \t]*(?:\n|$)/.exec(source)?.[0];
        if (raw) return { type: 'obsidianCommentBlock', raw };
      }
    },
    {
      name: 'obsidianMath', level: 'inline', start: source => source.indexOf('$'),
      tokenizer(source) {
        const raw = /^(?:\$\$[\s\S]+?\$\$|\$[^$\n]+\$)/.exec(source)?.[0];
        if (raw) return { type: 'obsidianMath', raw };
      }
    },
    {
      name: 'obsidianMathBlock', level: 'block',
      tokenizer(source) {
        const raw = /^ {0,3}\$\$[\s\S]*?\$\$[ \t]*(?:\n|$)/.exec(source)?.[0];
        if (raw) return { type: 'obsidianMathBlock', raw };
      }
    },
    {
      name: 'wikilink', level: 'inline', start: source => source.search(/!?\[\[/),
      tokenizer(source) {
        const raw = wikiLink.exec(source)?.[0];
        if (raw) return { type: 'wikilink', raw };
      }
    },
  ]
});

function wikiDestination(raw: string): Link {
  const path = wikiLink.exec(raw)![1]!.split(/#|\\?\|/, 1)[0]!;
  const start = raw.indexOf('[[') + 2 + path.length - path.trimStart().length;
  return { raw, start, end: start + path.trim().length, wiki: true };
}

function destination(token: Token): Link | undefined {
  const { type, raw } = token;
  if (type === 'wikilink') return wikiDestination(raw);
  if (type !== 'def' && type !== 'link' && type !== 'image') return;
  let i = type === 'def' ? (/^ {0,3}\[/.exec(raw)?.[0].length ?? -1)
    : raw.startsWith('![') ? 2 : raw.startsWith('[') ? 1 : -1;
  if (i < 0) return;
  let depth = 1;
  for (; i < raw.length; i++) {
    if (raw[i] === '\\' && punctuation.test(raw[i + 1] ?? '')) i++;
    else if (raw[i] === '[') depth++;
    else if (raw[i] === ']' && --depth === 0) break;
  }
  if (raw[i + 1] !== (type === 'def' ? ':' : '(')) return;
  i += 2;
  while (i < raw.length && /\s/.test(raw[i]!)) i++;
  const angle = raw[i] === '<';
  const start = angle ? ++i : i;
  let end: number | undefined;
  for (; i < raw.length; i++) {
    const char = raw[i]!;
    if (char === '\\' && punctuation.test(raw[i + 1] ?? '')) i++;
    else if (angle ? char === '>' : (!depth && char === ')') || /\s/.test(char)) break;
    else if (!angle && char === '(') depth++;
    else if (!angle && char === ')') depth--;
    else if (char === '#') end ??= i;
  }
  if (unescape(raw.slice(start, i)) !== unescape(String(token.href))) return;
  return { raw, start, end: end ?? i, wiki: false };
}

// Work on scalar source ranges, not deserialized objects: comments, keys and
// literal blocks must never become edit spans. Do not expand YAML aliases.
function frontmatterLinks(front: string): Link[] {
  if (!front.includes('[[')) return [];
  const doc = parseDocument(front, { schema: 'failsafe' });
  if (doc.errors.length) throw new Error('Cannot verify Properties');
  const links: Link[] = [];
  visit(doc, {
    Scalar(key, { type, value, range }) {
      if (key === 'key' || (type !== 'QUOTE_DOUBLE' && type !== 'QUOTE_SINGLE')
        || typeof value !== 'string' || wikiLink.exec(value)?.[0] !== value) return;
      if (!range || front.slice(range[0] + 1, range[1] - 1) !== value) throw new Error('Cannot verify escaped link');
      links.push({ ...wikiDestination(value), offset: range[0] + 1 });
    },
  });
  return links;
}

function noteLinks(text: string) {
  if (!text.includes('[')) return [];
  // Marked normalizes line endings; translate its offsets back before comparing bytes.
  const normalized = text.replace(/\r\n?/g, '\n');
  const opener = /^\uFEFF?---[ \t]*\n/.exec(normalized);
  const header = opener?.[0].length ?? 0;
  const close = header ? /^(?:---|\.\.\.)[ \t]*(?:\n|$)/m.exec(normalized.slice(header)) : null;
  const body = close ? header + close.index + close[0].length : 0;
  const links = close ? frontmatterLinks(normalized.slice(header, header + close.index)) : [];
  for (const link of links) link.offset! += header;
  const source = normalized.slice(body);
  const opaque = /%%[\s\S]*?(?:%%|$)|\$\$[\s\S]*?(?:\$\$|$)/g;
  let region = opaque.exec(source);
  let cursor = body;
  for (const block of markdown.lexer(source)) {
    const byRaw = new Map<string, Link[]>();
    // Direct inline tokens preserve source order even when code quotes a real link.
    const direct = new Map<Token, number>();
    if (block.type === 'paragraph' && block.tokens) {
      let start = 0;
      for (const token of block.tokens) {
        if (!block.raw.startsWith(token.raw, start)) break;
        direct.set(token, start);
        start += token.raw.length;
      }
    }
    const inline: [Link, number][] = [];
    let opaqueBlock = false;
    let codeMarkers = 0;
    const escapedCells = block.type === 'table' && block.raw.includes('\\|');
    markdown.walkTokens([block], token => {
      if (token.type === 'html') opaqueBlock = true;
      if (region && (token.type === 'code' || token.type === 'codespan')) {
        codeMarkers += markerCount(token.raw);
      }
      const link = destination(token);
      if (!link) return;
      links.push(link);
      // Marked unescapes table pipes; a different cell must not invalidate this link.
      if (link.raw.includes('\n') || (escapedCells && link.raw.includes('|'))) return;
      const start = direct.get(token);
      if (start !== undefined) {
        inline.push([link, start]);
        return;
      }
      const group = byRaw.get(link.raw);
      if (group) group.push(link);
      else byRaw.set(link.raw, [link]);
    });
    if (cursor < 0 || !normalized.startsWith(block.raw, cursor)) {
      cursor = -1;
      continue;
    }
    // Nested Markdown tokens have no source offsets. Use occurrences only if every
    // occurrence in the block is accounted for (including lookalikes in code or comments).
    const blockEnd = cursor + block.raw.length;
    let editableEnd = blockEnd;
    while (region && body + region.index < blockEnd) {
      const start = body + region.index;
      const end = start + region[0].length;
      // Ignore delimiters only when the lexer accounts for every marker as code.
      if (start >= cursor && codeMarkers && codeMarkers === markerCount(block.raw)) {
        opaque.lastIndex = blockEnd - body;
        region = opaque.exec(source);
        break;
      }
      // An Obsidian delimiter can cross Markdown block boundaries.
      if (end > cursor && start < cursor) opaqueBlock = true;
      if (end > blockEnd) {
        // Preserve links before the opening delimiter without splitting a code span.
        editableEnd = start;
        break;
      }
      region = opaque.exec(source);
    }
    if (!opaqueBlock) for (const [link, start] of inline) {
      if (cursor + start + link.raw.length <= editableEnd) link.offset = cursor + start;
    }
    if (!opaqueBlock) for (const [raw, group] of byRaw) {
      let at = block.raw.indexOf(raw);
      for (const link of group) {
        if (at < 0) break;
        if (cursor + at + raw.length <= editableEnd) link.offset = cursor + at;
        at = block.raw.indexOf(raw, at + 1);
      }
      if (at >= 0 || group.at(-1)?.offset === undefined) {
        for (const link of group) delete link.offset;
      }
    }
    cursor += block.raw.length;
  }
  if (text.length !== normalized.length) {
    const pairs = Array.from(text.matchAll(/\r\n/g), (match, i) => match.index - i);
    const translate = (index: number) => {
      let lo = 0, hi = pairs.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (pairs[mid]! < index) lo = mid + 1;
        else hi = mid;
      }
      return index + lo;
    };
    for (const link of links) if (link.offset !== undefined) {
      if (translate(link.offset + link.raw.length) - translate(link.offset) !== link.raw.length) delete link.offset;
      else link.offset = translate(link.offset);
    }
  }
  return links;
}

const fold = (text: string) => text.normalize('NFC').toLowerCase();
type Index = { suffixes: Map<string, Set<string>>; exact: Map<string, Set<string>> };

function indexPaths(notes: ReadonlyMap<string, string>, attachments: ReadonlySet<string>): Index {
  const suffixes = new Map<string, Set<string>>();
  const exact = new Map<string, Set<string>>();
  function add(index: Map<string, Set<string>>, name: string, path: string) {
    const key = fold(name);
    const paths = index.get(key);
    if (paths) paths.add(path);
    else index.set(key, new Set([path]));
  }
  function index(name: string, path: string) {
    add(exact, name, path);
    // Obsidian can shorten a wikilink at any folder boundary, not just to a basename.
    if (!name.includes('/')) add(suffixes, name, path);
    for (let i = name.indexOf('/'); i >= 0; i = name.indexOf('/', i + 1)) {
      add(suffixes, name.slice(i + 1), path);
    }
  }
  for (const path of notes.keys()) {
    index(path, path);
    index(path.replace(/\.md$/i, ''), path);
  }
  for (const path of attachments) index(path, path);
  return { suffixes, exact };
}

const empty: ReadonlySet<string> = new Set();

function targets(link: Link, source: string, { suffixes, exact }: Index) {
  const raw = destinationText(link);
  let path = link.wiki ? raw : unescape(raw);
  if (!path) return link.raw[link.end] === '#' ? new Set([source]) : empty;
  // Check external syntax both before and after decoding; never authorize URL changes.
  const unsafe = /[\\:\x00-\x1f\x7f?]|^\/\/|&(?:#|[\w]+;)/;
  if (unsafe.test(path)) return empty;
  if (!link.wiki) {
    if (/%(?:2f|5c)/i.test(path) || /(?:^|\/)(?:%2e(?:%2e|\.)?|\.%2e)(?:\/|$)/i.test(path)) return empty;
    try { path = decodeURIComponent(path); } catch { return empty; }
  }
  if (unsafe.test(path) || /[<>\[\]|]/.test(path)) return empty;
  const relativePath = /^(?:\.\/|(?:\.\.\/)+)/.exec(path);
  const tail = relativePath ? path.slice(relativePath[0].length) : path.replace(/^\//, '');
  if (tail.split('/').some(part => !part || part === '.' || part === '..')) return empty;
  if (path.startsWith('/')) return exact.get(fold(tail)) ?? empty;
  const relative = fold(posix.join(posix.dirname(source), path));
  if (relativePath) return exact.get(relative) ?? empty;
  const key = fold(path);
  if (!path.includes('/')) return suffixes.get(key) ?? empty;
  const rooted = exact.get(key);
  if (link.wiki) return rooted ?? suffixes.get(key) ?? empty;
  const local = exact.get(relative);
  return rooted && local && rooted !== local ? new Set([...rooted, ...local]) : rooted ?? local ?? empty;
}

export function verifyMove(notes: ReadonlyMap<string, string>, result: ReadonlyMap<string, string>,
  { path: from, to }: Move, attachments: ReadonlySet<string>): void {
  const unexpected = () => new Error('Unverified change in isolated Obsidian move');
  if (!safePath(from) || !safePath(to) || !notes.has(from) || notes.size !== result.size
    || attachments.has(to) || notes.has(to) || result.has(from)) throw unexpected();
  const before = indexPaths(notes, attachments);
  const after = indexPaths(result, attachments);
  for (const [source, text] of notes) {
    const path = source === from ? to : source;
    const updated = result.get(path);
    if (typeof updated !== 'string') throw unexpected();
    const oldLinks = noteLinks(text);
    const newLinks = text === updated ? oldLinks : noteLinks(updated);
    if (oldLinks.length !== newLinks.length) throw unexpected();
    const edits: { old: number; new: number; oldLength: number; newLength: number }[] = [];
    for (let i = 0; i < oldLinks.length; i++) {
      const old = oldLinks[i]!;
      const next = newLinks[i]!;
      const oldTargets = targets(old, source, before);
      const newTargets = targets(next, path, after);
      const changed = destinationText(old) !== destinationText(next);
      if (oldTargets.size > 1 || newTargets.size > 1) {
        if (changed || source !== path || oldTargets.has(from) || newTargets.has(to)
          || oldTargets.size !== newTargets.size || [...oldTargets].some(target => !newTargets.has(target))) {
          throw new UnclearLink(source, old.raw);
        }
        continue;
      }
      const target = oldTargets.has(from) ? to : oldTargets.values().next().value;
      if (!changed && target === undefined && newTargets.size) throw new UnclearLink(source, old.raw);
      if (target === undefined ? newTargets.size !== 0 : !newTargets.has(target)) throw unexpected();
      if (!changed) continue;
      if (target === undefined || old.wiki !== next.wiki) throw unexpected();
      if (old.offset === undefined || next.offset === undefined) throw new UnclearLink(source, old.raw);
      const still = targets(old, path, after);
      if (target !== to && still.size === 1 && still.has(target)) throw unexpected();
      edits.push({
        old: old.offset + old.start, new: next.offset + next.start,
        oldLength: old.end - old.start, newLength: next.end - next.start
      });
    }
    if (text === updated) continue;
    edits.sort((a, b) => a.old - b.old);
    let oldEnd = 0, newEnd = 0;
    for (const edit of edits) {
      if (edit.old < oldEnd || edit.new - newEnd !== edit.old - oldEnd
        || !updated.startsWith(text.slice(oldEnd, edit.old), newEnd)) throw unexpected();
      oldEnd = edit.old + edit.oldLength;
      newEnd = edit.new + edit.newLength;
    }
    if (text.length - oldEnd !== updated.length - newEnd || !updated.startsWith(text.slice(oldEnd), newEnd)) throw unexpected();
  }
}
