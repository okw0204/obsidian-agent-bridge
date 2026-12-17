import type { Batch } from './note-edits.js';

const entities: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, char => entities[char]!);
}

function display(value: string, multiline = false): string {
  return escapeHtml(value.replace(/[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}]/gu, char => {
    if (multiline && (char === '\n' || char === '\t')) return char;
    return `⟦U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}⟧`;
  }));
}

export function page(title: string, content: string): string {
  const heading = display(title);
  return `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${heading}</title>
<style>
  :root { color-scheme: light; color: #192126; background: #fff; font: 100%/1.65 system-ui, sans-serif; }
  body { max-width: 52rem; margin: 0 auto; padding: 1.25rem 1rem 2rem; overflow-wrap: anywhere; }
  h1, h2, h3 { line-height: 1.35; }
  h1 { font-size: 1.6rem; }
  h2 { font-size: 1.25rem; }
  h3 { font-size: 1rem; }
  section, footer { margin-block-start: 2rem; }
  dl, ul { margin-block: .5rem; }
  dt { font-weight: 650; }
  dd { margin: 0 0 .75rem; }
  a { color: #075067; text-underline-offset: .2em; }
  footer a { display: inline-flex; align-items: center; min-height: 2.75rem; }
  section a { display: block; min-height: 2.75rem; }
  :focus-visible { outline: 3px solid #075067; outline-offset: 3px; }
  details { border-block-start: 1px solid #a0a9ad; }
  summary { cursor: pointer; box-sizing: border-box; min-height: 2.75rem; padding: .65rem .25rem; }
  .comparison { display: grid; gap: .75rem; }
  .comparison > div { min-width: 0; }
  pre { margin: 0; padding: .75rem; background: #f1f4f5; white-space: pre-wrap; }
  code { font: .9375rem/1.6 ui-monospace, monospace; white-space: pre-wrap; }
  dd code, main > code { font-size: .8125rem; }
  .warning { border-inline-start: .25rem solid; padding: .5rem .75rem; background: #f1f4f5; }
  form { display: grid; gap: .75rem; }
  button { min-height: 2.75rem; padding: .5rem .75rem; border: 1px solid #50616a; border-radius: .25rem;
    background: #fff; color: inherit; cursor: pointer; font: inherit; font-weight: 650; }
  button[value="approve"] { background: #075067; color: #fff; border-color: #075067; }
  @media (min-width: 44rem) {
    .comparison { grid-template-columns: 1fr 1fr; }
    form { display: flex; flex-wrap: wrap; }
  }
</style>
</head>
<body>
<main>
<h1>${heading}</h1>
${content}
</main>
<footer><a href="/owner">承認ページ</a>　<a href="/owner/history">編集履歴</a></footer>
</body>
</html>`;
}

function note(value: string | null | undefined): string {
  if (value === undefined) return '<p>UTF-8 で表示できません。</p>';
  if (value === null) return '<p>ファイルなし</p>';
  if (value === '') return '<p>空のファイル</p>';
  const ending = value.endsWith('\r\n') ? 'CRLF' : value.endsWith('\n') ? 'LF' : value.endsWith('\r') ? 'CR' : '';
  return `<pre><code dir="auto">${display(value, true)}</code></pre>
    <small>${ending ? `末尾の改行：${ending}` : '末尾に改行なし'}</small>`;
}

export function historyList(batches: Batch[]) {
  const requests = Map.groupBy(batches, batch => batch.requestId ?? batch);
  if (!requests.size) return page('編集履歴', '<p>共有先に反映済みの編集バッチはありません。</p>');
  return page('編集履歴', `<p>編集依頼ごとに、共有先に反映したバッチを新しい順に表示します。日時はバッチの作成時刻です。</p>
    ${Array.from(requests, ([id, group]) => `<section>
      <h2>${typeof id === 'string' ? `依頼 <code>${display(id)}</code>` : '依頼 ID なし'}（${group.length} 件）</h2>
      ${group.map(batch => `<p><a href="/owner/history/${batch.commit}">${batch.source === 'muse' ? 'Muse' : 'ChatGPT'}
        · ${display(batch.date)}<br><code>${batch.commit}</code></a></p>`).join('')}
    </section>`).join('')}`);
}

export function historyDetail(batch: Batch, current: string, changes: {
  path: string; from?: string; unchanged: boolean; before: string | null | undefined; after: string | null | undefined;
  later?: { path: string; commit: string; text: string | null | undefined };
}[]) {
  return page('編集バッチの変更内容', `
    <dl>
      <dt>編集依頼 ID</dt><dd>${batch.requestId ? `<code>${display(batch.requestId)}</code>` : '記録なし'}</dd>
      <dt>編集バッチ ID（${batch.source === 'muse' ? 'Muse' : 'ChatGPT'}）</dt><dd><code>${batch.id}</code></dd>
      <dt>変更前の commit</dt><dd><code>${batch.base}</code></dd>
      <dt>共有先に反映した commit</dt><dd><code>${batch.commit}</code></dd>
      <dt>現在の共有先の commit</dt><dd><code>${current}</code></dd>
    </dl>
    ${changes.some(change => change.later) ? '<p class="warning">後続変更があります。変更前の内容に戻すと、その後の編集も失うおそれがあります。</p>' : ''}
    ${changes.map(({ path, from, unchanged, before, after, later }) => `<section>
      <h2>${from ? (unchanged ? '統合先（本文の変更なし）' : '統合先（変更）')
      : before === null ? '作成' : after === null ? '削除' : '変更'}　<code><bdi>${display(path)}</bdi></code></h2>
      ${from ? `<p>統合元：<code><bdi>${display(from)}</bdi></code></p>` : ''}
      ${unchanged ? `<h3>反映時の本文</h3>${note(after)}` : `<div class="comparison">
        <div><h3>変更前</h3>${note(before)}</div>
        <div><h3>変更後（反映時）</h3>${note(after)}</div>
      </div>`}
      ${later ? `<h3>後続変更後の共有状態</h3>
        ${later.path === path ? '' : `<p>移動先：<code><bdi>${display(later.path)}</bdi></code></p>`}
        <p>このパスの最終変更：<code>${later.commit}</code></p>
        ${later.text === null ? '<p>現在、このパスに通常のノートはありません。</p>' : note(later.text)}`
      : '<p>このパスに後続変更はありません。</p>'}
    </section>`).join('')}`);
}

