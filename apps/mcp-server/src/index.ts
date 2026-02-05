import http from "node:http";
import { createHash } from "node:crypto";
import { Account, Contract, RpcProvider, uint256 } from "starknet";

const PORT = Number(process.env.MCP_PORT ?? "3333");
const SERVER_NAME = "starknet-mcp";
const SERVER_VERSION = "0.2.0";

const MODE = (process.env.MCP_MODE ?? "mock").toLowerCase();
const USE_SEPOLIA = MODE === "sepolia";

const DECIMALS = 18n;
const WEI_PER_ETH = 10n ** DECIMALS;

const DEFAULT_ETH_TOKEN =
  "0x049d36570d4e46f48e99674bd3fcc84644ddd6b96f7c741b1562b82f9e004dc7";
const DEFAULT_USDC_TOKEN =
  "0x053c91253bc9682c04929ca02ed00b3e423f6710d2ee7e0d5ebb06f3ecf368a8";

const initialBalanceWei = (() => {
  if (process.env.MOCK_BALANCE_WEI) {
    return BigInt(process.env.MOCK_BALANCE_WEI);
  }
  if (process.env.MOCK_BALANCE_ETH) {
    return parseEthToWei(process.env.MOCK_BALANCE_ETH);
  }
  return 2n * WEI_PER_ETH;
})();

const balances = new Map<string, bigint>();

const tools = [
  {
    name: "starknet_get_balance",
    description: "Get ETH balance for a Starknet address (mocked or Sepolia).",
    inputSchema: {
      type: "object",
      properties: {
        address: { type: "string", description: "Starknet address (0x...)." }
      },
      required: ["address"]
    }
  },
  {
    name: "starknet_swap",
    description: "Swap another token to ETH (mocked or Sepolia via AVNU).",
    inputSchema: {
      type: "object",
      properties: {
        address: { type: "string", description: "Starknet address (0x...)." },
        from_symbol: { type: "string", description: "Token symbol to swap from (e.g., USDC)." },
        to_symbol: { type: "string", description: "Token symbol to swap to (e.g., ETH)." },
        amount_wei: { type: "string", description: "Amount in wei to receive." }
      },
      required: ["address", "from_symbol", "to_symbol", "amount_wei"]
    }
  },
  {
    name: "starknet_transfer",
    description: "Transfer ETH on Starknet (mocked or Sepolia).",
    inputSchema: {
      type: "object",
      properties: {
        from: { type: "string", description: "Sender address (0x...)." },
        to: { type: "string", description: "Recipient address (0x...)." },
        amount_wei: { type: "string", description: "Amount in wei to send." }
      },
      required: ["from", "to", "amount_wei"]
    }
  }
];

type JsonRpcRequest = {
  jsonrpc: "2.0";
  id: number | string | null;
  method: string;
  params?: Record<string, unknown>;
};

type JsonRpcResponse = {
  jsonrpc: "2.0";
  id: number | string | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
};

type ToolResult = {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
};

type AvnuQuote = {
  quoteId: string;
  sellAmount: string;
  buyAmount: string;
};

type AvnuCall = {
  contractAddress: string;
  entrypoint: string;
  calldata: string[];
};

const ERC20_ABI = [
  {
    type: "function",
    name: "balanceOf",
    stateMutability: "view",
    inputs: [{ name: "account", type: "felt" }],
    outputs: [{ name: "balance", type: "Uint256" }]
  },
  {
    type: "function",
    name: "transfer",
    stateMutability: "external",
    inputs: [
      { name: "recipient", type: "felt" },
      { name: "amount", type: "Uint256" }
    ],
    outputs: [{ name: "success", type: "felt" }]
  }
];

type RealContext = {
  provider: RpcProvider;
  account: Account;
  ethContract: Contract;
  swapFromContract: Contract;
  ethAddress: string;
  swapFromAddress: string;
  avnuBaseUrl: string;
  slippage: number;
  waitForTx: boolean;
};

let realContext: RealContext | null = null;

function normalizeAddress(value: string): string {
  return value.trim().toLowerCase();
}

