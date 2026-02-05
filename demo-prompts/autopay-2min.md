# Autopay Agent デモ（2分）

## ゴール
MCPサーバー経由で「残高取得 → swap → 送金 → tx hash出力」まで一気通貫で見せる。

## 手順
1. MCPサーバー起動（残高不足を再現）

```bash
MCP_PORT=3333 MOCK_BALANCE_ETH=0.05 pnpm dev:mcp
```

2. エージェント実行（ALLOWLISTに含める）

```bash
ALLOWLIST=0xabc123,0xdef456 \
SENDER_ADDRESS=0xabc123 \
RECIPIENT_ADDRESS=0xdef456 \
TRANSFER_AMOUNT_ETH=0.10 \
MAX_SPEND_ETH=0.20 \
pnpm agent:run
```

## 見せたいポイント
- 残高不足で swap が走り、その後送金
- 最後に `tx_hash=...` が出力される
- `MAX_SPEND_ETH` と `ALLOWLIST` が安全柵として機能