export function review(data: {
  base: string;
  candidate: string;
  current: string;
  source: string;
  reasons: string[];
  reason: string;
  draft: { path: string; text: string | null; current?: { text: string | null | undefined } }[];
  merges: { from: string; path: string }[];
  changes: { path: string; before: string | null; after: string | null; current?: { text: string | null | undefined } }[];
} | null, ticket: string, receipt: string): string {
  const stale = !data || data.current !== data.base;
  const retry = data && !data.reasons.length;
  const details = !data ? '<p class="warning">許可リスト外のノートが含まれるため、この変更案は表示・承認できません。</p>' : `
${data.current !== data.base ? '<p class="warning">共有状態が変わったため、承認できません。AI に最新版をもとに案を作り直すよう依頼するか、取り消してください。</p>'
  : retry ? '<p class="warning">通常編集の送信が完了していません。内容を確認して再送するか、取り消してください。</p>'
  : data.reason === 'publication_unconfirmed' ? '<p class="warning">承認後の送信が完了していません。再送には再承認が必要です。</p>' : ''}
<p>${data.source === 'muse' ? 'Muse' : 'ChatGPT'} の変更案です。まだ共有先には反映していません。</p>
<details>
  <summary>基準版と変更案の commit</summary>
  <dl>
    <dt>変更案の基準版</dt><dd><code dir="ltr">${display(data.base)}</code></dd>
    <dt>共有状態の最新版</dt><dd><code dir="ltr">${display(data.current)}</code></dd>
    <dt>変更案（未反映）</dt><dd><code dir="ltr">${display(data.candidate)}</code></dd>
  </dl>
</details>
<section aria-labelledby="reasons">
  <h2 id="reasons">${data.reasons.length ? '事前承認が必要な理由' : '未送信の通常編集'}</h2>
  <ul>${data.reasons.map(reason => `<li><bdi>${display(reason)}</bdi></li>`).join('')}</ul>
  ${data.merges.map(({ from, path }) => `<p>統合元：<code><bdi>${display(from)}</bdi></code><br>統合先：<code><bdi>${display(path)}</bdi></code></p>`).join('')}
</section>
${data.draft.length ? `<details><summary>最初の AI 案（比較用・送信対象外）</summary>
  ${data.draft.map(({ path, text, current }) => `<h3><bdi>${display(path)}</bdi></h3>${note(text)}
    ${current === undefined ? '' : `<h3>現在の共有状態（今回の変更対象外）</h3>${note(current.text)}`}`).join('')}
</details>` : ''}
<section aria-labelledby="changes">
  <h2 id="changes">変更内容（${data.changes.length} 件）</h2>
  <p>ファイル名を選ぶと、基準版と変更案の内容を確認できます。制御文字など一部の見えない文字は、⟦U+202E⟧ のように表示します。</p>
  ${data.changes.map(({ path, before, after, current }) => `<details>
    <summary>${before === null ? '作成' : after === null ? '削除' : '変更'}　<code><bdi>${display(path)}</bdi></code></summary>
    <div class="comparison">
      <div><h3>変更前（基準版）</h3>${note(before)}</div>
      <div><h3>変更後（未反映）</h3>${note(after)}</div>
    </div>
    ${current === undefined ? '' : `<h3>現在の共有状態</h3>${note(current.text)}`}
  </details>`).join('\n')}
</section>`;
  return page('変更案の確認', `${details}
<section aria-labelledby="decision">
  <h2 id="decision">変更案の取り扱い</h2>
  ${stale || retry ? '' : '<p>承認すると、変更案をすぐに共有先へ送信します。</p>'}
  <p>却下または取消しを選ぶと、変更案を破棄します。共有状態には反映されません。</p>
  <p>このページから操作できるのは表示から 10 分間です。期限が切れたら再読み込みしてください。</p>
  <form method="post" action="/owner/decision">
    <input type="hidden" name="ticket" value="${escapeHtml(ticket)}">
    ${stale ? '' : retry ? '<button type="submit" name="action" value="retry">再送</button>'
      : '<button type="submit" name="action" value="approve">承認して送信</button>'}
    <button type="submit" name="action" value="reject">却下して破棄</button>
    <button type="submit" name="action" value="cancel">取り消して破棄</button>
  </form>
</section>${receipt}`);
}
