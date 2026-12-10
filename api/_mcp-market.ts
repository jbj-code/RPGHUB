// _mcp-market.ts
// Read-only Schwab market data for the Claude connector.
// Reuses the app's token refresh and rate limiter. Returns small JSON, never a raw chain.

import { createClient } from "@supabase/supabase-js";
import {
  fetchSchwabWithRetry,
  formatSchwabErrorMessage,
  getValidAccessToken,
} from "./_schwab-utils.js";

const REAUTH = "Schwab token expired, re-authorize in the web app";
const MAX_QUOTE_SYMBOLS = 20;
const DEFAULT_STRIKE_COUNT = 10;
const MAX_STRIKE_COUNT = 30;
const MAX_CHAIN_CONTRACTS = 60;
const MAX_HISTORY_BARS = 520;

export class MarketDataError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MarketDataError";
  }
}

type ContractType = "call" | "put" | "all";
type HistoryPeriod = "1m" | "3m" | "6m" | "1y" | "2y";
type HistoryFrequency = "daily" | "weekly";

export type OptionChainQuery = {
  symbol: string;
  expiration: string;
  contract_type?: ContractType;
  strike_count?: number;
  min_strike?: number;
  max_strike?: number;
};

export type PriceHistoryQuery = {
  symbol: string;
  period: HistoryPeriod;
  frequency?: HistoryFrequency;
};

type CompactContract = {
  type: "call" | "put";
  strike: number;
  bid?: number;
  ask?: number;
  last?: number;
  volume?: number;
  open_interest?: number;
  iv?: number;
  delta?: number;
  gamma?: number;
  theta?: number;
  vega?: number;
  dte?: number;
  otm_pct?: number;
};

// --- Schwab access ---

async function accessToken(): Promise<string> {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) {
    throw new MarketDataError("Market data is not configured on the server.");
  }

  const supabase = createClient(url, key);
  const { data: row, error } = await supabase
    .from("schwab_tokens")
    .select("access_token, refresh_token, expires_at")
    .eq("id", "default")
    .single();

  if (error || !row?.access_token) throw new MarketDataError(REAUTH);

  const token = await getValidAccessToken(supabase, row);
  if (!token) throw new MarketDataError(REAUTH);
  return token;
}

async function schwabGet(path: string, params: Record<string, string>): Promise<unknown> {
  const token = await accessToken();
  const resp = await fetchSchwabWithRetry(
    `https://api.schwabapi.com${path}?${new URLSearchParams(params)}`,
    { headers: { Authorization: `Bearer ${token}` } },
  );
  const text = await resp.text();
  if (resp.status === 401) throw new MarketDataError(REAUTH);
  if (!resp.ok) throw new MarketDataError(formatSchwabErrorMessage(resp.status, text));
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new MarketDataError("Schwab returned an unreadable response. Try again in a moment.");
  }
}

function cleanSymbol(raw: string): string {
  return raw.trim().toUpperCase().replace(/[^A-Z0-9./-]/g, "");
}

function requireSymbol(raw: string): string {
  const symbol = cleanSymbol(raw);
  if (!symbol) throw new MarketDataError("A ticker symbol is required.");
  return symbol;
}

function round(value: unknown, digits: number): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function isoDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function addUtcDays(date: Date, days: number): Date {
  const next = new Date(date.getTime());
  next.setUTCDate(next.getUTCDate() + days);
  return next;
}

// --- Quotes ---

export async function getQuotes(symbols: string[]): Promise<Record<string, unknown>> {
  const tickers = [...new Set(symbols.map(cleanSymbol).filter(Boolean))].slice(0, MAX_QUOTE_SYMBOLS);
  if (tickers.length === 0) throw new MarketDataError("At least one ticker symbol is required.");

  const raw = await schwabGet("/marketdata/v1/quotes", { symbols: tickers.join(",") });
  if (!raw || typeof raw !== "object") {
    throw new MarketDataError("No quote returned. Check the symbol.");
  }

  const out: Record<string, unknown> = {};
  for (const [symbol, data] of Object.entries(raw as Record<string, unknown>)) {
    if (symbol.startsWith("_") || !data || typeof data !== "object") continue;
    const row = data as { quote?: Record<string, unknown>; reference?: { description?: string } };
    const quote = row.quote ?? (data as Record<string, unknown>);
    const last = round(quote.lastPrice ?? quote.last ?? quote.mark ?? quote.close, 2);
    if (last == null) continue;
    out[symbol] = {
      name: row.reference?.description,
      last,
      bid: round(quote.bidPrice ?? quote.bid, 2),
      ask: round(quote.askPrice ?? quote.ask, 2),
      change_pct: round(quote.netPercentChangeInDouble ?? quote.netPercentChange, 2),
      volume: typeof quote.totalVolume === "number" ? quote.totalVolume : undefined,
      high_52w: round(quote["52WeekHigh"] ?? quote.fiftyTwoWkHigh, 2),
      low_52w: round(quote["52WeekLow"] ?? quote.fiftyTwoWkLow, 2),
    };
  }

  if (Object.keys(out).length === 0) {
    throw new MarketDataError(`No quote for ${tickers.join(", ")}. Check the symbol.`);
  }
  return out;
}

