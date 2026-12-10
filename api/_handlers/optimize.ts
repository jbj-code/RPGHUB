// optimize.ts
// Options Optimizer: chains + quotes + price history; ranks candidates by yield and momentum.

import { createClient } from "@supabase/supabase-js";
import { toOCCSymbol, getValidAccessToken, fetchSchwabWithRetry } from "../_schwab-utils.js";

// --- Types and helpers ---
type PortfolioRow = {
  id: string;
  ticker: string;
  putCall: "Put" | "Call";
  action: "Sell to Open" | "Buy to Open" | "Sell to Close" | "Buy to Close";
  type: "Qty" | "Notional";
  value: number;
  targetMode?: "days" | "expiry" | "month";
  days: number;
  targetExpiry?: string;
  targetMonth?: string; // YYYY-MM — used when targetMode === "month"
  strikeFilterMode?: "percent" | "strike";
  strikeMin?: number;
  strikeMax?: number;
  moneyness?: "OTM" | "ITM";
  otmPct?: number;       // legacy single-value (used by Roll tool)
  otmPctMin?: number;    // band lower bound (Optimizer)
  otmPctMax?: number;    // band upper bound (Optimizer)
  monthly: boolean;
  currentExpiry?: string;
  currentStrike?: number;
  currentContracts?: number;
};

type OptionSide =
  | "PUT - SELL to OPEN"
  | "PUT - BUY to OPEN"
  | "PUT - SELL to CLOSE"
  | "PUT - BUY to CLOSE"
  | "CALL - SELL to OPEN"
  | "CALL - BUY to OPEN"
  | "CALL - SELL to CLOSE"
  | "CALL - BUY to CLOSE";

export type OptionsTrade = {
  id: string;
  ticker: string;
  maturity: string;
  daysToMaturity: number;
  strikePrice: number;
  currentPrice: number;
  moneynessPct: number;
  optionSide: OptionSide;
  pctOffBid: number;
  optionLimitPrice: number;
  currentBid: number;
  currentAsk: number;
  contracts: number;
  premiumReceived: number;
  yieldAtCurrentPrice: number;
  annualizedYieldPct: number;
  valueOfSharesAtStrike: number;
  /** Underlying equity CUSIP from Schwab reference data. */
  cusip?: string | null;
  /** Per-contract FIGI from OpenFIGI. */
  figi?: string | null;
};

export type RankedResult = {
  rank: number;
  ticker: string;
  company: string;
  upsidePct: number;
  strike: number;
  limitPrice: number;
  annYield: number;
  premiumPerContract: number;
  delta?: number | null;
  gamma?: number | null;
  theta?: number | null;
  vega?: number | null;
  /** Implied vol as percent (e.g. 32 = 32%). */
  ivPct?: number | null;
  openInterest?: number | null;
  totalVolume?: number | null;
  trade: OptionsTrade;
};

function makeId(): string {
  return crypto.randomUUID?.() ?? `${Date.now()}-${Math.random()}`;
}

function toExpiryYYYYMMDD(expKey: string): string {
  const datePart = expKey.split(":")[0].trim();
  if (/^\d{8}$/.test(datePart)) {
    return `${datePart.slice(0, 4)}-${datePart.slice(4, 6)}-${datePart.slice(6, 8)}`;
  }
  return datePart;
}

function addDays(d: Date, days: number): Date {
  const out = new Date(d);
  out.setUTCDate(out.getUTCDate() + days);
  return out;
}

function daysBetween(from: Date, to: Date): number {
  return Math.round((to.getTime() - from.getTime()) / (24 * 60 * 60 * 1000));
}

/**
 * Standard monthly equity options expiry: 3rd Friday of the month.
 * When the 3rd Friday is a market holiday, the exchange moves it to the Thursday before.
 * Accepts both the 3rd Friday and the Thursday immediately preceding it.
 */
function isStandardMonthlyExpiry(expiry: string): boolean {
  const parts = expiry.split("-");
  if (parts.length !== 3) return false;
  const y = Number(parts[0]);
  const m = Number(parts[1]);
  const d = Number(parts[2]);
  if (!Number.isFinite(y) || !Number.isFinite(m) || !Number.isFinite(d)) return false;
  const date = new Date(Date.UTC(y, m - 1, d));
  const dow = date.getUTCDay();

  // Case 1: 3rd Friday
  if (dow === 5) {
    let fridayCount = 0;
    for (let day = 1; day <= d; day++) {
      if (new Date(Date.UTC(y, m - 1, day)).getUTCDay() === 5) fridayCount++;
    }
    if (fridayCount === 3) return true;
  }

  // Case 2: Thursday immediately before the 3rd Friday (holiday fallback)
  if (dow === 4) {
    const fridayD = d + 1;
    const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
    if (fridayD <= daysInMonth) {
      let fridayCount = 0;
      for (let day = 1; day <= fridayD; day++) {
        if (new Date(Date.UTC(y, m - 1, day)).getUTCDay() === 5) fridayCount++;
      }
      if (fridayCount === 3) return true;
    }
  }

  return false;
}

