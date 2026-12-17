import { isUtf8 } from 'node:buffer';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import express from 'express';
import { z } from 'zod';
import type { NoteSnapshot } from './git-notes.js';
import { ownerAction, type ApprovalQueue } from './note-edits.js';
import { ownerRouter, type OwnerConfig } from './owner-login.js';
import { historyList, historyDetail, page, review } from './owner-view.js';

const decision = z.strictObject({ action: ownerAction, ticket: z.string() });

async function contents(view: NoteSnapshot, oid: string | undefined) {
  if (!oid) return null;
  const bytes = await view.readBlob(oid, 0, await view.blobSize(oid));
  return isUtf8(bytes) ? bytes.toString('utf8') : undefined;
}

export function mountOwner(app: express.Express, config: OwnerConfig, edits: ApprovalQueue,
  snapshot: (pinned?: string) => Promise<NoteSnapshot>) {
  const router = ownerRouter(config);
  app.use('/owner', (_req, res, next) => {
    res.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
    res.set('Referrer-Policy', 'same-origin');
    next();
  }, router);

  router.get('/history{/:commit}', async (req, res) => {
    const shared = await snapshot();
    const batches = await edits.history(shared.commit);
    if (!req.params.commit) return res.send(historyList(batches));
    // Never use a client-supplied revision to open arbitrary local Git objects.
    const selected = batches.find(batch => batch.commit === req.params.commit);
    if (!selected) return res.sendStatus(404);
    const batch = await edits.batch(selected.commit, shared.commit, batches);
    if (!batch) return res.status(403).send(page('編集履歴を表示できません',
      '<p>現在の許可リストに含まれないノートがあります。</p>'));
    const before = await snapshot(batch.base);
    const after = await snapshot(selected.commit);
    const originals = await before.entries(batch.paths);
    const published = await after.entries(batch.paths);
    const current = await shared.entries(Array.from(batch.later.values(), change => change.path));
    const changes = [];
    for (const path of batch.paths) {
      const later = batch.later.get(path);
      const from = batch.merges.find(merge => merge.path === path)?.from;
      const unchanged = from !== undefined && originals.get(path) === published.get(path);
      changes.push({
        path, from, unchanged,
        before: unchanged ? undefined : await contents(before, originals.get(path)),
        after: await contents(after, published.get(path)),
        later: later ? { ...later, text: await contents(shared, current.get(later.path)) } : undefined,
      });
    }
    return res.send(historyDetail(selected, batch.base, shared.commit, changes));
  });

  const key = randomBytes(32);
  const sign = (session: string, payload: string) => createHmac('sha256', key).update(session).update(payload).digest('base64url');
  router.get('/', async (_req, res) => {
    const state = await edits.inspect();
    const last = await edits.lastApproved();
    const receipt = last ? `<p>直近の承認で送信済みの commit</p><code>${last}</code>` : '';
    if (state.status === 'blocked') {
      return res.send(page('未完了の変更案があります', (state.reason === 'recovery_required'
        ? '<p>保存記録を読み取れません。編集を停止しました。Bridge を停止し、README の復旧手順に従ってください。</p>'
        : '<p>共有先に接続できず、送信結果を確認できません。接続を復旧してから開き直してください。</p>') + receipt));
    }
    if (state.status === 'none' || state.status === 'published') {
      const latest = state.status === 'published' ? state.candidate : state.lastPublished;
      return res.send(page('承認待ちの変更案はありません', receipt + (latest && latest !== last
        ? `<p>直近の送信済み commit</p><code>${latest}</code>` : '')));
    }
    function ticket(candidate: string, scope: 'send' | 'retry' | 'discard') {
      // A Git commit binds the exact parent and tree, not just the displayed path list.
      const payload = `${candidate}.${Date.now() + 600_000}.${scope}`;
      return `${payload}.${sign(res.locals.session, payload)}`;
    }
    if (state.status === 'interrupted') {
      return res.send(page('変更案の保存または候補の作成が中断しました', `
        <p>再送すると保存した依頼から変更案を作り直します。通常編集はそのまま送信し、承認が必要な場合は確認画面で止まります。</p>
        <form method="post" action="/owner/decision">
          <input type="hidden" name="ticket" value="${ticket(state.candidate, 'retry')}">
          <button name="action" value="retry">再送</button>
          <button name="action" value="cancel">中断した依頼を取り消す</button>
        </form>
        ${state.move ? '<p>移動中に作業用 Vault にファイルが残った場合は、README の復旧手順で空の作業用 Vault に切り替えてください。</p>' : ''}
        ${receipt}`));
    }
    if (state.status === 'restricted') {
      return res.send(review(null, ticket(state.candidate, 'discard'), receipt));
    }
    const { proposal, shared } = state;
    const { base, candidate, paths } = proposal;
    const before = await snapshot(base);
    const after = await snapshot(candidate);
    const originals = await before.entries(paths);
    const proposed = await after.entries(paths);
    const current = shared.commit === base ? originals : await shared.entries(paths);
    const changes = [];
    for (const path of paths) {
      const original = await contents(before, originals.get(path));
      const proposedText = await contents(after, proposed.get(path));
      if (original === undefined || proposedText === undefined) throw new Error('変更内容を UTF-8 で表示できません');
      changes.push({ path, before: original, after: proposedText,
        current: current.get(path) === originals.get(path) ? undefined : { text: await contents(shared, current.get(path)) } });
    }
    const draft = [];
    if (proposal.original) {
      const first = await snapshot(proposal.original.candidate);
      const entries = await first.entries(proposal.original.paths);
      const omitted = await shared.entries(proposal.original.paths.filter(path => !proposed.has(path) && !paths.includes(path)));
      for (const path of proposal.original.paths) {
        const text = await contents(first, entries.get(path));
        if (text === undefined) throw new Error('元の変更案を UTF-8 で表示できません');
        draft.push({ path, text, current: paths.includes(path) ? undefined : { text: await contents(shared, omitted.get(path)) } });
      }
    }
    return res.send(review({ ...proposal, current: shared.commit, changes, draft },
      ticket(candidate, shared.commit !== base ? 'discard' : proposal.reasons.length ? 'send' : 'retry'), receipt));
  });

  router.post('/decision', express.urlencoded({ extended: false, limit: '2kb' }), async (req, res) => {
    const input = decision.safeParse(req.body);
    if (!input.success) return res.sendStatus(400);
    const { action, ticket } = input.data;
    const [candidate, expires, scope] = ticket.split('.');
    const payload = `${candidate}.${expires}.${scope}`;
    const expected = Buffer.from(`${payload}.${sign(res.locals.session, payload)}`);
    if (Buffer.byteLength(ticket) !== expected.length || !timingSafeEqual(Buffer.from(ticket), expected)
      || (action === 'approve' && scope !== 'send') || (action === 'retry' && scope !== 'retry')) return res.sendStatus(403);
    const { status, body } = await edits.decide(candidate!, action, Number(expires));
    if ('error' in body && body.error === 'approval_required') return res.redirect(303, '/owner');
    if ('question' in body && typeof body.question === 'string') {
      return res.status(409).send(page(body.question,
        '<p>送信していません。中断した依頼を取り消してから、参照先を AI に伝えてください。</p>'));
    }
    if (status === 409) return res.status(409).send(page('操作は無効です',
      '<p>期限が切れたか、変更案または共有状態が変わりました。ページを開き直して確認してください。</p>'));
    if (status !== 200) return res.status(status).send(page('結果を確認できません',
      '<p>共有状態を確認してから、承認ページを開き直してください。</p>'));
    if (action === 'reject' || action === 'cancel') return res.send(page(action === 'reject' ? '変更案を却下しました' : '変更案を取り消しました',
      '<p>共有先には送信していません。次の編集に進めます。</p>'));
    return res.send(page('変更案を送信しました', `<p>共有先の履歴で確認した commit</p><code>${'commit' in body ? body.commit : candidate}</code>`
      + ('superseded' in body ? '<p>送信後に別の更新がありました。共有状態を読み直してください。</p>' : '')));
  });
  router.use((_error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(503).send(page('変更案を確認できません', '<p>共有先への接続と Bridge の設定を確認してください。</p>'));
  });
}
