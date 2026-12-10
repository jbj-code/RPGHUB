// moneyness.ts
// OTM-oriented moneyness: <100% is always OTM, >100% is ITM, for puts and calls.

export type MoneynessKind = "OTM" | "ITM" | "ATM";

/** Put = strike ÷ spot; call = spot ÷ strike. 100% is ATM. */
export function otmOrientedMoneynessPct(strike: number, spot: number, isPut: boolean): number {
  if (!Number.isFinite(strike) || !Number.isFinite(spot) || strike <= 0 || spot <= 0) {
    return Number.NaN;
  }
  const ratio = isPut ? strike / spot : spot / strike;
  return Math.round(ratio * 10000) / 100;
}

export function moneynessKind(pct: number): MoneynessKind | null {
  if (!Number.isFinite(pct)) return null;
  if (pct < 100) return "OTM";
  if (pct > 100) return "ITM";
  return "ATM";
}
