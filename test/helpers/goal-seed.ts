import type { Registry } from "../../src/server/registry.ts";

type GoalPatch = Parameters<Registry["applyIntentChange"]>[1]["patch"];

/**
 * Seed a fixture Goal, objective included. Every objective change goes through the one intent
 * writer and is logged (`Registry.applyIntentChange`); `upsertGoal` refuses one. A fixture seed is
 * logged as the conversation's opening, by the daemon.
 */
export function seedGoal(registry: Registry, id: string, patch: GoalPatch, now = Date.now()) {
  return registry.applyIntentChange(id, { patch, origin: "opening", actor: "daemon" }, now);
}
