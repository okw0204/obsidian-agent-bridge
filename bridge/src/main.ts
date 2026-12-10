import { isAbsolute } from 'node:path';
import { createApp } from './app.js';

try {
  const { BRIDGE_GIT_DIR: repo, BRIDGE_BRANCH: branch, BRIDGE_ALLOWED_NOTES: notes,
    BRIDGE_MUSE_TOKEN: museToken, PORT = '8788' } = process.env;
  if (!repo || !isAbsolute(repo) || !branch || notes === undefined || !museToken) {
    throw new Error('missing configuration');
  }
  const port = Number(PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('invalid port');
  const app = createApp({ repo, branch, allowedPaths: JSON.parse(notes), museToken });
  app.listen(port, '127.0.0.1', (error?: Error) => {
    if (error) { process.stderr.write('HTTP サーバーを開始できませんでした。\n'); process.exitCode = 1; }
  });
} catch {
  process.stderr.write('起動設定を確認してください。Git の保存先・ブランチ・公開するノート・Muse のキー・ポートの指定が必要です。\n');
  process.exitCode = 1;
}