function isAddress(value: string): boolean {
  return /^0x[0-9a-fA-F]{1,64}$/.test(value.trim());
}

function parseEthToWei(value: string): bigint {
  const normalized = value.trim();
  if (!/^\d+(\.\d+)?$/.test(normalized)) {
    throw new Error(`Invalid ETH amount: ${value}`);
  }
  const [whole, fraction = ""] = normalized.split(".");
  if (fraction.length > 18) {
    throw new Error(`ETH amount has too many decimals: ${value}`);
  }
  const paddedFraction = fraction.padEnd(18, "0");
  return BigInt(whole) * WEI_PER_ETH + BigInt(paddedFraction || "0");
}

function formatEth(wei: bigint): string {
  const sign = wei < 0n ? "-" : "";
  const abs = wei < 0n ? -wei : wei;
  const whole = abs / WEI_PER_ETH;
  const fraction = abs % WEI_PER_ETH;
  const fractionStr = fraction.toString().padStart(18, "0").replace(/0+$/, "");
  return `${sign}${whole}${fractionStr ? `.${fractionStr}` : ""}`;
}

function getBalance(address: string): bigint {
  const key = normalizeAddress(address);
  if (!balances.has(key)) {
    balances.set(key, initialBalanceWei);
  }
  return balances.get(key) ?? 0n;
}

function setBalance(address: string, value: bigint) {
  balances.set(normalizeAddress(address), value);
}

function makeTxHash(payload: Record<string, unknown>): string {
  const hash = createHash("sha256").update(JSON.stringify(payload)).digest("hex");
  return `0x${hash}`;
}

function jsonToolResult(payload: Record<string, unknown>, isError = false): ToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    ...(isError ? { isError: true } : {})
  };
}

async function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const body = Buffer.concat(chunks).toString("utf8");
  if (!body) return null;
  return JSON.parse(body);
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(body)
  });
  res.end(body);
}

function sendRpcError(
  res: http.ServerResponse,
  id: JsonRpcRequest["id"],
  code: number,
  message: string,
  data?: unknown
) {
  const response: JsonRpcResponse = {
    jsonrpc: "2.0",
    id,
    error: { code, message, ...(data ? { data } : {}) }
  };
  sendJson(res, 200, response);
}

function sendRpcResult(res: http.ServerResponse, id: JsonRpcRequest["id"], result: unknown) {
  const response: JsonRpcResponse = { jsonrpc: "2.0", id, result };
  sendJson(res, 200, response);
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`Missing or invalid ${field}`);
  }
  return value.trim();
}

