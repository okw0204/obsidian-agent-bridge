import { isAbsolute } from 'node:path';
import { createApp } from './app.js';
import { isolatedMove } from './isolated-move.js';
import { initChatGPT, oauthStore } from './oauth-store.js';
import { RecoveryError } from './recovery.js';

try {
  const { BRIDGE_CHATGPT_ORIGIN: origin, BRIDGE_CHATGPT_DATABASE: database,
    BRIDGE_CHATGPT_CONNECTION_KEY: connectionKey, BRIDGE_CHATGPT_REDIRECT_URI: redirectUri } = process.env;
  if (process.argv[2] === 'init-chatgpt') {
    if (!database || !isAbsolute(database) || process.argv.length !== 3) throw new Error('invalid initialization');
    initChatGPT(database);
  } else if (process.argv[2] === 'revoke-chatgpt') {
    const id = process.argv[3];
    if (!database || !isAbsolute(database) || !id || !/^[A-Za-z0-9_-]+$/.test(id)) throw new Error('invalid revocation');
    const state = oauthStore(database);
    try { state.revoke(id); } finally { state.close(); }
    process.stdout.write('ChatGPT 接続を失効しました。\n');
  } else {
    const { BRIDGE_GIT_DIR: repo, BRIDGE_BRANCH: branch, BRIDGE_ALLOWED_NOTES: notes,
      BRIDGE_ALLOWED_ATTACHMENTS: attachments = '[]',
      BRIDGE_MUSE_TOKEN: museToken, BRIDGE_MUSE_WRITE_TOKEN: museWriteToken,
      BRIDGE_CHATGPT_WRITE: chatgptWrite, PORT = '8788' } = process.env;
    if (!repo || !isAbsolute(repo) || !branch || notes === undefined || !museToken) {
      throw new Error('missing configuration');
    }
    const port = Number(PORT);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('invalid port');
    let chatgpt;
    if ([origin, database, connectionKey, redirectUri].some(value => value !== undefined)) {
      if (!origin || !database || !connectionKey || !redirectUri) throw new Error('incomplete ChatGPT configuration');
      if (connectionKey === museToken) throw new Error('separate connection keys required');
      chatgpt = { origin, database, connectionKey, redirectUri };
    }
    if (chatgptWrite !== undefined && chatgptWrite !== '0' && chatgptWrite !== '1') {
      throw new Error('invalid ChatGPT write configuration');
    }
    const { BRIDGE_OWNER_ORIGIN: ownerOrigin, BRIDGE_GITHUB_CLIENT_ID: clientId,
      BRIDGE_GITHUB_CLIENT_SECRET: clientSecret, BRIDGE_OWNER_GITHUB_ID: userId } = process.env;
    const publicReader = process.argv[2] === 'public-reader';
    const chatgptWriteEnabled = chatgptWrite === '1';
    const moveEnabled = process.env.BRIDGE_ISOLATED_MOVE ?? '0';
    if (!['0', '1'].includes(moveEnabled) || (publicReader && moveEnabled === '1') ||
      ((museWriteToken !== undefined || chatgptWriteEnabled) && process.env.BRIDGE_MOVE_VAULT !== undefined)) {
      throw new Error('invalid move configuration');
    }
    if (publicReader &&
      (!origin?.startsWith('https://') || !redirectUri?.startsWith('https://') ||
        museWriteToken !== undefined || chatgptWriteEnabled || ownerOrigin !== undefined)) {
      throw new Error('invalid public reader configuration');
    }
    let owner;
    if ([ownerOrigin, clientId, clientSecret, userId].some(value => value !== undefined)) {
      if (!ownerOrigin || !clientId || !clientSecret || !userId) throw new Error('incomplete owner configuration');
      owner = { origin: ownerOrigin, clientId, clientSecret, userId };
    }
    const app = await createApp({
      repo, branch, allowedPaths: JSON.parse(notes), owner,
      runMove: moveEnabled === '1' ? isolatedMove : undefined,
      allowedAttachments: JSON.parse(attachments), museToken, museWriteToken, chatgpt, chatgptWrite: chatgptWriteEnabled
    });
    // systemd keeps bridge-api.socket open while the reader restarts.
    const listener = publicReader ? { fd: 3 } : { port, host: '127.0.0.1' };
    app.listen(listener, (error?: Error) => {
      if (error) { process.stderr.write('HTTP サーバーを開始できませんでした。\n'); process.exitCode = 1; }
    });
  }
} catch (error) {
  process.stderr.write(error instanceof RecoveryError ? `${error.message}\n` : 'Bridge の設定またはコマンド引数を確認してください。\n');
  process.exitCode = 1;
}
