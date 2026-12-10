// mcp.ts
// Read-only Schwab market-data connector for Claude.
// Stateless Streamable HTTP at /api/mcp. No accounts, positions, or orders.

import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import {
  MarketDataError,
  getOptionChain,
  getOptionExpirations,
  getPriceHistory,
  getQuotes,
} from "./_mcp-market.js";

type VercelRequest = IncomingMessage & { body?: unknown };

const readOnly = { readOnlyHint: true, openWorldHint: true };

// --- Auth ---

function configuredKey(): string | null {
  const key = process.env.MCP_API_KEY?.trim();
  return key ? key : null;
}

function bearerMatches(header: string | undefined, expected: string): boolean {
  if (!header?.startsWith("Bearer ")) return false;
  const presented = Buffer.from(header.slice("Bearer ".length).trim());
  const required = Buffer.from(expected);
  if (presented.length !== required.length) return false;
  return timingSafeEqual(presented, required);
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify(body));
}

// --- Tools ---

function ok(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
}

function fail(message: string) {
  return { isError: true as const, content: [{ type: "text" as const, text: message }] };
}

async function run(work: () => Promise<unknown>) {
  try {
    return ok(await work());
  } catch (err) {
    if (err instanceof MarketDataError) return fail(err.message);
    console.error("mcp tool error", err);
    return fail("Market data request failed. Try again in a moment.");
  }
}

function createServer(): McpServer {
  const server = new McpServer({ name: "rpg-hub-market", version: "1.0.0" });

  server.registerTool(
    "get_quote",
    {
      description: "Live last, bid, ask, change percent, and volume for up to 20 symbols.",
      inputSchema: {
        symbols: z.array(z.string()).min(1).max(20).describe("Ticker symbols, such as AAPL or SPY"),
      },
      annotations: readOnly,
    },
    async ({ symbols }) => run(() => getQuotes(symbols)),
  );

  server.registerTool(
    "get_option_expirations",
    {
      description: "Listed option expiration dates for one symbol. Call this before get_option_chain.",
      inputSchema: {
        symbol: z.string().describe("Underlying ticker, such as AAPL"),
      },
      annotations: readOnly,
    },
    async ({ symbol }) => run(() => getOptionExpirations(symbol)),
  );

  server.registerTool(
    "get_option_chain",
    {
      description:
        "One expiration, strikes near the money by default. Returns strike, bid, ask, last, volume, open interest, IV percent, greeks, and otm_pct. Not the full chain.",
      inputSchema: {
        symbol: z.string().describe("Underlying ticker"),
        expiration: z.string().describe("Expiration date YYYY-MM-DD from get_option_expirations"),
        contract_type: z.enum(["call", "put", "all"]).optional().describe("Default all"),
        strike_count: z
          .number()
          .optional()
          .describe("Strikes above and below the stock price when min_strike and max_strike are omitted. Default 10, max 30"),
        min_strike: z.number().optional().describe("Lowest strike to include"),
        max_strike: z.number().optional().describe("Highest strike to include"),
      },
      annotations: readOnly,
    },
    async (args) => run(() => getOptionChain(args)),
  );

  server.registerTool(
    "get_price_history",
    {
      description: "Daily or weekly OHLC bars for one symbol. Period is 1m, 3m, 6m, 1y, or 2y.",
      inputSchema: {
        symbol: z.string().describe("Ticker symbol"),
        period: z.enum(["1m", "3m", "6m", "1y", "2y"]).describe("Lookback window"),
        frequency: z.enum(["daily", "weekly"]).optional().describe("Default daily. Use weekly for 1y or 2y"),
      },
      annotations: readOnly,
    },
    async (args) => run(() => getPriceHistory(args)),
  );

  return server;
}

// --- HTTP ---

export default async function handler(req: VercelRequest, res: ServerResponse): Promise<void> {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Accept, Authorization, Mcp-Session-Id, MCP-Protocol-Version",
  );

  if (req.method === "OPTIONS") {
    res.statusCode = 204;
    res.end();
    return;
  }

  if (req.method !== "POST") {
    res.setHeader("Allow", "POST, OPTIONS");
    writeJson(res, 405, { error: "This connector only accepts POST." });
    return;
  }

  const expected = configuredKey();
  if (!expected) {
    writeJson(res, 401, { error: "Unauthorized" });
    console.error("MCP request rejected: MCP_API_KEY is not set");
    return;
  }
  if (!bearerMatches(req.headers.authorization, expected)) {
    writeJson(res, 401, { error: "Unauthorized" });
    return;
  }

  const server = createServer();
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });

  res.on("close", () => {
    void transport.close();
    void server.close();
  });

  try {
    await server.connect(transport);
    const body = typeof req.body === "string" ? JSON.parse(req.body) : req.body;
    await transport.handleRequest(req, res, body);
  } catch (err) {
    console.error("mcp request error", err);
    if (!res.headersSent) {
      writeJson(res, 500, { error: "Market data request failed. Try again in a moment." });
    }
  }
}
