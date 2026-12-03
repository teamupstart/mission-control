import assert from "node:assert/strict";
import { openDb } from "../../src/server/db.ts";
import { refreshFleetLedger } from "../../src/server/fleet-ledger-reader.ts";

/** These fixtures have at most one outstanding attribution and exercise the synchronous snapshot path. */
export function fleetSessionFigures(dayStart: number, hourStart: number) {
  const figures = refreshFleetLedger(openDb(), dayStart, hourStart);
  assert.ok(!(figures instanceof Promise));
  const { estimatedCostToday, estimatedBurnPerHour, tokensToday } = figures;
  return { estimatedCostToday, estimatedBurnPerHour, tokensToday };
}