// Limit price = pure midpoint (bid + ask) / 2 — used as target limit in results.
function modeledLimitPrice(bid?: number, ask?: number): number | null {
  const b = typeof bid === "number" && Number.isFinite(bid) && bid > 0 ? bid : null;
  const a = typeof ask === "number" && Number.isFinite(ask) && ask > 0 ? ask : null;
  if (b != null && a != null) return (b + a) / 2;
  if (b != null) return b;
  if (a != null) return a;
  return null;
}

/**
 * Desk-modeled executable price from a Schwab option quote.
 * Near expiry, bid/ask are often missing; fall back to last or mark * 92% (same discount as midpoint model).
 */
function modeledPriceFromOptionQuote(src: any): number | null {
  if (!src || typeof src !== "object") return null;
  const bidRaw =
    typeof src.bidPrice === "number" && Number.isFinite(src.bidPrice)
      ? src.bidPrice
      : typeof src.bid === "number" && Number.isFinite(src.bid)
        ? src.bid
        : undefined;
  const askRaw =
    typeof src.askPrice === "number" && Number.isFinite(src.askPrice)
      ? src.askPrice
      : typeof src.ask === "number" && Number.isFinite(src.ask)
        ? src.ask
        : undefined;
  const bid = bidRaw != null && bidRaw > 0 ? bidRaw : undefined;
  const ask = askRaw != null && askRaw > 0 ? askRaw : undefined;
  const mid = modeledLimitPrice(bid, ask);
  if (mid != null && mid > 0) return mid;
  const last =
    typeof src.lastPrice === "number" && Number.isFinite(src.lastPrice) && src.lastPrice > 0
      ? src.lastPrice
      : typeof src.last === "number" && Number.isFinite(src.last) && src.last > 0
        ? src.last
        : undefined;
  if (last != null) return last;
  const mark =
    typeof src.markPrice === "number" && Number.isFinite(src.markPrice) && src.markPrice > 0
      ? src.markPrice
      : typeof src.mark === "number" && Number.isFinite(src.mark) && src.mark > 0
        ? src.mark
        : undefined;
  if (mark != null) return mark;
  return null;
}

/** Fill economics: sell legs use bid (what you can receive); buy legs use ask (what you pay). */
function executablePrice(bid: number, ask: number, isBuy: boolean): number | null {
  if (isBuy) return ask > 0 ? ask : null;
  return bid > 0 ? bid : null;
}

/** Put = strike ÷ spot; call = spot ÷ strike. Under 100% is always OTM. */
function otmOrientedMoneynessPct(strike: number, spot: number, isPut: boolean): number {
  if (!Number.isFinite(strike) || !Number.isFinite(spot) || strike <= 0 || spot <= 0) {
    return Number.NaN;
  }
  const ratio = isPut ? strike / spot : spot / strike;
  return Math.round(ratio * 10000) / 100;
}

function otmPercentForSpec(spec: {
  strike: number;
  currentPrice: number;
  type: "C" | "P";
  row: PortfolioRow;
}): number {
  const { strike, currentPrice, type, row } = spec;
  const isOTM = (row.moneyness ?? "OTM") === "OTM";
  if (type === "P") {
    return isOTM
      ? ((currentPrice - strike) / currentPrice) * 100
      : ((strike - currentPrice) / currentPrice) * 100;
  }
  return isOTM
    ? ((strike - currentPrice) / currentPrice) * 100
    : ((currentPrice - strike) / currentPrice) * 100;
}

function bandCenterOtmPct(row: PortfolioRow, otmVariancePct: number): number {
  if ((row.strikeFilterMode ?? "percent") === "strike") {
    const lo = Number(row.strikeMin);
    const hi = Number(row.strikeMax);
    if (Number.isFinite(lo) && Number.isFinite(hi) && hi > lo) return (lo + hi) / 2;
    return lo;
  }
  if (row.otmPctMin != null && row.otmPctMax != null) {
    return (row.otmPctMin + row.otmPctMax) / 2;
  }
  return row.otmPct ?? 10;
}

