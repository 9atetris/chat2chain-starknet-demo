const DECIMALS = 18n;
const WEI_PER_ETH = 10n ** DECIMALS;

const REQUIRED_TOOL_NAMES = [
  "starknet_get_balance",
  "starknet_swap",
  "starknet_transfer"
] as const;

type ToolResult = {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
};

type RpcResponse<T> = {
  jsonrpc: "2.0";
  id: number | string | null;
  result?: T;
  error?: { code: number; message: string; data?: unknown };
};

class McpHttpClient {
  private id = 0;

  constructor(private readonly url: string) {}

  async initialize() {
    return this.request("initialize", {
      protocolVersion: "2024-11-05",
      clientInfo: { name: "autopay-agent", version: "0.2.0" },
      capabilities: { tools: {} }
    });
  }

  async listTools(): Promise<{ tools: Array<{ name: string }> }> {
    return this.request("tools/list", {});
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    return this.request("tools/call", { name, arguments: args });
  }

  private async request<T>(method: string, params: Record<string, unknown>): Promise<T> {
    const payload = {
      jsonrpc: "2.0",
      id: ++this.id,
      method,
      params
    };
    const response = await fetch(this.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload)
    });

    if (!response.ok) {
      throw new Error(`MCP request failed: ${response.status} ${response.statusText}`);
    }

    const json = (await response.json()) as RpcResponse<T>;
    if (json.error) {
      throw new Error(`MCP error ${json.error.code}: ${json.error.message}`);
    }
    if (!json.result) {
      throw new Error("MCP response missing result.");
    }
    return json.result;
  }
}

export type AutopayConfig = {
  mcpUrl: string;
  sender: string;
  recipient: string;
  transferAmountEth: string;
  maxSpendEth: string;
  allowlist: string[];
  swapFromSymbol?: string;
  swapToSymbol?: string;
};

