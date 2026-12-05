import { lstat, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { storageUnitKey, isUnitContainer } from "./storage-unit-key.ts";

import type { Stats } from "node:fs";
import type { ChangeEstimate, ChangeReport } from "./storage-watch.ts";

type Delta = Omit<ChangeEstimate, "growthBytes"> & {net: number};
interface ObservedUnit {
  totals: Delta;
  known: Map<string, {ino: number; dir: boolean; bytes: number}>;
  directories: Set<string>;
  history: Array<{at: number; delta: Delta}>;
  repost?: boolean;
}

export function storageWatchEvents(root: string, now = Date.now) {
  const units = new Map<string, ObservedUnit>();
  const database = new Set(["harness.db", "harness.db-shm", "harness.db-wal"]);
  const empty = () => ({events: 0, net: 0, unbasedBytes: 0, unbased: false, burst: false, unsized: false});
  const pending = new Map<string, {events: number; paths: Set<string>; overlap?: boolean}>();
  const containers = new Set<string>();
  const loose = new Set<string>();
  const containerEntries = new Set<string>();

  const freshUnit = (): ObservedUnit => ({totals: empty(), known: new Map(), directories: new Set(), history: []});

  function event(name: string | null) {
    if (!name || database.has(name)) return;
    const key = storageUnitKey([root], join(root, name));
    if (!key) return;
    if (isUnitContainer(key)) {
      if (key.includes("/")) containerEntries.add(key);
      return;
    }
    let unit = units.get(key);
    if (!unit) {
      unit = freshUnit();
      units.set(key, unit);
    }
    const batch = pending.get(key) ?? {events: 0, paths: new Set<string>()};
    pending.set(key, batch);
    batch.events++;
    if (batch.events < 1000 && !unit.totals.burst) batch.paths.add(name);
  }

  function inspect(unit: ObservedUnit, path: string, stat: Stats | undefined, delta: Delta) {
    const previous = unit.known.get(path);
    if ((!stat && !previous) || (previous?.dir && (!stat?.isDirectory() || previous.ino !== stat.ino))) {
      for (const child of unit.known.keys()) {
        if (child.startsWith(path + "/")) unit.known.delete(child);
      }
      delta.unbased = true;
    }
    if (!stat) {
      if (previous && !previous.dir) delta.net -= previous.bytes;
      else delta.unbased = true;
      unit.known.delete(path);
      return;
    }
    if (stat.isDirectory()) {
      if (!previous?.dir || previous.ino !== stat.ino) unit.directories.add(path);
    } else {
      if (previous && !previous.dir) delta.net += stat.blocks * 512 - previous.bytes;
      else {
        delta.unbased = true;
        delta.unbasedBytes += stat.blocks * 512;
      }
    }
    if (previous || unit.known.size < 1000) unit.known.set(path, {ino: stat.ino, dir: stat.isDirectory(), bytes: stat.blocks * 512});
  }

  function add(total: Delta, delta: Delta) {
    for (const key of ["events", "net", "unbasedBytes"] as const) total[key] += delta[key];
    for (const key of ["burst", "unsized", "unbased"] as const) total[key] ||= delta[key];
  }

  async function post() {
    const batches = new Map(pending);
    pending.clear();
    for (const key of containerEntries) {
      containerEntries.delete(key);
      const stat = await lstat(join(root, key)).catch(() => null);
      if (stat && !stat.isDirectory() || !stat && loose.has(key)) containers.add(dirname(key));
      if (stat && !stat.isDirectory()) loose.add(key);
      else loose.delete(key);
    }
    const reports: ChangeReport["units"] = [];
    const sampled: Array<[ObservedUnit, Delta]> = [];
    for (const [key, unit] of units) {
      const batch = batches.get(key);
      if (!batch && !unit.directories.size && !unit.repost) continue;
      unit.repost = false;
      const delta = empty();
      delta.events = batch?.events ?? 0;
      delta.burst = unit.totals.events + delta.events >= 1000;
      if (delta.burst) {
        unit.directories.clear();
        unit.known.clear();
      } else {
        for (const dir of unit.directories) {
          const names = await readdir(join(root, dir)).catch(() => null);
          if (!names || names.some(name => !unit.known.has(join(dir, name)) && !batch?.paths.has(join(dir, name)))) delta.unsized = true;
        }
        unit.directories.clear();
        for (const path of batch?.paths ?? []) {
          let stat;
          try { stat = await lstat(join(root, path)); }
          catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") { delta.unbased = true; unit.known.delete(path); continue; }
          }
          if (path === key && key.includes("/")) {
            if (stat && !stat.isDirectory() || !stat && loose.has(key)) {
              containers.add(dirname(key));
              if (stat) loose.add(key);
              else loose.delete(key);
              if (batch?.paths.size === 1) delta.events = 0;
              continue;
            }
            loose.delete(key);
          }
          inspect(unit, path, stat, delta);
        }
      }
      if (batch?.overlap) {
        delta.unbasedBytes += Math.max(0, delta.net);
        delta.net = 0;
        delta.unbased = true;
      }
      if (delta.unsized && !unit.totals.events && !delta.events) delta.events = 1;
      if (delta.events || delta.unsized) {
        add(unit.totals, delta);
        sampled.push([unit, delta]);
      }
      const {net, ...report} = unit.totals;
      if (report.events || report.unsized) reports.push([key, {...report, growthBytes: Math.max(0, net)}]);
    }
    // Date the snapshot after the asynchronous reads. A measurement that
    // started during those reads can already include some of their changes.
    const postedAt = now();
    for (const [unit, delta] of sampled) {
      unit.history.push({at: postedAt, delta});
      // The full walk has a one-hour timeout.
      while ((unit.history[0]?.at ?? Infinity) < postedAt - 65 * 60_000) unit.history.shift();
    }
    const message: ChangeReport = {type: "events", postedAt, units: reports, containers: [...containers]};
    containers.clear();
    if (reports.length || message.containers.length) return message;
  }

  function walked({key, startedAt, reason}: {key: string; startedAt: number; reason: "raised" | "measured"}) {
    const unit = units.get(key);
    if (!unit) return;
    const later = unit.history.filter(batch => batch.at > startedAt);
    if (reason === "raised") {
      const laterNet = later.reduce((n, batch) => n + batch.delta.net, 0);
      unit.totals.net -= Math.max(0, unit.totals.net - laterNet);
      unit.repost = later.length > 0;
    } else if (reason === "measured") {
      unit.history = later;
      unit.totals = empty();
      for (const {delta} of later) {
        delta.unbasedBytes += Math.max(0, delta.net);
        delta.net = 0;
        delta.unbased = true;
        add(unit.totals, delta);
      }
      unit.repost = later.length > 0;
      // Paths awaiting their first stat can also overlap this measurement.
      const batch = pending.get(key);
      if (batch) batch.overlap = true;
    }
  }
  function removed(key: string) {
    // A replacement checkout may already have raised events in the next batch.
    // Keep that signal, but never carry a deleted checkout's baselines into it.
    if (pending.has(key)) units.set(key, freshUnit());
    else units.delete(key);
  }
  return {event, post, walked, removed};
}