/** Keep all strikes in band when under cap; otherwise keep those closest to the OTM band center. */
function trimSpecsToCap(
  collected: Array<{
    underlying: string;
    expiry: string;
    strike: number;
    type: "C" | "P";
    row: PortfolioRow;
    currentPrice: number;
    daysToMaturity: number;
  }>,
  row: PortfolioRow,
  otmVariancePct: number,
  cap: number
): { specs: typeof collected; truncated: number } {
  if (collected.length <= cap) return { specs: collected, truncated: 0 };
  const center = bandCenterOtmPct(row, otmVariancePct);
  const useStrikeBand = (row.strikeFilterMode ?? "percent") === "strike";
  const sorted = collected.slice().sort((a, b) => {
    if (useStrikeBand) {
      const mid = center;
      return Math.abs(a.strike - mid) - Math.abs(b.strike - mid);
    }
    return (
      Math.abs(otmPercentForSpec(a) - center) - Math.abs(otmPercentForSpec(b) - center)
    );
  });
  return { specs: sorted.slice(0, cap), truncated: collected.length - cap };
}

const numField = (x: unknown): number | undefined =>
  typeof x === "number" && Number.isFinite(x) ? x : undefined;

/** IV as percent (e.g. 28.5). Accepts decimal (0–3) or percent from Schwab. */
function impliedVolPercentFromQuote(src: any): number | null {
  const candidates = [
    numField(src?.volatility),
    numField(src?.impliedVolatility),
    numField(src?.implied_volatility),
    numField(src?.theoreticalOptionVol),
  ];
  for (const v of candidates) {
    if (v == null || v <= 0) continue;
    if (v > 0 && v <= 3) return v * 100;
    if (v > 3 && v < 450) return v;
  }
  return null;
}

type ParsedOptionQuote = {
  bid: number;
  ask: number;
  modeled: number;
  delta: number | null;
  gamma: number | null;
  theta: number | null;
  vega: number | null;
  ivPct: number | null;
  openInterest: number | null;
  totalVolume: number | null;
};