// --- Option expirations ---

export async function getOptionExpirations(symbolInput: string): Promise<{
  symbol: string;
  expirations: { date: string; dte: number | null }[];
}> {
  const symbol = requireSymbol(symbolInput);
  const today = new Date();
  const raw = await schwabGet("/marketdata/v1/chains", {
    symbol,
    contractType: "ALL",
    strikeCount: "1",
    includeUnderlyingQuote: "FALSE",
    strategy: "SINGLE",
    fromDate: isoDate(today),
    toDate: isoDate(addUtcDays(today, 900)),
  });

  const dates = new Map<string, number | null>();
  collectExpirationKeys(raw, "callExpDateMap", dates);
  collectExpirationKeys(raw, "putExpDateMap", dates);

  const expirations = [...dates.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, dte]) => ({ date, dte }));

  if (expirations.length === 0) {
    throw new MarketDataError(`No option expirations found for ${symbol}.`);
  }
  return { symbol, expirations };
}

function collectExpirationKeys(raw: unknown, field: string, into: Map<string, number | null>): void {
  if (!raw || typeof raw !== "object") return;
  const map = (raw as Record<string, unknown>)[field];
  if (!map || typeof map !== "object") return;
  for (const key of Object.keys(map)) {
    const [date, dteText] = key.split(":");
    if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    const parsed = dteText != null && dteText !== "" ? Number(dteText) : null;
    const dte = parsed != null && Number.isFinite(parsed) ? parsed : null;
    if (!into.has(date)) into.set(date, dte);
  }
}

// --- Option chain ---

export async function getOptionChain(query: OptionChainQuery): Promise<Record<string, unknown>> {
  const symbol = requireSymbol(query.symbol);
  const expiration = query.expiration?.trim();
  if (!expiration || !/^\d{4}-\d{2}-\d{2}$/.test(expiration)) {
    throw new MarketDataError("expiration is required as YYYY-MM-DD. Call get_option_expirations first.");
  }

  const contractType = query.contract_type ?? "all";
  const minStrike = query.min_strike;
  const maxStrike = query.max_strike;
  if (minStrike != null && maxStrike != null && minStrike > maxStrike) {
    throw new MarketDataError("min_strike is above max_strike.");
  }

  const bounded = minStrike != null || maxStrike != null;
  const strikeCount = Math.min(
    MAX_STRIKE_COUNT,
    Math.max(1, Math.round(query.strike_count ?? DEFAULT_STRIKE_COUNT)),
  );

  // A custom strike window can't be centered on the money, so ask Schwab for the
  // whole expiration and trim here. The default path asks only for strikes near the money.
  const params: Record<string, string> = {
    symbol,
    contractType: contractType === "call" ? "CALL" : contractType === "put" ? "PUT" : "ALL",
    includeUnderlyingQuote: "TRUE",
    strategy: "SINGLE",
    fromDate: expiration,
    toDate: expiration,
  };
  if (bounded) params.range = "ALL";
  else params.strikeCount = String(strikeCount);

  const raw = await schwabGet("/marketdata/v1/chains", params);
  const underlying = underlyingPrice(raw);
  const contracts: CompactContract[] = [];
  if (contractType !== "put") contracts.push(...readSide(raw, "callExpDateMap", "call", expiration, underlying));
  if (contractType !== "call") contracts.push(...readSide(raw, "putExpDateMap", "put", expiration, underlying));

  const inWindow = contracts.filter((contract) => {
    if (minStrike != null && contract.strike < minStrike) return false;
    if (maxStrike != null && contract.strike > maxStrike) return false;
    return true;
  });

  inWindow.sort((a, b) => a.strike - b.strike || (a.type === b.type ? 0 : a.type === "call" ? -1 : 1));

  let returned = inWindow;
  let truncated = false;
  if (inWindow.length > MAX_CHAIN_CONTRACTS) {
    truncated = true;
    const anchor = bounded
      ? ((minStrike ?? inWindow[0]!.strike) + (maxStrike ?? inWindow[inWindow.length - 1]!.strike)) / 2
      : (underlying ?? inWindow[Math.floor(inWindow.length / 2)]!.strike);
    returned = [...inWindow]
      .sort((a, b) => Math.abs(a.strike - anchor) - Math.abs(b.strike - anchor))
      .slice(0, MAX_CHAIN_CONTRACTS)
      .sort((a, b) => a.strike - b.strike || (a.type === b.type ? 0 : a.type === "call" ? -1 : 1));
  }

  if (returned.length === 0) {
    return {
      symbol,
      underlying_price: underlying,
      expiration,
      contract_type: contractType,
      contracts: [],
      note: bounded
        ? "No listed contracts with a live bid or ask in that strike window."
        : `No listed contracts for ${symbol} on ${expiration}. Call get_option_expirations for valid dates.`,
    };
  }

  return {
    symbol,
    underlying_price: underlying,
    expiration,
    contract_type: contractType,
    contracts: returned,
    ...(truncated
      ? {
          truncated: true,
          note: `Returned ${returned.length} of ${inWindow.length} contracts. Narrow min_strike and max_strike, or ask for calls or puts only.`,
        }
      : {}),
  };
}