export type AutopayResult = {
  txHash: string;
  logs: string[];
};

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

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required env: ${name}`);
  }
  return value;
}

function normalizeAddress(value: string): string {
  return value.trim().toLowerCase();
}

function isAddress(value: string): boolean {
  return /^0x[0-9a-fA-F]{1,64}$/.test(value.trim());
}

function parseToolJson<T>(result: ToolResult): T {
  const text = result.content.find((item) => item.type === "text")?.text;
  if (!text) {
    throw new Error("Tool result missing text content.");
  }
  if (result.isError) {
    throw new Error(`Tool error: ${text}`);
  }
  return JSON.parse(text) as T;
}

function logLine(lines: string[], onLog: ((line: string) => void) | undefined, line: string) {
  lines.push(line);
  if (onLog) {
    onLog(line);
  }
}

export async function runAutopay(config: AutopayConfig, onLog?: (line: string) => void): Promise<AutopayResult> {
  const sender = config.sender;
  const recipient = config.recipient;
  const transferAmountEth = config.transferAmountEth;
  const maxSpendEth = config.maxSpendEth;
  const allowlist = new Set(config.allowlist.map((value) => normalizeAddress(value)));
  const swapFromSymbol = config.swapFromSymbol ?? "USDC";
  const swapToSymbol = config.swapToSymbol ?? "ETH";

  if (!isAddress(sender)) {
    throw new Error(`Invalid SENDER_ADDRESS: ${sender}`);
  }
  if (!isAddress(recipient)) {
    throw new Error(`Invalid RECIPIENT_ADDRESS: ${recipient}`);
  }

  if (!allowlist.has(normalizeAddress(recipient))) {
    throw new Error(`Recipient not in ALLOWLIST: ${recipient}`);
  }

  const transferAmountWei = parseEthToWei(transferAmountEth);
  const maxSpendWei = parseEthToWei(maxSpendEth);

  if (transferAmountWei <= 0n) {
    throw new Error("TRANSFER_AMOUNT_ETH must be positive.");
  }
  if (maxSpendWei <= 0n) {
    throw new Error("MAX_SPEND_ETH must be positive.");
  }
  if (transferAmountWei > maxSpendWei) {
    throw new Error(
      `Transfer exceeds MAX_SPEND_ETH. amount=${transferAmountEth} max=${maxSpendEth}`
    );
  }

  const lines: string[] = [];
  const client = new McpHttpClient(config.mcpUrl);

  logLine(lines, onLog, `Connecting to MCP server at ${config.mcpUrl}...`);
  await client.initialize();

  const tools = await client.listTools();
  const available = new Set(tools.tools.map((tool) => tool.name));
  for (const required of REQUIRED_TOOL_NAMES) {
    if (!available.has(required)) {
      throw new Error(`Required MCP tool not found: ${required}`);
    }
  }

  logLine(lines, onLog, "Step 1: Fetch balance");
  const balanceResult = await client.callTool("starknet_get_balance", { address: sender });
  const balancePayload = parseToolJson<{ balance_wei: string }>(balanceResult);
  let balanceWei = BigInt(balancePayload.balance_wei);
  logLine(lines, onLog, `Current balance: ${formatEth(balanceWei)} ETH`);

  if (balanceWei < transferAmountWei) {
    const swapAmountWei = transferAmountWei - balanceWei;
    logLine(lines, onLog, "Step 2: Balance low, swapping...");
    logLine(lines, onLog, `Swap amount: ${formatEth(swapAmountWei)} ${swapToSymbol}`);

    const swapResult = await client.callTool("starknet_swap", {
      address: sender,
      from_symbol: swapFromSymbol,
      to_symbol: swapToSymbol,
      amount_wei: swapAmountWei.toString()
    });

    const swapPayload = parseToolJson<{ tx_hash: string; balance_wei?: string }>(swapResult);
    logLine(lines, onLog, `Swap tx: ${swapPayload.tx_hash}`);

    if (swapPayload.balance_wei) {
      balanceWei = BigInt(swapPayload.balance_wei);
    } else {
      balanceWei += swapAmountWei;
    }
  } else {
    logLine(lines, onLog, "Step 2: Balance sufficient, skip swap");
  }

  if (balanceWei < transferAmountWei) {
    throw new Error("Balance still insufficient after swap.");
  }

  logLine(lines, onLog, "Step 3: Transfer");
  const transferResult = await client.callTool("starknet_transfer", {
    from: sender,
    to: recipient,
    amount_wei: transferAmountWei.toString()
  });

  const transferPayload = parseToolJson<{ tx_hash: string }>(transferResult);
  logLine(lines, onLog, `Step 4: tx hash -> ${transferPayload.tx_hash}`);
  logLine(lines, onLog, `tx_hash=${transferPayload.tx_hash}`);

  return { txHash: transferPayload.tx_hash, logs: lines };
}

export async function runAutopayFromEnv(): Promise<AutopayResult> {
  const mcpUrl = process.env.MCP_URL ?? "http://localhost:3333/rpc";
  const sender = requireEnv("SENDER_ADDRESS");
  const recipient = requireEnv("RECIPIENT_ADDRESS");
  const transferAmountEth = requireEnv("TRANSFER_AMOUNT_ETH");
  const maxSpendEth = requireEnv("MAX_SPEND_ETH");
  const allowlistRaw = process.env.ALLOWLIST ?? "";

  const allowlist = allowlistRaw
    .split(",")
    .map((value) => normalizeAddress(value))
    .filter(Boolean);

  return runAutopay(
    {
      mcpUrl,
      sender,
      recipient,
      transferAmountEth,
      maxSpendEth,
      allowlist,
      swapFromSymbol: process.env.SWAP_FROM_SYMBOL ?? "USDC",
      swapToSymbol: process.env.SWAP_TO_SYMBOL ?? "ETH"
    },
    (line) => {
      // eslint-disable-next-line no-console
      console.log(line);
    }
  );
}
