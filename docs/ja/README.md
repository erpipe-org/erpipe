# ERPipe 日本語ドキュメント (Documentation in Japanese)

ERPipe は Odoo ERP と LLM / AI エージェントを繋ぐ Model Context Protocol (MCP) ゲートウェイです。

## 📚 ドキュメント構成

1. [**ツール仕様一覧 (Tools Catalog)**](tools.md)
   - Phase 1: 参照・ヘルスチェック（`search_records`, `read_record`, `model_facts` など）
   - Phase 2: 診断・スマート取得（`aggregate_records`, `diagnose_access` など）
   - Phase 3: 人間承認付き書き込み（`preview_write`, `validate_write`, `execute_approved_write`）
   - Phase 4: レポート・分析（`render_report`, `fit_gap_report`, `upgrade_risk_report`）
   - ホステッド拡張（多拠点集計、Webhook イベント連携、長期メモリ）
2. [**クイックスタート & 設定例**](quickstart.md)
   - Cursor / VS Code での接続設定
   - Claude Code / Claude Desktop での接続設定
   - ChatGPT での接続設定
3. [**セキュリティ & ガバナンス**](security-governance.md)
   - なぜ「安全な書き込み（Gated Writes）」が必要なのか
   - 権限昇格の防止と Odoo ACL の尊重
   - 監査ログと変更トレーサビリティ
