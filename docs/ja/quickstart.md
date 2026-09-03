# ERPipe クイックスタート & 日本語接続ガイド

本ガイドでは、日本のエンジニアや業務現場で広く使われている AI ツール（Cursor、Claude Code、ChatGPT）から Odoo MCP サーバへ接続する手順を解説します。

---

## 1. Cursor での接続設定

Cursor の MCP 連携機能を使用すると、エディタ内の Composer や Chat から直接 Odoo のデータを参照・更新できます。

プロジェクトルートの `.cursor/mcp.json` または Cursor のグローバル設定（Settings > Features > MCP）に以下を追加します：

```json
{
  "mcpServers": {
    "erpipe-odoo": {
      "url": "https://mcp.erpipe.com/mcp",
      "headers": {
        "Authorization": "Bearer <YOUR_ERPIPE_TOKEN>"
      }
    }
  }
}
```

### 💡 Cursor でのプロンプト例
> 「Odoo から今月期日の未払い請求書の一覧を取得して、売掛金上位3社のサマリー表を作成してください。」

---

## 2. Claude Code (CLI) での接続設定

ターミナルから操作する Claude Code では、以下のコマンドで Odoo MCP を追加します：

```bash
claude mcp add erpipe-odoo -- https://mcp.erpipe.com/mcp
```

または `~/.claude.json` に設定を記述します：

```json
{
  "mcpServers": {
    "erpipe-odoo": {
      "type": "sse",
      "url": "https://mcp.erpipe.com/mcp",
      "headers": {
        "Authorization": "Bearer <YOUR_ERPIPE_TOKEN>"
      }
    }
  }
}
```

---

## 3. Claude Desktop での接続設定 (ローカルセルフホスト)

ローカル環境や社内閉域網でセルフホスト版 `@erpipe/core` を実行する場合、`claude_desktop_config.json` に以下を記述します：

```json
{
  "mcpServers": {
    "odoo-local": {
      "command": "npx",
      "args": ["-y", "@erpipe/core"],
      "env": {
        "ODOO_URL": "https://odoo.your-company.co.jp",
        "ODOO_DB": "production_db",
        "ODOO_USERNAME": "api_user@your-company.co.jp",
        "ODOO_PASSWORD": "your-odoo-api-key"
      }
    }
  }
}
```
