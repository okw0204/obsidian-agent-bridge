import { posix } from 'node:path';
import { Marked } from 'marked';

const nonNoteExtension = /\.(?:avif|bmp|gif|jpe?g|png|svg|webp|flac|m4a|mp3|ogg|wav|webm|mkv|mov|mp4|ogv|pdf|canvas|base)$/i;

const markdown = new Marked({ extensions: [{
  name: 'obsidianCommentBlock',
  level: 'block',
  tokenizer(source) {
    const marker = /^ {0,3}%%/.exec(source);
    if (!marker) return;
    const end = source.indexOf('%%', marker[0].length);
    if (end === -1) return;
    const lineEnd = /^[ \t]*(?:\n|$)/.exec(source.slice(end + 2));
    if (lineEnd) return { type: 'obsidianCommentBlock', raw: source.slice(0, end + 2 + lineEnd[0].length) };
  },
}, {
  name: 'obsidianComment',
  level: 'inline',
  start: source => source.indexOf('%%'),
  tokenizer(source) {
    if (!source.startsWith('%%')) return;
    const end = source.indexOf('%%', 2);
    if (end !== -1) return { type: 'obsidianComment', raw: source.slice(0, end + 2) };
  },
}, {
  name: 'wikilink',
  level: 'inline',
  start: source => source.search(/!?\[\[/),
  tokenizer(source) {
    const match = /^!?\[\[([^\[\]\r\n]+)\]\]/.exec(source);
    if (match) return { type: 'wikilink', raw: match[0], target: match[1] };
  },
}] });

function resolve(source: string, rawTarget: string, wiki: boolean, visible: ReadonlyMap<string, string>) {
  let target = rawTarget.split('#', 1)[0].trim();
  if (!wiki) {
    try { target = decodeURIComponent(target); } catch { return; }
  }
  if (!target || target.startsWith('//') || /[\\:\x00-\x1f\x7f]/.test(target) || nonNoteExtension.test(target)) return;
  if (!/\.md$/i.test(target)) target += '.md';

  const relative = posix.join(posix.dirname(source), target);
  if (target.startsWith('./') || target.startsWith('../')) {
    return visible.has(relative) ? relative : undefined;
  }
  if (target.includes('/')) {
    const rooted = target.startsWith('/');
    if (!wiki && !rooted && visible.has(relative)) return relative;
    const path = posix.normalize(rooted ? target.slice(1) : target);
    return visible.has(path) ? path : undefined;
  }
  if (visible.has(relative)) return relative;
  if (visible.has(target)) return target;
  let path: string | undefined;
  for (const candidate of visible.keys()) {
    if (!candidate.endsWith(`/${target}`)) continue;
    if (path !== undefined) return;
    path = candidate;
  }
  return path;
}

export function relatedPaths(source: string, text: string, visible: ReadonlyMap<string, string>) {
  const paths = new Set<string>();
  markdown.walkTokens(markdown.lexer(text), token => {
    const wiki = token.type === 'wikilink';
    const target = wiki ? String(token.target).split(/\\?\|/, 1)[0]
      : token.type === 'link' || token.type === 'image' ? token.href : undefined;
    if (typeof target !== 'string') return;
    const path = resolve(source, target, wiki, visible);
    if (path && path !== source) paths.add(path);
  });
  return [...paths].sort();
}
