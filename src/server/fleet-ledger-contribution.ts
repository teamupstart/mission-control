export const sessionAmountFields = ["entries", "cost", "unknown", "tokens"] as const;

// Quantize each priced ledger row once. Applying and reversing a bucket delta
// then uses integer arithmetic all the way to the fleet read boundary.
export const NANODOLLARS_PER_USD = 1_000_000_000;

const tokenColumns = ["input", "output", "cache_read", "cache_write"];

// The delta triggers must also fire on edits to any column used by the contribution.
export const fleetContributionColumns = ["cost_usd", "cost_known", ...tokenColumns];

export function fleetRowContribution(row: string = "usage_ledger") {
  return {
    entries: "1",
    cost: `CAST(ROUND(${row}.cost_usd * ${row}.cost_known * ${NANODOLLARS_PER_USD}) AS INTEGER)`,
    unknown: `(${row}.cost_known = 0)`,
    tokens: `(${tokenColumns.map(column => `${row}.${column}`).join(" + ")})`,
  };
}

export function signedFleetAmounts(row: string, sign: number): string {
  const amounts = fleetRowContribution(row);
  return sessionAmountFields.map(field => `${sign} * ${amounts[field]}`).join(", ");
}
