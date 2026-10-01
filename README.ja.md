# ERPipe — Odoo 向け Model Context Protocol (MCP) サーバ

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D20-brightgreen)](package.json)
[![Hosted product](https://img.shields.io/badge/product-erpipe.com-e63973.svg)](https://erpipe.com/ja)

**ERPipe（イーアールパイプ）は、AIエージェント（ChatGPT、Claude Code、Cursor、Gemini）と本番 Odoo ERP を安全に接続する Model Context Protocol (MCP) サーバ / ゲートウェイです。**

人間承認ゲート（Human-in-the-Loop: HITL）と詳細な監査ログを備え、企業の基幹データに対する「AIの暴走書き込み」を完全に防止します。

*Read this in [English](README.md).*

---

## 🎯 なぜ Odoo に ERPipe が必要なのか？

現在、日本企業において生成AIやAIエージェントの導入が急速に進む一方、**約7割の企業がセキュリティや意図しないデータ更新のリスクを懸念**しています。

一般的な Odoo MCP サーバ（読み取り専用ドライバや直接 XML-RPC 実行ツール）では以下の課題があります：
1. **書き込み権限の制御不能**: AIが判断を誤った際、見積や請求書、在庫データが即時コミットされてしまう。
2. **多拠点・マルチインスタンス非対応**: 開発・ステージング・本番環境の切り替えや複数法人の分離が困難。
3. **監査証跡の欠如**: どのAIセッションがどのデータを変更したか追跡できない。

**ERPipe はこれらを標準機能で解決します。**

---

## ⚡ 主な特徴

### 1. 人間による書き込み承認ゲート（HITL: Gated Writes）
- **プレビュー (Preview)**: AI はまず作成・更新・削除のペイロードと変更理由を日本語で提示します。
- **検証 (Validate)**: フィールドポリシーと Odoo の型制約に適合しているかを事前診断。
- **実行 (Execute)**: 管理者または担当者がダッシュボードで明示的に承認（Approve）して初めて Odoo に適用されます。

### 2. マルチ環境 & 安全なトランスポート
- **Odoo 16 〜 18 (XML-RPC)** と **Odoo 19 (JSON-2 API)** を検証済み。Odoo 20 Community はローカル検証済みのリリース候補で、本番公開は未実施です。[対応範囲](docs/tools.md#odoo-20-community-candidate)をご確認ください。
- Cloudflare Workers 上でステートレスに高速動作。
- 1つのエンドポイントで複数の Odoo インスタンスを安全にルーティング。

### 3. 日本の主要 AI ツール・CLI との即時連携
- **Cursor / VS Code**: 業務アプリ開発やデータ分析をインテリジェントに支援。
- **Claude Code / Codex CLI**: ターミナルから Odoo のデータを安全に調査・操作。
- **ChatGPT (Custom Actions / MCP)**: 自然言語での問い合わせとドラフト作成。

---

## 🛠️ 提供ツール一覧（オープンソース版 27 ツール）

| フェーズ | ツール名 | 説明 |
|---|---|---|
| **Phase 1: 参照・ヘルス** | `search_records` | ドメイン条件による高速レコード検索（安全なフィールド自動選定） |
| | `read_record` | ID 指定によるレコード詳細取得 |
| | `model_facts` | モデルの定義・フィールド仕様・リレーションの取得 |
| | `list_models` / `get_model_fields` | 利用可能な Odoo モデル一覧・項目一覧 |
| | `health_check` | 接続診断・疎通確認 |
| **Phase 2: 診断・スマート取得** | `aggregate_records` | 売上や在庫のグルーピング集計（`read_group` ラッパー） |
| | `search_employee` / `search_holidays` | 人事・勤怠・休暇情報の検索 |
| | `get_odoo_profile` | Odoo バージョン・導入モジュール一覧の取得 |
| | `diagnose_access` | 権限・アクセス権（ACL / Record Rules）の診断 |
| | `read_attachment` | 帳票 PDF や添付ファイルのメタデータ・バイナリ取得 |
| **Phase 3: 制御付き書き込み** | `preview_write` | レコード作成・更新・削除の承認申請（ドラフト作成） |
| | `validate_write` | バリデーションチェックと承認トークン発行 |
| | `execute_approved_write` | 人間承認後の安全なコミット実行 |
| | `chatter_post` | レコードのチャッター（メッセージ履歴）への進捗投稿 |
| | `execute_method` | 承認制御付きビジネスロジック・メソッド実行 |
| **Phase 4: 分析・レポート** | `render_report` | 見積書・請求書・納品書 PDF のオンデマンド生成 |
| | `upgrade_risk_report` | Odoo バージョンアップ時の非互換リスク診断 |
| | `fit_gap_report` | 業務要件と標準機能の Fit&Gap 分析レポート |

*※ ホステッド版（[erpipe.com](https://erpipe.com/ja)）では、さらに多拠点横断集計（`search_across_instances`）や Webhook イベント監視、長期メモリ機能など計 45 ツールが利用可能です。*

---

## 🚀 クイックスタート (ローカル開発・セルフホスト)

### インストール

```bash
npm install @erpipe/core @erpipe/odoo-xmlrpc
```

### ソースからビルド

```bash
git clone https://github.com/erpipe-org/erpipe.git
cd erpipe
npm install
npm run build
npm test
```

### セルフホスト Worker の起動

```bash
npm run dev:selfhost
# エンドポイント: http://127.0.0.1:8787/default/mcp
```

---

## 💻 各種 MCP クライアント設定例

### 1. Claude Desktop / Claude Code (`claude_desktop_config.json`)

```json
{
  "mcpServers": {
    "odoo": {
      "command": "npx",
      "args": ["-y", "@erpipe/core"],
      "env": {
        "ODOO_URL": "https://your-odoo-instance.jp",
        "ODOO_DB": "your_db",
        "ODOO_USERNAME": "admin@example.jp",
        "ODOO_PASSWORD": "your-api-key"
      }
    }
  }
}
```

### 2. Cursor (`.cursor/mcp.json`)

```json
{
  "mcpServers": {
    "erpipe-odoo": {
      "url": "https://mcp.erpipe.com/mcp",
      "headers": {
        "Authorization": "Bearer YOUR_ERPIPE_TOKEN"
      }
    }
  }
}
```

---

## 🏢 日本の Odoo 導入企業・パートナー様へ

ERPipe は、日本の製造業・商社・IT 企業の Odoo 活用を支援するソリューションパートナー様との協業を歓迎しています。

- **クラウドホステッド版**: [https://erpipe.com/ja](https://erpipe.com/ja)
- **日本語ドキュメント**: [docs/ja/README.md](docs/ja/README.md)
- **ツール仕様一覧**: [docs/ja/tools.md](docs/ja/tools.md)
- **セキュリティ・アーキテクチャ**: [SECURITY.md](SECURITY.md)

---

## 📄 ライセンス

本オープンソースプロジェクトは [MIT ライセンス](LICENSE) の下で公開されています。
