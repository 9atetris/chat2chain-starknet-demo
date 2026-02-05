import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runAutopay } from "../../agent/src/flow.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const uiPath = path.join(__dirname, "index.html");
const uiHtml = await fs.readFile(uiPath, "utf8");

const PORT = Number(process.env.DEMO_PORT ?? "4173");
const MCP_URL = process.env.MCP_URL ?? "http://localhost:3333/rpc";
const SWAP_FROM_SYMBOL = process.env.SWAP_FROM_SYMBOL ?? "USDC";
const SWAP_TO_SYMBOL = process.env.SWAP_TO_SYMBOL ?? "ETH";

function parseAllowlist(raw: string): string[] {
  return raw
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
}

function normalizeAllowlist(value: unknown, fallback: string[]): string[] {
  if (!value) return fallback;
  if (Array.isArray(value)) {
    return value.map((entry) => String(entry).trim()).filter(Boolean);
  }
  if (typeof value === "string") {
    return parseAllowlist(value);
  }
  return fallback;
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

function sendNdjson(res: http.ServerResponse, payload: Record<string, unknown>) {
  res.write(`${JSON.stringify(payload)}\n`);
}

const server = http.createServer(async (req, res) => {
  if (!req.url) {
    res.statusCode = 400;
    res.end();
    return;
  }

  if (req.method === "GET" && req.url === "/") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(uiHtml);
    return;
  }

  if (req.method === "GET" && req.url === "/api/config") {
    const allowlist = parseAllowlist(process.env.ALLOWLIST ?? "");
    sendJson(res, 200, {
      mcpUrl: MCP_URL,
      sender: process.env.SENDER_ADDRESS ?? "",
      allowlist,
      defaultRecipient: process.env.RECIPIENT_ADDRESS ?? allowlist[0] ?? "",
      defaultTransferAmountEth: process.env.TRANSFER_AMOUNT_ETH ?? "0.10",
      defaultMaxSpendEth: process.env.MAX_SPEND_ETH ?? "0.20",
      swapFromSymbol: SWAP_FROM_SYMBOL,
      swapToSymbol: SWAP_TO_SYMBOL,
      mode: process.env.MCP_MODE ?? "mock"
    });
    return;
  }

  if (req.method === "POST" && req.url === "/api/run") {
    let body: unknown;
    try {
      body = await readJsonBody(req);
    } catch (error) {
      sendJson(res, 400, { error: String(error) });
      return;
    }

    const payload = (body ?? {}) as Record<string, unknown>;
    const fallbackAllowlist = parseAllowlist(process.env.ALLOWLIST ?? "");
    const sender = process.env.SENDER_ADDRESS ?? "";
    const recipient =
      typeof payload.recipient === "string" && payload.recipient.trim()
        ? payload.recipient.trim()
        : process.env.RECIPIENT_ADDRESS ?? fallbackAllowlist[0] ?? "";
    const transferAmountEth =
      typeof payload.transferAmountEth === "string" && payload.transferAmountEth.trim()
        ? payload.transferAmountEth.trim()
        : process.env.TRANSFER_AMOUNT_ETH ?? "0.10";
    const maxSpendEth =
      typeof payload.maxSpendEth === "string" && payload.maxSpendEth.trim()
        ? payload.maxSpendEth.trim()
        : process.env.MAX_SPEND_ETH ?? "0.20";
    const allowlist = normalizeAllowlist(payload.allowlist, fallbackAllowlist);

    res.writeHead(200, {
      "content-type": "application/x-ndjson; charset=utf-8",
      "cache-control": "no-store",
      connection: "keep-alive"
    });

    if (!sender) {
      sendNdjson(res, { type: "error", message: "Missing SENDER_ADDRESS env." });
      res.end();
      return;
    }

    if (!recipient) {
      sendNdjson(res, { type: "error", message: "Missing recipient address." });
      res.end();
      return;
    }

    try {
      const result = await runAutopay(
        {
          mcpUrl: MCP_URL,
          sender,
          recipient,
          transferAmountEth,
          maxSpendEth,
          allowlist,
          swapFromSymbol: SWAP_FROM_SYMBOL,
          swapToSymbol: SWAP_TO_SYMBOL
        },
        (line) => {
          if (!res.writableEnded) {
            sendNdjson(res, { type: "log", line });
          }
        }
      );

      if (!res.writableEnded) {
        sendNdjson(res, { type: "result", txHash: result.txHash });
      }
    } catch (error) {
      if (!res.writableEnded) {
        sendNdjson(res, { type: "error", message: String(error) });
      }
    } finally {
      res.end();
    }
    return;
  }

  res.statusCode = 404;
  res.end();
});

server.listen(PORT, () => {
  // eslint-disable-next-line no-console
  console.log(`demo-ui listening on http://localhost:${PORT}`);
});
