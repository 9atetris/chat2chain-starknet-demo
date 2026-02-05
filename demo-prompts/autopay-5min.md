# Autopay Agent デモ（5分）

## ゴール
MCP経由で Starknet ツールを呼び出し、Autopay の安全柵まで含めて説明する。

## 0. 事前説明（30秒）
- `pnpm dev:mcp` で MCP サーバーを起動
- `pnpm agent:run` が MCP ツール（残高/Swap/送金）を呼び出す

## 1. 残高不足 → swap → 送金（2分）

### MCPサーバー起動（残高不足を再現）
```bash
MCP_PORT=3333 MOCK_BALANCE_ETH=0.05 pnpm dev:mcp
```

### エージェント実行
```bash
ALLOWLIST=0xabc123,0xdef456 \
SENDER_ADDRESS=0xabc123 \
RECIPIENT_ADDRESS=0xdef456 \
TRANSFER_AMOUNT_ETH=0.10 \
MAX_SPEND_ETH=0.20 \
pnpm agent:run
```

### 期待される流れ
- Step 1: balance 取得
- Step 2: 不足分を swap
- Step 3: 送金
- Step 4: `tx_hash=...` 出力

## 2. 残高十分 → swapスキップ（1分）

```bash
MCP_PORT=3333 MOCK_BALANCE_ETH=1.00 pnpm dev:mcp
```

```bash
ALLOWLIST=0xabc123,0xdef456 \
SENDER_ADDRESS=0xabc123 \
RECIPIENT_ADDRESS=0xdef456 \
TRANSFER_AMOUNT_ETH=0.10 \
MAX_SPEND_ETH=0.20 \
pnpm agent:run
```

## 3. 安全柵のデモ（1分）

### ALLOWLIST ブロック
```bash
ALLOWLIST=0xabc123 \
SENDER_ADDRESS=0xabc123 \
RECIPIENT_ADDRESS=0xdef456 \
TRANSFER_AMOUNT_ETH=0.10 \
MAX_SPEND_ETH=0.20 \
pnpm agent:run
```

### MAX_SPEND ブロック
```bash
ALLOWLIST=0xabc123,0xdef456 \
SENDER_ADDRESS=0xabc123 \
RECIPIENT_ADDRESS=0xdef456 \
TRANSFER_AMOUNT_ETH=0.30 \
MAX_SPEND_ETH=0.20 \
pnpm agent:run
```

## 4. まとめ（30秒）
- MCPツールを経由することで、チェーン操作を安全に分離
- swap/送金を自動化しながら、ALLOWLIST と MAX_SPEND で暴走防止
