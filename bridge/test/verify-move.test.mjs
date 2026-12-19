import assert from 'node:assert/strict';
import test from 'node:test';
import { UnclearLink } from '../dist/move-links.js';
import { verifyMove } from '../dist/verify-move.js';

const from = 'Notes/Old.md';
const to = 'Archive/Nested/New name.md';
const move = { path: from, to };
const reader = 'Inbox/Reader.md';
const attachment = 'Notes/image.png';
const attachments = new Set([attachment]);

function verify(oldText, newText, oldMoved = '# Heading\nText ^id', newMoved = oldMoved, extra = []) {
  return verifyMove(new Map([[from, oldMoved], [reader, oldText], ...extra]),
    new Map([[to, newMoved], [reader, newText], ...extra]), move, attachments);
}

test('A move preserves wikilink aliases, fragments, Markdown titles, and nested inline embeds', () => {
  const oldText = [
    '> [[Notes/Old#^id|label]] [note](<../Notes/Old.md#Heading> "title")',
    '',
    '[read][id]',
    '',
    '[id]: ../Notes/Old.md#Heading "reference title"',
  ].join('\r\n');
  const newText = oldText.replace('Notes/Old#', 'Archive/Nested/New name#')
    .replaceAll('../Notes/Old.md', '../Archive/Nested/New%20name.md');
  const oldMoved = '# Heading\nText ^id\n\n[![image](./image.png)](https://example.com) [[#^id]]';
  verify(oldText, newText, oldMoved, oldMoved.replace('./image.png', '../../Notes/image.png'));
  verify(oldText, newText, oldMoved, oldMoved.replace('./image.png', 'image.png'));
  for (const context of ['| Note |\n| --- |\n| [[Notes/Old]] |', '```\n$$\n```\n\n[[Notes/Old]]',
    '| Text | Note |\n| --- | --- |\n| a \\| b | [[Notes/Old]] |',
    '`$$` [[Notes/Old]]\n\nBody', '`%%` [[Notes/Old]]\n\nBody',
    '[[Notes/Old]]\n%%\n\nComment\n%%', '[[Notes/Old]]\n$$\n\nx\n$$',
    '> ```\n> %%\n> ```\n\n[[Notes/Old]]', '> ```\n> $$\n> ```\n\n[[Notes/Old]]',
    '```\n%%\n```\n\n[[Notes/Old]]', '[link](../Notes/Old%2Emd)']) {
    const next = context.replace('Notes/Old', context.startsWith('[link]')
      ? 'Archive/Nested/New%20name' : 'Archive/Nested/New name');
    assert.throws(() => verify(context, context));
    verify(context, next);
  }
});

test('Properties and lists must follow the moved note without changing comments', () => {
  for (const field of ['related: "[[Notes/Old#^id|label]]"', 'related: ["[[Notes/Old#^id|label]]"]',
    "related:\n  - '[[Notes/Old#^id|label]]'"]) {
    const oldText = `---\ntags: [a, b]\n${field} # [[Notes/Old#^id|label]]\n---\n\n[[Future]]`;
    const newText = oldText.replace('Notes/Old', 'Archive/Nested/New name');
    assert.throws(() => verify(oldText, oldText));
    verify(oldText, newText);
    assert.throws(() => verify(oldText, newText.replace('# [[Notes/Old', '# [[Archive/Nested/New name')));
  }
});

test('A move can pin a formerly unique shorthand if the new filename introduces ambiguity', () => {
  verify('[[New name]]', '[[../Inbox/New name]]', undefined, undefined, [['Inbox/New name.md', '# Other']]);
  assert.throws(() => verify('[[New name]]', '[[New name]]', undefined, undefined,
    [['Inbox/New name.md', '# Other']]), UnclearLink);
  assert.throws(() => verify('[[Old]]', '[[Archive/Nested/New name]]', undefined, undefined,
    [['Archive/Old.md', '# Other']]), UnclearLink);
  assert.throws(() => verify('', '', '[[./Missing]]', '[[./Missing]]',
    [['Archive/Nested/Missing.md', '# Existing']]), UnclearLink);
});