function requireWei(value: unknown, field: string): bigint {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`Missing or invalid ${field}`);
  }
  return BigInt(value);
}

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required env: ${name}`);
  }
  return value;
}

function toHex(value: bigint): string {
  return `0x${value.toString(16)}`;
}

function toBigInt(value: unknown): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "number") return BigInt(value);
  if (typeof value === "string") return BigInt(value);
  if (value && typeof value === "object") {
    const record = value as { low?: string | number | bigint; high?: string | number | bigint };
    if (record.low !== undefined && record.high !== undefined) {
      const low = BigInt(record.low);
      const high = BigInt(record.high);
      return (high << 128n) + low;
    }
  }
  throw new Error("Unsupported uint256 format.");
}

function getTxHash(payload: unknown): string {
  if (typeof payload === "string") return payload;
  if (payload && typeof payload === "object") {
    const record = payload as Record<string, unknown>;
    const txHash = record.transaction_hash ?? record.transactionHash;
    if (typeof txHash === "string") return txHash;
  }
  throw new Error("Transaction hash missing from response.");
}

async function fetchJson<T>(url: string, options?: RequestInit): Promise<T> {
  const response = await fetch(url, options);
  if (!response.ok) {
    throw new Error(`AVNU request failed: ${response.status} ${response.statusText}`);
  }
  return (await response.json()) as T;
}

async function getErc20Balance(contract: Contract, address: string): Promise<bigint> {
  const result = (await contract.balanceOf(address)) as { balance?: unknown } | unknown;
  const balance = typeof result === "object" && result && "balance" in result ? result.balance : result;
  return toBigInt(balance);
}

function getRealContext(): RealContext {
  if (realContext) return realContext;
  if (!USE_SEPOLIA) {
    throw new Error("Sepolia mode is not enabled.");
  }

  const rpcUrl = requireEnv("STARKNET_RPC_URL");
  const accountAddress = requireEnv("STARKNET_ACCOUNT_ADDRESS");
  const privateKey = requireEnv("STARKNET_PRIVATE_KEY");
  const ethAddress = process.env.ETH_TOKEN_ADDRESS ?? DEFAULT_ETH_TOKEN;
  const swapFromAddress =
    process.env.SWAP_FROM_TOKEN_ADDRESS ??
    process.env.USDC_TOKEN_ADDRESS ??
    DEFAULT_USDC_TOKEN;
  const avnuBaseUrl = process.env.AVNU_BASE_URL ?? "https://starknet.api.avnu.fi";
  const slippageRaw = process.env.AVNU_SLIPPAGE ?? "0.005";
  const slippage = Number(slippageRaw);
  const waitForTx = (process.env.MCP_WAIT_FOR_TX ?? "true").toLowerCase() !== "false";

  if (!isAddress(accountAddress)) {
    throw new Error(`Invalid STARKNET_ACCOUNT_ADDRESS: ${accountAddress}`);
  }
  if (!isAddress(ethAddress)) {
    throw new Error(`Invalid ETH_TOKEN_ADDRESS: ${ethAddress}`);
  }
  if (!isAddress(swapFromAddress)) {
    throw new Error(`Invalid SWAP_FROM_TOKEN_ADDRESS: ${swapFromAddress}`);
  }
  if (!Number.isFinite(slippage) || slippage <= 0 || slippage >= 1) {
    throw new Error(`Invalid AVNU_SLIPPAGE: ${slippageRaw}`);
  }

  const provider = new RpcProvider({ nodeUrl: rpcUrl });
  const account = new Account({ provider, address: accountAddress, signer: privateKey });
  const ethContract = new Contract({ abi: ERC20_ABI, address: ethAddress, providerOrAccount: provider });
  const swapFromContract = new Contract({
    abi: ERC20_ABI,
    address: swapFromAddress,
    providerOrAccount: provider
  });

  realContext = {
    provider,
    account,
    ethContract,
    swapFromContract,
    ethAddress,
    swapFromAddress,
    avnuBaseUrl,
    slippage,
    waitForTx
  };
  return realContext;
}

async function getAvnuQuote(ctx: RealContext, buyAmountWei: bigint): Promise<AvnuQuote> {
  const url = new URL(`${ctx.avnuBaseUrl}/swap/v3/quotes`);
  url.searchParams.set("sellTokenAddress", ctx.swapFromAddress);
  url.searchParams.set("buyTokenAddress", ctx.ethAddress);
  url.searchParams.set("buyAmount", toHex(buyAmountWei));
  url.searchParams.set("takerAddress", ctx.account.address);

  const quotes = await fetchJson<AvnuQuote[]>(url.toString());
  if (!Array.isArray(quotes) || quotes.length === 0) {
    throw new Error("No AVNU quotes returned.");
  }
  return quotes[0];
}

async function buildAvnuSwap(ctx: RealContext, quoteId: string): Promise<AvnuCall[]> {
  const body = {
    quoteId,
    takerAddress: ctx.account.address,
    slippage: ctx.slippage,
    includeApprove: true
  };

  const data = await fetchJson<{ calls?: AvnuCall[] }>(`${ctx.avnuBaseUrl}/swap/v3/build`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  });

  if (!data.calls || !Array.isArray(data.calls) || data.calls.length === 0) {
    throw new Error("AVNU build response missing calls.");
  }
  return data.calls;
}

function addressMatches(a: string, b: string): boolean {
  return normalizeAddress(a) === normalizeAddress(b);
}

function handleToolCallMock(name: string, args: Record<string, unknown>): ToolResult {
  switch (name) {
    case "starknet_get_balance": {
      const address = requireString(args.address, "address");
      if (!isAddress(address)) {
        return jsonToolResult({ error: "Invalid address format." }, true);
      }
      const balanceWei = getBalance(address);
      return jsonToolResult({ balance_wei: balanceWei.toString(), symbol: "ETH" });
    }
    case "starknet_swap": {
      const address = requireString(args.address, "address");
      const fromSymbol = requireString(args.from_symbol, "from_symbol");
      const toSymbol = requireString(args.to_symbol, "to_symbol");
      const amountWei = requireWei(args.amount_wei, "amount_wei");
      if (!isAddress(address)) {
        return jsonToolResult({ error: "Invalid address format." }, true);
      }
      if (amountWei <= 0n) {
        return jsonToolResult({ error: "Swap amount must be positive." }, true);
      }
      const current = getBalance(address);
      const next = current + amountWei;
      setBalance(address, next);
      const txHash = makeTxHash({
        type: "swap",
        address,
        fromSymbol,
        toSymbol,
        amountWei: amountWei.toString()
      });
      return jsonToolResult({
        tx_hash: txHash,
        received_wei: amountWei.toString(),
        balance_wei: next.toString(),
        note: `Mock swap ${formatEth(amountWei)} ${toSymbol}`
      });
    }
    case "starknet_transfer": {
      const from = requireString(args.from, "from");
      const to = requireString(args.to, "to");
      const amountWei = requireWei(args.amount_wei, "amount_wei");
      if (!isAddress(from) || !isAddress(to)) {
        return jsonToolResult({ error: "Invalid address format." }, true);
      }
      if (amountWei <= 0n) {
        return jsonToolResult({ error: "Transfer amount must be positive." }, true);
      }
      const current = getBalance(from);
      if (current < amountWei) {
        return jsonToolResult({ error: "Insufficient balance." }, true);
      }
      const next = current - amountWei;
      setBalance(from, next);
      const txHash = makeTxHash({ type: "transfer", from, to, amountWei: amountWei.toString() });
      return jsonToolResult({
        tx_hash: txHash,
        balance_wei: next.toString(),
        note: `Mock transfer ${formatEth(amountWei)} ETH`
      });
    }
    default:
      return jsonToolResult({ error: `Unknown tool: ${name}` }, true);
  }
}

async function handleToolCallSepolia(name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const ctx = getRealContext();

  switch (name) {
    case "starknet_get_balance": {
      const address = requireString(args.address, "address");
      if (!isAddress(address)) {
        return jsonToolResult({ error: "Invalid address format." }, true);
      }
      const balanceWei = await getErc20Balance(ctx.ethContract, address);
      return jsonToolResult({ balance_wei: balanceWei.toString(), symbol: "ETH" });
    }
    case "starknet_swap": {
      const address = requireString(args.address, "address");
      const fromSymbol = requireString(args.from_symbol, "from_symbol");
      const toSymbol = requireString(args.to_symbol, "to_symbol");
      const amountWei = requireWei(args.amount_wei, "amount_wei");

      if (!isAddress(address)) {
        return jsonToolResult({ error: "Invalid address format." }, true);
      }
      if (!addressMatches(address, ctx.account.address)) {
        return jsonToolResult(
          { error: `Address must match configured account: ${ctx.account.address}` },
          true
        );
      }
      if (amountWei <= 0n) {
        return jsonToolResult({ error: "Swap amount must be positive." }, true);
      }

      const quote = await getAvnuQuote(ctx, amountWei);
      const sellAmount = BigInt(quote.sellAmount);
      const swapFromBalance = await getErc20Balance(ctx.swapFromContract, ctx.account.address);
      if (swapFromBalance < sellAmount) {
        return jsonToolResult(
          {
            error: "Insufficient balance for swap.",
            balance_wei: swapFromBalance.toString(),
            required_wei: sellAmount.toString()
          },
          true
        );
      }

      const calls = await buildAvnuSwap(ctx, quote.quoteId);
      const invoke = await ctx.account.execute(calls);
      const txHash = getTxHash(invoke);

      if (ctx.waitForTx) {
        await ctx.provider.waitForTransaction(txHash);
      }

      const balanceWei = await getErc20Balance(ctx.ethContract, ctx.account.address);
      return jsonToolResult({
        tx_hash: txHash,
        received_wei: amountWei.toString(),
        balance_wei: balanceWei.toString(),
        sell_amount: sellAmount.toString(),
        sell_symbol: fromSymbol,
        buy_symbol: toSymbol
      });
    }
    case "starknet_transfer": {
      const from = requireString(args.from, "from");
      const to = requireString(args.to, "to");
      const amountWei = requireWei(args.amount_wei, "amount_wei");

      if (!isAddress(from) || !isAddress(to)) {
        return jsonToolResult({ error: "Invalid address format." }, true);
      }
      if (!addressMatches(from, ctx.account.address)) {
        return jsonToolResult(
          { error: `From must match configured account: ${ctx.account.address}` },
          true
        );
      }
      if (amountWei <= 0n) {
        return jsonToolResult({ error: "Transfer amount must be positive." }, true);
      }

      const current = await getErc20Balance(ctx.ethContract, from);
      if (current < amountWei) {
        return jsonToolResult({ error: "Insufficient balance." }, true);
      }

      const amountUint = uint256.bnToUint256(amountWei);
      const invoke = await ctx.account.execute({
        contractAddress: ctx.ethAddress,
        entrypoint: "transfer",
        calldata: [to, amountUint.low, amountUint.high]
      });
      const txHash = getTxHash(invoke);

      if (ctx.waitForTx) {
        await ctx.provider.waitForTransaction(txHash);
      }

      return jsonToolResult({
        tx_hash: txHash,
        balance_wei: (current - amountWei).toString(),
        note: `Sepolia transfer ${formatEth(amountWei)} ETH`
      });
    }
    default:
      return jsonToolResult({ error: `Unknown tool: ${name}` }, true);
  }
}

async function handleToolCall(name: string, args: Record<string, unknown>): Promise<ToolResult> {
  try {
    if (USE_SEPOLIA) {
      return await handleToolCallSepolia(name, args);
    }
    return handleToolCallMock(name, args);
  } catch (error) {
    return jsonToolResult({ error: String(error) }, true);
  }
}

const server = http.createServer(async (req, res) => {
  if (!req.url) {
    res.statusCode = 400;
    res.end();
    return;
  }

  if (req.method === "GET" && req.url === "/") {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end(`${SERVER_NAME} running on ${PORT}`);
    return;
  }

  if (req.method !== "POST" || req.url !== "/rpc") {
    res.statusCode = 404;
    res.end();
    return;
  }

  let body: unknown;
  try {
    body = await readJsonBody(req);
  } catch (error) {
    sendRpcError(res, null, -32700, "Parse error", { detail: String(error) });
    return;
  }

  if (!body || typeof body !== "object") {
    sendRpcError(res, null, -32600, "Invalid Request");
    return;
  }

  const request = body as JsonRpcRequest;
  if (request.jsonrpc !== "2.0" || !request.method) {
    sendRpcError(res, request.id ?? null, -32600, "Invalid Request");
    return;
  }

  try {
    switch (request.method) {
      case "initialize": {
        sendRpcResult(res, request.id, {
          protocolVersion: "2024-11-05",
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
          capabilities: { tools: {} }
        });
        return;
      }
      case "tools/list": {
        sendRpcResult(res, request.id, { tools });
        return;
      }
      case "tools/call": {
        const params = (request.params ?? {}) as Record<string, unknown>;
        const name = requireString(params.name, "name");
        const args = (params.arguments ?? {}) as Record<string, unknown>;
        const result = await handleToolCall(name, args);
        sendRpcResult(res, request.id, result);
        return;
      }
      default:
        sendRpcError(res, request.id, -32601, `Method not found: ${request.method}`);
        return;
    }
  } catch (error) {
    sendRpcError(res, request.id ?? null, -32000, "Server error", { detail: String(error) });
  }
});

server.listen(PORT, () => {
  // eslint-disable-next-line no-console
  console.log(
    `${SERVER_NAME} (${USE_SEPOLIA ? "sepolia" : "mock"}) listening on http://localhost:${PORT}`
  );
});
