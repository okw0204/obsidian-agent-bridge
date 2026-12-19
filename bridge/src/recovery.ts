// Never include SQLite, Git or parser output: it can contain credentials or note text.
export class RecoveryError extends Error {
  constructor(state: 'OAuth' | '編集') {
    super(`保存状態を確認できません（${state}）。Bridge を停止し、設定と権限を確認してください。初期化や削除の前に README の「保存状態の復旧」を参照してください。`);
  }
}
