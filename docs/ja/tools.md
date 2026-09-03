# ERPipe ツール & プロンプト仕様書 (日本語版)

ホステッド版ツール一覧（全45ツール）: [https://erpipe.com/ja/tools](https://erpipe.com/ja/tools)

---

## 🛡️ アーキテクチャの原則: 読み取り即時・書き込み承認制

AI エージェントが企業の Odoo ERP にアクセスする際、ERPipe は以下の 3 つの防壁を提供します：
1. **Odoo 権限の厳格な継承**: サービスアカウントに与えられたアクセス権（ACL / Record Rules）を超えるデータには絶対にアクセスできません。
2. **書き込みの 3 段階ゲート**:
   - `preview_write`（変更内容・理由のドラフト作成）
   - `validate_write`（型・必須項目・ポリシー検証）
   - `execute_approved_write`（人間の明示的な Approve ボタン押下後にのみコミット）
3. **改ざん不能な監査ログ**: すべてのプロンプト・ツール呼び出し・承認結果がタイムスタンプ付きで記録されます。

---

## 🛠️ コア・フェーズツール（OSS版 27 ツール）

### Phase 1 — 参照・ヘルスチェック (7 ツール)

| ツール名 | 説明・用途 |
|---|---|
| `search_records` | クエリまたはドメイン指定によるレコード検索。必要なフィールドを自動選択。空検索は拒否され意図しない全件取得を防止。 |
| `model_facts` | モデルの構造定義（フィールド型、リレーション、必須属性など）を取得。 |
| `read_record` | ID を指定して単一または複数のレコード詳細データを取得。 |
| `build_domain` | 構造化された条件オブジェクトから Odoo 互換の検索ドメイン表記を自動生成。 |
| `list_models` | 接続アカウントがアクセス権を持つモデルの一覧を取得。 |
| `get_model_fields` | 指定モデルのフィールド詳細仕様（型、ヘルプ、選択肢）を取得。 |
| `health_check` | Odoo へのネットワーク接続・認証・基本応答性の正常性を検証。 |

### Phase 2 — 診断・スマート取得 (10 ツール)

| ツール名 | 説明・用途 |
|---|---|
| `aggregate_records` | 売上金額や在庫数などの集計（Odoo の `read_group` 相当）。複数軸でのクロス集計に対応。 |
| `search_employee` | 従業員マスタからの氏名・部署・連絡先検索。 |
| `search_holidays` | 休暇・勤怠レコードの検索（期間・担当者指定）。 |
| `get_odoo_profile` | Odoo の正確なバージョン、導入済みアドオンモジュール一覧の取得。 |
| `get_current_context` | タイムゾーン、ログイン企業 ID、許可された複数会社コンテキストの取得。 |
| `schema_catalog` | 複数モデルを横断したスキーマカタログの探索。 |
| `diagnose_odoo_call` | エラーが発生した ORM メソッド呼び出しの原因（パラメータ不正、型不一致）を事前診断。 |
| `diagnose_access` | 特定モデルやレコードに対するアクセス権限（ACL / レコードルール）の不足を診断。 |
| `inspect_model_relationships` | モデル間のリレーション（Many2one, One2many, Many2many）グラフを解析。 |
| `read_attachment` | 帳票 PDF や画像添付ファイルのメタデータおよび Base64 データを安全に取得。 |

### Phase 3 — 人間承認付き書き込み (5 ツール)

| ツール名 | 説明・用途 |
|---|---|
| `preview_write` | レコードの作成（create）、更新（write）、削除（unlink）の承認申請ドラフトを作成。 |
| `validate_write` | 変更フィールドが許可リストにあるか、必須項目を満たしているかを検証し承認トークンを発行。 |
| `execute_approved_write` | 人間による承認（Dashboard 上のワンクリック承認）を確認した後、Odoo に書き込みを実行。 |
| `chatter_post` | レコードのチャッター（メッセージ履歴）にコメントや進捗ノートを投稿。 |
| `execute_method` | ビジネスロジック・ワークフローの実行（見積確定、請求書発行など。承認ポリシー連動）。 |

### Phase 4 — レポート・分析 (5 ツール)

| ツール名 | 説明・用途 |
|---|---|
| `generate_json2_payload` | Odoo 19+ で推奨される JSON-2 API 向けのリクエストペイロードを事前生成。 |
| `upgrade_risk_report` | Odoo メジャーバージョンアップに伴うカスタムモジュールの非互換リスクを分析。 |
| `fit_gap_report` | 日本企業の要件書と Odoo 標準機能の Fit&Gap（適合度・ギャップ）分析レポートを出力。 |
| `business_pack_report` | 販売・購買・在庫・会計など業務パックごとの導入モジュール状態をサマリー。 |
| `render_report` | 見積書・請求書・納品書などの QWeb 帳票をオンデマンドで PDF レンダリング。 |

---

## ☁️ ホステッド版専用拡張ツール (16 ツール)

クラウドホステッド版（[erpipe.com](https://erpipe.com/ja)）では、多拠点管理や本番運用向けに以下の機能が追加されます：

1. **多拠点・複数インスタンス管理**:
   - `list_instances`: 登録済み Odoo 環境（本番・検証・グループ会社）の一覧。
   - `search_across_instances`: 複数インスタンスにまたがる一括検索。
   - `aggregate_across_instances`: グループ全体の売上・在庫横断集計。
   - `accounting_health_across_instances`: 通貨別の売掛金・買掛金エイジング分析。
2. **インスタンスライフサイクル**:
   - `create_instance`, `update_instance`, `rotate_instance_credentials`, `delete_instance`
3. **Webhook イベント連携**:
   - `list_odoo_events`, `ack_odoo_event`
4. **AI エージェント長期メモリ**:
   - `remember_episode`, `recall_memory`, `forget_memory`（過去のトラブルシューティングや運用ルールを学習）