// --- Handler entry ---
export async function handler(req: any, res: any): Promise<void> {
  const body = req.body ?? {};
  const portfolioRows: PortfolioRow[] = Array.isArray(body.portfolioRows)
    ? body.portfolioRows
    : [];
  const otmVariancePct = Number(body.otmVariancePct) || 0;

  const tickers = [
    ...new Set(
      portfolioRows
        .map((r) => r.ticker.trim().toUpperCase())
        .filter(Boolean)
    ),
  ];
  if (tickers.length === 0) {
    res.status(200).json({
      results: [],
      message: "Add at least one ticker with a symbol to optimize.",
    });
    return;
  }

  for (const row of portfolioRows) {
    if ((row.strikeFilterMode ?? "percent") !== "strike") continue;
    const lo = Number(row.strikeMin);
    const hi = Number(row.strikeMax);
    if (!Number.isFinite(lo) || !Number.isFinite(hi) || lo <= 0 || hi <= 0 || lo > hi) {
      res.status(200).json({
        results: [],
        message: `Invalid strike range for "${row.ticker.trim() || "ticker"}". Use positive min and max with min ≤ max.`,
      });
      return;
    }
  }

  try {
    const supabaseUrl = process.env.SUPABASE_URL;
    const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!supabaseUrl || !supabaseServiceKey) {
      res.status(500).json({
        error: "Server missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY.",
      });
      return;
    }

    const supabase = createClient(supabaseUrl, supabaseServiceKey);
    const { data: tokenRow, error: tokenError } = await supabase
      .from("schwab_tokens")
      .select("access_token, refresh_token, expires_at")
      .eq("id", "default")
      .single();

    if (tokenError || !tokenRow?.access_token) {
      res.status(401).json({
        error:
          "Not authorized with Schwab. Run the Schwab login flow again, then try Optimize.",
      });
      return;
    }

    const accessToken = await getValidAccessToken(supabase, tokenRow);
    if (!accessToken) {
      res.status(401).json({
        error: "Schwab token expired. Run the Schwab login flow again.",
      });
      return;
    }

    const today = new Date();
    today.setUTCHours(0, 0, 0, 0);

    // --- Equity quotes ---
    // Underlying quotes (current price + CUSIP per ticker).
    // fields=quote,reference ensures the reference sub-object (which has cusip for equities) is returned.
    const quoteResp = await fetchSchwabWithRetry(
      "https://api.schwabapi.com/marketdata/v1/quotes?" +
        new URLSearchParams({ symbols: tickers.join(","), fields: "quote,reference" }).toString(),
      { headers: { Authorization: `Bearer ${accessToken}` } }
    );
    const quoteBody: any = quoteResp.ok ? await quoteResp.json() : {};
    const currentPriceByTicker: Record<string, number> = {};
    const cusipByTicker: Record<string, string> = {};
    for (const sym of tickers) {
      const q = quoteBody[sym] ?? quoteBody[sym.replace(/\s+/g, "")];
      const src = q?.quote ?? q;
      const p =
        src?.regularMarketLast ??
        src?.lastPrice ??
        src?.last ??
        src?.close ??
        src?.regularMarketPrice;
      if (typeof p === "number" && p > 0) currentPriceByTicker[sym] = p;
      // Equity reference.cusip is always populated for exchange-listed equities and ETFs.
      const cusip = q?.reference?.cusip ?? q?.cusip;
      if (typeof cusip === "string" && cusip.length > 0) cusipByTicker[sym] = cusip;
    }

    // 2) ~1M return per ticker: start = daily close on/after ~1 month ago; end = live equity quote (step 1), else last daily close.
    const upsideByTicker: Record<string, number> = {};
    await Promise.allSettled(
      tickers.map(async (symbol) => {
        try {
          const params = new URLSearchParams({
            symbol,
            periodType: "month",
            period: "2",
            frequencyType: "daily",
            frequency: "1",
            needExtendedHoursData: "false",
          });
          const histResp = await fetchSchwabWithRetry(
            `https://api.schwabapi.com/marketdata/v1/pricehistory?${params}`,
            { headers: { Authorization: `Bearer ${accessToken}` } }
          );
          if (!histResp.ok) return;
          const histBody: any = await histResp.json();
          const candles = histBody?.candles ?? [];
          if (candles.length < 2) return;
          const sorted = candles
            .slice()
            .sort((a: any, b: any) => (a.datetime ?? 0) - (b.datetime ?? 0));
          const latest = sorted[sorted.length - 1];
          const latestClose = latest?.close ?? 0;
          const oneMonthAgo = new Date(today);
          oneMonthAgo.setUTCMonth(oneMonthAgo.getUTCMonth() - 1);
          const targetMs = oneMonthAgo.getTime();
          const start = sorted.find((c: any) => (c.datetime ?? 0) >= targetMs) ?? sorted[0];
          const startClose = start?.close ?? 0;
          const livePx = currentPriceByTicker[symbol];
          const endPx =
            typeof livePx === "number" && livePx > 0 ? livePx : latestClose;
          if (startClose > 0 && endPx > 0) {
            upsideByTicker[symbol] = (endPx / startClose - 1) * 100;
          }
        } catch {
          /* ignore per-ticker failures */
        }
      })
    );

    // --- Chain fetch ---
    // For each row: get expirations + strikes from chains, then build option list — parallel.
    type OptSpec = {
      underlying: string;
      expiry: string;
      strike: number;
      type: "C" | "P";
      row: PortfolioRow;
      currentPrice: number;
      daysToMaturity: number;
    };
    const optionSpecs: OptSpec[] = [];
    const MAX_OPTIONS_PER_ROW = 100;
    let totalTruncated = 0;

    const chainResults = await Promise.allSettled(
      portfolioRows.map(async (row): Promise<{ specs: OptSpec[]; truncated: number }> => {
        const collected: OptSpec[] = [];
        const ticker = row.ticker.trim().toUpperCase();
        if (!ticker) return { specs: collected, truncated: 0 };
        const currentPrice = currentPriceByTicker[ticker];
        if (!currentPrice || currentPrice <= 0) return { specs: collected, truncated: 0 };

        const type: "C" | "P" = row.putCall === "Call" ? "C" : "P";
        // If the UI sent month mode but the value is not yet a valid YYYY-MM, skip this row
        // so it does NOT silently fall back to DTE mode and return wrong-month results.
        if (row.targetMode === "month" && !(typeof row.targetMonth === "string" && /^\d{4}-\d{2}$/.test(row.targetMonth.trim()))) {
          return { specs: collected, truncated: 0 };
        }
        const usingExactExpiry =
          row.targetMode === "expiry" &&
          typeof row.targetExpiry === "string" &&
          /^\d{4}-\d{2}-\d{2}$/.test(row.targetExpiry);
        // Month mode: targetMonth must be a valid "YYYY-MM" string.
        // If targetMode is "month" but the value is malformed, treat as invalid and skip row
        // (the frontend validator should have caught this already).
        const usingMonthMode =
          row.targetMode === "month" &&
          typeof row.targetMonth === "string" &&
          /^\d{4}-\d{2}$/.test(row.targetMonth.trim());

        // For expiry mode: use a ±7 day window so we always catch the real listed expiry.
        const targetExpDate = usingExactExpiry
          ? new Date(`${row.targetExpiry}T00:00:00.000Z`)
          : null;

        let fromDate: Date;
        let toDate: Date;
        if (usingExactExpiry) {
          fromDate = addDays(targetExpDate!, -7);
          toDate = addDays(targetExpDate!, 7);
        } else if (usingMonthMode) {
          const [ymYear, ymMonth] = row.targetMonth!.split("-").map(Number);
          fromDate = new Date(Date.UTC(ymYear, ymMonth - 1, 1));
          toDate = new Date(Date.UTC(ymYear, ymMonth, 0)); // last day of month
        } else {
          fromDate = addDays(today, Math.max(1, row.days - 14));
          toDate = addDays(today, row.days + 35);
        }
        const fromStr = fromDate.toISOString().slice(0, 10);
        const toStr = toDate.toISOString().slice(0, 10);

        const params = new URLSearchParams({
          symbol: ticker,
          contractType: type === "C" ? "CALL" : "PUT",
          includeUnderlyingQuote: "FALSE",
          strategy: "SINGLE",
          fromDate: fromStr,
          toDate: toStr,
          // Large strikeCount ensures deep OTM and far-out expiry strikes are included.
          strikeCount: "200",
        });
        const chainResp = await fetchSchwabWithRetry(
          `https://api.schwabapi.com/marketdata/v1/chains?${params}`,
          { headers: { Authorization: `Bearer ${accessToken}` } }
        );
        if (!chainResp.ok) return { specs: collected, truncated: 0 };

        const chainBody: any = await chainResp.json();
        const expMap = type === "C" ? chainBody?.callExpDateMap : chainBody?.putExpDateMap;
        if (!expMap || typeof expMap !== "object") return { specs: collected, truncated: 0 };

        const useStrikeBand = (row.strikeFilterMode ?? "percent") === "strike";
        // Band-based OTM/ITM filter: new rows send otmPctMin/otmPctMax directly;
        // legacy rows (Roll tool) send otmPct + body-level otmVariancePct.
        let pctMin = 0;
        let pctMax = 0;
        let isOTM = true;
        let strikeLo = 0;
        let strikeHi = 0;
        if (useStrikeBand) {
          strikeLo = Number(row.strikeMin);
          strikeHi = Number(row.strikeMax);
        } else {
          if (row.otmPctMin != null && row.otmPctMax != null) {
            pctMin = Math.max(0, row.otmPctMin / 100);
            pctMax = row.otmPctMax / 100;
          } else {
            const center = row.otmPct ?? 10;
            pctMin = Math.max(0, (center - otmVariancePct) / 100);
            pctMax = (center + otmVariancePct) / 100;
          }
          isOTM = (row.moneyness ?? "OTM") === "OTM";
        }

        // For expiry mode: snap to the single expiry closest to the target date within ±7 days.
        let closestExpiry: string | null = null;
        if (usingExactExpiry && targetExpDate != null) {
          let minDiff = Infinity;
          for (const expKey of Object.keys(expMap)) {
            const expiry = toExpiryYYYYMMDD(expKey);
            const diff = Math.abs(
              new Date(expiry + "Z").getTime() - targetExpDate.getTime()
            );
            if (diff < minDiff) {
              minDiff = diff;
              closestExpiry = expiry;
            }
          }
        }

        for (const [expKey, strikesObj] of Object.entries<any>(expMap)) {
          const expiry = toExpiryYYYYMMDD(expKey);
          if (row.monthly && !isStandardMonthlyExpiry(expiry)) continue;
          // In expiry mode: only keep the single closest expiry to the target date.
          if (usingExactExpiry && expiry !== closestExpiry) continue;
          const expDate = new Date(expiry + "Z");
          const dte = daysBetween(today, expDate);
          // In month or expiry mode the date range already scopes to the right window.
          if (!usingExactExpiry && !usingMonthMode && (dte < Math.max(1, row.days - 14) || dte > row.days + 35)) continue;

          const strikeEntries = Object.entries(strikesObj ?? {});
          for (const [strikeStr, contracts] of strikeEntries) {
            const strike = Number(strikeStr);
            if (!Number.isFinite(strike) || strike <= 0) continue;
            if (useStrikeBand) {
              if (strike < strikeLo || strike > strikeHi) continue;
            } else {
              const pctBelow = (currentPrice - strike) / currentPrice;
              const pctAbove = (strike - currentPrice) / currentPrice;
              // OTM: Put = strike below spot, Call = strike above spot. ITM: Put = strike above spot, Call = strike below spot.
              if (type === "P") {
                if (isOTM) {
                  if (pctBelow < pctMin || pctBelow > pctMax) continue; // put OTM: strike < spot
                } else {
                  if (pctAbove < pctMin || pctAbove > pctMax) continue; // put ITM: strike > spot
                }
              } else {
                if (isOTM) {
                  if (pctAbove < pctMin || pctAbove > pctMax) continue; // call OTM: strike > spot
                } else {
                  if (pctBelow < pctMin || pctBelow > pctMax) continue; // call ITM: strike < spot
                }
              }
            }
            if (Array.isArray(contracts) && contracts.length > 0) {
              collected.push({
                underlying: ticker,
                expiry,
                strike,
                type,
                row,
                currentPrice,
                daysToMaturity: dte,
              });
            }
          }
        }

        const { specs, truncated } = trimSpecsToCap(collected, row, otmVariancePct, MAX_OPTIONS_PER_ROW);
        return { specs, truncated };
      })
    );

    for (const result of chainResults) {
      if (result.status === "fulfilled") {
        optionSpecs.push(...result.value.specs);
        totalTruncated += result.value.truncated;
      }
    }

    if (optionSpecs.length === 0) {
      res.status(200).json({
        results: [],
        message:
          "No options found for the given tickers, dates, or strike filter. Try widening OTM %, strike range, or days.",
      });
      return;
    }

    // --- Option quotes ---
    // OCC batch — 50 per request.
    const BATCH = 50;
    const optionQuoteSrc = (q: any): any => {
      if (!q || typeof q !== "object") return null;
      if (q.quote && typeof q.quote === "object") return q.quote;
      if (q.optionContract && typeof q.optionContract === "object") return q.optionContract;
      if (q.option && typeof q.option === "object") return q.option;
      return q.quote ?? q.optionContract ?? q;
    };
    const optionQuotes: Record<string, ParsedOptionQuote> = {};
    const quoteBatches: (typeof optionSpecs)[] = [];
    for (let i = 0; i < optionSpecs.length; i += BATCH) {
      quoteBatches.push(optionSpecs.slice(i, i + BATCH));
    }
    const PARALLEL_QUOTE_BATCHES = 3;
    for (let wi = 0; wi < quoteBatches.length; wi += PARALLEL_QUOTE_BATCHES) {
      const wave = quoteBatches.slice(wi, wi + PARALLEL_QUOTE_BATCHES);
      await Promise.allSettled(
        wave.map(async (batch) => {
          const occSymbols = batch.map((o) =>
            toOCCSymbol(o.underlying, o.expiry, o.type, o.strike)
          );
          const qUrl =
            "https://api.schwabapi.com/marketdata/v1/quotes?" +
            new URLSearchParams({ symbols: occSymbols.join(",") }).toString();
          const qResp = await fetchSchwabWithRetry(qUrl, {
            headers: { Authorization: `Bearer ${accessToken}` },
          });
          if (!qResp.ok) return;
          const qBody: any = await qResp.json();
          for (let j = 0; j < batch.length; j++) {
            const spec = batch[j];
            const occ = occSymbols[j];
            const q = qBody[occ] ?? qBody[occ.replace(/\s+/g, "")];
            const src = optionQuoteSrc(q);
            if (!src || typeof src !== "object") continue;
            const modeled = modeledPriceFromOptionQuote(src);
            if (modeled == null || modeled <= 0) continue;
            const bid =
              typeof src.bidPrice === "number" && Number.isFinite(src.bidPrice)
                ? src.bidPrice
                : typeof src.bid === "number" && Number.isFinite(src.bid)
                  ? src.bid
                  : 0;
            const ask =
              typeof src.askPrice === "number" && Number.isFinite(src.askPrice)
                ? src.askPrice
                : typeof src.ask === "number" && Number.isFinite(src.ask)
                  ? src.ask
                  : 0;
            const delta =
              typeof src.delta === "number" && Number.isFinite(src.delta)
                ? src.delta
                : null;
            const gamma = numField(src.gamma) ?? null;
            const theta = numField(src.theta) ?? null;
            const vega = numField(src.vega) ?? null;
            const openInterest =
              numField(src.openInterest) ?? numField(src.open_interest) ?? null;
            const totalVolume =
              numField(src.totalVolume) ??
              numField(src.volume) ??
              numField(src.lastTradingDayVolume) ??
              null;
            const ivPct = impliedVolPercentFromQuote(src);
            const key = `${spec.underlying} ${spec.expiry} ${spec.strike} ${spec.type}`;
            optionQuotes[key] = {
              bid,
              ask,
              modeled,
              delta,
              gamma,
              theta,
              vega,
              ivPct,
              openInterest,
              totalVolume,
            };
          }
        })
      );
      if (wi + PARALLEL_QUOTE_BATCHES < quoteBatches.length) {
        await new Promise((r) => setTimeout(r, 80));
      }
    }

    // CUSIP note: Schwab's /quotes and /instruments endpoints do not return cusip for option
    // contracts. The underlying equity's cusip (fetched in step 1 via reference) is used instead.

    // --- Ranking ---
    // Build RankedResult + OptionsTrade for each spec that has a quote.
    const optionSideFromRow = (r: PortfolioRow): OptionSide => {
      if (r.putCall === "Put" && r.action === "Sell to Open") return "PUT - SELL to OPEN";
      if (r.putCall === "Put" && r.action === "Buy to Open") return "PUT - BUY to OPEN";
      if (r.putCall === "Put" && r.action === "Sell to Close") return "PUT - SELL to CLOSE";
      if (r.putCall === "Put" && r.action === "Buy to Close") return "PUT - BUY to CLOSE";
      if (r.putCall === "Call" && r.action === "Sell to Open") return "CALL - SELL to OPEN";
      if (r.putCall === "Call" && r.action === "Buy to Open") return "CALL - BUY to OPEN";
      if (r.putCall === "Call" && r.action === "Sell to Close") return "CALL - SELL to CLOSE";
      return "CALL - BUY to CLOSE";
    };

    const raw: RankedResult[] = [];
    for (const spec of optionSpecs) {
      const key = `${spec.underlying} ${spec.expiry} ${spec.strike} ${spec.type}`;
      const quote = optionQuotes[key];
      const bid = quote?.bid ?? 0;
      const ask = quote?.ask ?? bid;
      if (bid <= 0 && ask <= 0) continue;

      const row = spec.row;
      const isSell = row.action.startsWith("Sell");
      const isBuy = row.action.startsWith("Buy");
      const execPrice = executablePrice(bid, ask, isBuy);
      if (execPrice == null || execPrice <= 0) continue;
      const optionLimitPrice = modeledLimitPrice(bid, ask) ?? execPrice;
      const contracts =
        row.type === "Qty"
          ? Math.max(1, Math.round(row.value))
          : Math.floor(row.value / (spec.strike * 100));
      // In Notional mode, never exceed the requested notional by rounding up.
      // If notional cannot fund at least 1 contract at this strike, skip candidate.
      if (row.type === "Notional" && contracts < 1) continue;
      const notional = spec.strike * contracts * 100;
      const premiumReceived = (isSell ? 1 : -1) * execPrice * contracts * 100;
      // Yield on strike notional = premium / (strike × contracts × 100).
      // This reflects actual capital at risk (cash needed to cover assignment for short puts,
      // or shares needed for short calls), which is the standard industry convention.
      const yieldAtCurrentPrice =
        notional !== 0 ? (premiumReceived / notional) * 100 : 0;
      const annualizedYieldPct =
        spec.daysToMaturity > 0
          ? yieldAtCurrentPrice * (365 / spec.daysToMaturity)
          : 0;
      const moneynessPct = otmOrientedMoneynessPct(
        spec.strike,
        spec.currentPrice,
        spec.type === "P"
      );

      const trade: OptionsTrade = {
        id: makeId(),
        ticker: spec.underlying,
        maturity: spec.expiry,
        daysToMaturity: spec.daysToMaturity,
        strikePrice: spec.strike,
        currentPrice: spec.currentPrice,
        moneynessPct: Number.isFinite(moneynessPct) ? moneynessPct : 0,
        optionSide: optionSideFromRow(row),
        pctOffBid: 0,
        optionLimitPrice,
        currentBid: bid,
        currentAsk: ask,
        contracts,
        premiumReceived,
        yieldAtCurrentPrice: Math.round(yieldAtCurrentPrice * 100) / 100,
        annualizedYieldPct: Math.round(annualizedYieldPct * 100) / 100,
        valueOfSharesAtStrike: (isSell ? 1 : -1) * notional,
        cusip: cusipByTicker[spec.underlying] ?? null,
        figi: null, // populated on demand via the "Fetch FIGI" button in the trade list
      };

      const upsidePct = upsideByTicker[spec.underlying] ?? 0;
      raw.push({
        rank: 0,
        ticker: spec.underlying,
        company: spec.underlying,
        upsidePct: Math.round(upsidePct * 10) / 10,
        strike: spec.strike,
        limitPrice: optionLimitPrice,
        annYield: trade.annualizedYieldPct,
        // Signed per-contract premium/cost so buy actions display as negative cash flow.
        premiumPerContract: Math.round((isSell ? 1 : -1) * execPrice * 100),
        delta: quote?.delta ?? null,
        gamma: quote?.gamma ?? null,
        theta: quote?.theta ?? null,
        vega: quote?.vega ?? null,
        ivPct: quote?.ivPct ?? null,
        openInterest: quote?.openInterest ?? null,
        totalVolume: quote?.totalVolume ?? null,
        trade,
      });
    }

    let ranked = raw;
    let message: string | null = null;
    if (totalTruncated > 0) {
      message = `Some rows had more than ${MAX_OPTIONS_PER_ROW} strikes in band; kept the ${MAX_OPTIONS_PER_ROW} closest to your OTM target (${totalTruncated} omitted).`;
    }
    /**
     * Buy-to-open / long premium: annYield alone is ~linear in premium % for one name.
     * Blend in Schwab quote fields — liquidity, delta & gamma per premium dollar, theta bleed, extreme IV.
     */
    const longPremiumScoreAdjust = (r: RankedResult): number => {
      let adj = 0;
      const mid = r.limitPrice;
      const bid = r.trade.currentBid;
      const ask = r.trade.currentAsk;
      if (bid > 0 && ask > 0 && mid > 0) {
        const spreadPct = ((ask - bid) / mid) * 100;
        adj -= Math.min(14, spreadPct * 0.4);
      }
      const prem = Math.max(mid, 0.05);
      if (r.delta != null) {
        adj += Math.min(20, (Math.abs(r.delta) / prem) * 7);
      }
      if (r.gamma != null) {
        adj += Math.min(12, Math.sqrt(Math.abs(r.gamma) / prem) * 5);
      }
      if (r.theta != null) {
        adj -= Math.min(10, (Math.abs(r.theta) / prem) * 1.5);
      }
      if (r.ivPct != null && r.ivPct > 120) {
        adj -= Math.min(8, (r.ivPct - 120) * 0.06);
      }
      const oi = r.openInterest ?? 0;
      const vol = r.totalVolume ?? 0;
      if (oi >= 2000) adj += 1.5;
      else if (oi >= 500) adj += 0.75;
      if (vol >= 500) adj += 1;
      else if (vol >= 100) adj += 0.5;
      return adj;
    };

    const score = (r: RankedResult) => {
      const isSell = r.trade.optionSide.includes("SELL");
      const isPut = r.trade.optionSide.startsWith("PUT");

      // Directional momentum: flip sign for trades that benefit from downside moves.
      // Short put / long call → upside is good. Short call / long put → downside is good.
      const benefitsFromUpside = (isPut && isSell) || (!isPut && !isSell);
      const directedUpside = benefitsFromUpside ? r.upsidePct : -r.upsidePct;
      // Cap at ±50 so an extreme single-month outlier can't dominate the ranking.
      const cappedUpside = Math.max(-50, Math.min(50, directedUpside));

      // Base: 50% yield (primary) + 50% directional momentum (secondary context)
      const base = r.annYield * 0.5 + (cappedUpside + 50) * 0.5;

      if (!isSell) {
        return base + longPremiumScoreAdjust(r);
      }

      // Risk adjustment for short options — rewards high PoP, penalises near/in-the-money.
      if (isSell && r.delta != null) {
        // PoP = (1 - |delta|) × 100.  Neutral at 70%; above = reward, below = penalise.
        const pop = (1 - Math.abs(r.delta)) * 100;
        return base + (pop - 70) * 0.4;
      }

      // Fallback OTM penalty tiers used when Schwab did not return a delta value.
      if (isSell && r.trade.currentPrice > 0) {
        const otmPct = isPut
          ? ((r.trade.currentPrice - r.strike) / r.trade.currentPrice) * 100
          : ((r.strike - r.trade.currentPrice) / r.trade.currentPrice) * 100;
        if (otmPct < 0) return base - (40 + Math.abs(otmPct) * 4);
        if (otmPct < 2) return base - (22 - otmPct * 4);
        if (otmPct < 5) return base - (14 - (otmPct - 2) * 2);
        if (otmPct < 8) return base - (8 - (otmPct - 5));
      }

      return base;
    };
    ranked.sort((a, b) => score(b) - score(a));
    ranked.forEach((r, i) => {
      r.rank = i + 1;
    });

    res.status(200).json({ results: ranked, message });
  } catch (err) {
    console.error("schwab-option-optimizer error", err);
    res.status(500).json({
      error: "Unexpected error running optimizer",
      results: [],
      message: "Optimizer failed. Check connection and try again.",
    });
  }
}