test('Folder-qualified wikilinks match a unique path suffix without overriding explicit paths', () => {
  const path = 'Notes/Project/Old.md';
  const to = 'Archive/New.md';
  const old = '[[Project/Old]]';
  const updated = '[[Archive/New]]';
  function check(before, after, extra = []) {
    const other = extra.map(name => [name, 'Other']);
    verifyMove(new Map([[path, 'Moved'], [reader, before], ...other]),
      new Map([[to, 'Moved'], [reader, after], ...other]), { path, to }, attachments);
  }
  check(old, updated, ['Other/NotProject/Old.md']);
  check('[[Project/Old.md#Title|alias]]', '[[Archive/New.md#Title|alias]]');
  assert.throws(() => check(old, old));
  assert.throws(() => check(old, updated, ['Other/Project/Old.md']), UnclearLink);
  assert.throws(() => check(old, updated, ['Project/Old.md']));
  for (const explicit of ['[[/Project/Old]]', '[[./Project/Old]]', '[Old](Project/Old.md)']) {
    assert.throws(() => check(explicit, explicit.replace('Project/Old', 'Archive/New')));
  }
});

test('The result must contain exactly the requested rename', () => {
  const notes = new Map([[from, 'one'], [reader, 'two']]);
  for (const result of [
    new Map([[from, 'one'], [reader, 'two']]),
    new Map([[to, 'one'], ['Inbox/Other.md', 'two']]),
    new Map([[to, 'one'], [reader, 'two'], ['Added.md', 'three']]),
    new Map([[to, 'two'], [reader, 'one']]),
  ]) assert.throws(() => verifyMove(notes, result, move, attachments));
});

test('A worker cannot change labels, fragments, prose, unrelated targets, or stale destinations', () => {
  const oldText = 'body [[Notes/Old#^id|label]] [note](../Notes/Old.md#Heading "title") [[Other]]';
  const updated = oldText.replace('Notes/Old#', 'Archive/Nested/New name#')
    .replace('../Notes/Old.md', '../Archive/Nested/New%20name.md');
  const unchangedOther = [['Inbox/Other.md', '# Other']];
  verify(oldText, updated, undefined, undefined, unchangedOther);
  for (const corrupt of [
    oldText,
    updated.replace('body ', 'tampered '),
    updated.replace('|label', '|changed'),
    updated.replace('#^id', '#Heading'),
    updated.replace('"title"', '"changed"'),
    updated.replace('[[Other]]', '[[Inbox/Other]]'),
    updated.replace('Archive/Nested/New name', 'Inbox/Other'),
    updated.replace('Archive/Nested/New name', 'Archive/Nested/Unrelated/../New name'),
    updated.replace('../Archive/Nested/New%20name.md', './../Archive/Nested/New%20name.md'),
    updated.replace('../Archive/Nested/New%20name.md', '../Archive%2fNested/New%20name.md'),
    updated.replace('../Archive/Nested/New%20name.md', 'https://example.com'),
    updated + ' [[Archive/Nested/New name]]',
  ]) assert.throws(() => verify(oldText, corrupt, undefined, undefined, unchangedOther));
  assert.throws(() => verify('[[Future]]', '[[Archive/Nested/New name]]'));
  assert.throws(() => verify('', '', '![image](./image.png)'));
});

test('Link-like text in code, comments, math, escaped literals, and YAML values is not editable', () => {
  const oldLink = '[[Notes/Old]]';
  const newLink = '[[Archive/Nested/New name]]';
  for (const text of [
    '`[[Notes/Old]]`',
    '`[[Notes/Old]]\n%%\n%%\nend`',
    '`[[Notes/Old]]\n$$\n$$\nend`',
    '```markdown\n[[Notes/Old]]\n```',
    '    [[Notes/Old]]',
    '<!-- [[Notes/Old]] -->',
    '%%\n\n[[Notes/Old]]\n\n%%',
    '$$\n\n[[Notes/Old]]\n\n$$',
    '\\[[Notes/Old]]',
    '---\nrelated: "sample [[Notes/Old]]"\n---',
    '---\nrelated: |\n  [[Notes/Old]]\n---',
    '---\nexample: "\n  related: \'[[Notes/Old]]\'\n  "\n---',
  ]) {
    verify(text, text);
    assert.throws(() => verify(text, text.replace(oldLink, newLink)), text);
  }
  const malformed = '---\nexample: "\nrelated: \'[[Notes/Old]]\'\n"\n---';
  assert.throws(() => verify(malformed, malformed));
  assert.throws(() => verify(malformed, malformed.replace(oldLink, newLink)));
  const both = `${oldLink} \`${oldLink}\``;
  verify(both, `${newLink} \`${oldLink}\``);
  verify(`\`${oldLink}\` ${oldLink}`, `\`${oldLink}\` ${newLink}`);
  assert.throws(() => verify(both, both.replace(`\`${oldLink}\``, `\`${newLink}\``)));
});