function underlyingPrice(raw: unknown): number | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const body = raw as Record<string, unknown>;
  const underlying = body.underlying;
  const quote =
    underlying && typeof underlying === "object"
      ? (underlying as { quote?: Record<string, unknown>; last?: unknown; mark?: unknown })
      : undefined;
  return (
    round(body.underlyingPrice, 2) ??
    round(quote?.last, 2) ??
    round(quote?.quote?.lastPrice, 2) ??
    round(quote?.mark, 2)
  );
}

function readSide(
  raw: unknown,
  field: string,
  type: "call" | "put",
  expiration: string,
  underlying: number | undefined,
): CompactContract[] {
  if (!raw || typeof raw !== "object") return [];
  const map = (raw as Record<string, unknown>)[field];
  if (!map || typeof map !== "object") return [];

  const contracts: CompactContract[] = [];
  for (const [expKey, strikes] of Object.entries(map as Record<string, unknown>)) {
    if (expKey.split(":")[0] !== expiration || !strikes || typeof strikes !== "object") continue;
    for (const [strikeText, rows] of Object.entries(strikes as Record<string, unknown>)) {
      const contract = Array.isArray(rows) ? rows[0] : undefined;
      if (!contract || typeof contract !== "object") continue;
      const row = contract as Record<string, unknown>;
      if (row.mini || row.nonStandard || row.isMini || row.isNonStandard) continue;

      const bid = round(row.bid, 2) ?? 0;
      const ask = round(row.ask, 2) ?? 0;
      if (bid <= 0 && ask <= 0) continue;

      const strike = round(Number(strikeText), 2);
      if (strike == null) continue;
      const dte = typeof row.daysToExpiration === "number" ? row.daysToExpiration : undefined;
      const otm =
        underlying != null && underlying > 0
          ? round(
              (type === "put" ? (underlying - strike) / underlying : (strike - underlying) / underlying) * 100,
              2,
            )
          : undefined;

      contracts.push({
        type,
        strike,
        bid: bid > 0 ? bid : undefined,
        ask: ask > 0 ? ask : undefined,
        last: round(row.last ?? row.lastPrice, 2),
        volume: typeof row.totalVolume === "number" ? row.totalVolume : undefined,
        open_interest: typeof row.openInterest === "number" ? row.openInterest : undefined,
        iv: round(row.volatility, 2),
        delta: round(row.delta, 4),
        gamma: round(row.gamma, 4),
        theta: round(row.theta, 4),
        vega: round(row.vega, 4),
        dte,
        otm_pct: otm,
      });
    }
  }
  return contracts;
}

// --- Price history ---

const HISTORY_PERIODS: Record<HistoryPeriod, { periodType: string; period: string }> = {
  "1m": { periodType: "month", period: "1" },
  "3m": { periodType: "month", period: "3" },
  "6m": { periodType: "month", period: "6" },
  "1y": { periodType: "year", period: "1" },
  "2y": { periodType: "year", period: "2" },
};

export async function getPriceHistory(query: PriceHistoryQuery): Promise<Record<string, unknown>> {
  const symbol = requireSymbol(query.symbol);
  const period = HISTORY_PERIODS[query.period];
  if (!period) throw new MarketDataError("period must be 1m, 3m, 6m, 1y, or 2y.");
  const frequency = query.frequency ?? "daily";
  if (frequency !== "daily" && frequency !== "weekly") {
    throw new MarketDataError("frequency must be daily or weekly.");
  }

  const raw = await schwabGet("/marketdata/v1/pricehistory", {
    symbol,
    periodType: period.periodType,
    period: period.period,
    frequencyType: frequency,
    frequency: "1",
    needExtendedHoursData: "false",
  });

  const candles = raw && typeof raw === "object" ? (raw as { candles?: unknown }).candles : undefined;
  if (!Array.isArray(candles)) throw new MarketDataError(`No price history for ${symbol}.`);

  const bars = candles
    .filter((candle): candle is Record<string, unknown> => !!candle && typeof candle === "object")
    .filter((candle) => typeof candle.close === "number")
    .map((candle) => ({
      date: new Date(candle.datetime as number).toISOString().slice(0, 10),
      open: round(candle.open, 2),
      high: round(candle.high, 2),
      low: round(candle.low, 2),
      close: round(candle.close, 2),
      volume: typeof candle.volume === "number" ? candle.volume : undefined,
    }));

  const returned = bars.length > MAX_HISTORY_BARS ? bars.slice(bars.length - MAX_HISTORY_BARS) : bars;
  if (returned.length === 0) throw new MarketDataError(`No price history for ${symbol}.`);

  return {
    symbol,
    period: query.period,
    frequency,
    bars: returned,
    ...(returned.length < bars.length
      ? { truncated: true, note: `Returned the most recent ${returned.length} bars.` }
      : {}),
  };
}
