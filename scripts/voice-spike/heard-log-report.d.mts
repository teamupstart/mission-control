import type { HeardLogEntry, HeardNameMatch } from "../../src/shared/voice-heard-log.ts";
import type { HeardEntry } from "../../src/shared/voice-routing.ts";

export type ReportEntry = HeardEntry & Partial<Pick<HeardLogEntry, "mode" | "closest">>;

export interface HeardLogReport {
  total: number;
  roster: string[];
  byOutcome: { value: string; count: number }[];
  byRule: { value: string; count: number }[];
  byMode: { value: string; count: number }[];
  dropped: number;
  droppedWithName: number;
  share: number;
  utterances: {
    id: string; time: number; mode: HeardLogEntry["mode"]; rule: string; text: string;
    name: string; position: number; match: HeardNameMatch["match"]; prefix: string;
  }[];
  prefixes: { prefix: string; position: number; count: number; names: string[] }[];
}

export function entriesFromJson(value: unknown): ReportEntry[];
export function readLogDatabase(path: string, since?: number, now?: number): HeardLogEntry[];
export function buildReport(entries: readonly ReportEntry[], options?: { names?: readonly string[] }): HeardLogReport;
export function formatReport(report: HeardLogReport): string;
export function main(argv?: readonly string[]): string;
