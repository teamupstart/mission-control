/** Phase 2 timings scaled together for accelerated daemon fixtures. Full checks keep their own schedule. */
export function storagePacing(value?: string) {
  const parsed = Number(value);
  const divisor = Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 1;
  return {
    rotationMs: Math.max(1, 60_000 / divisor),
    dirtyTickMs: Math.max(100, 1000 / divisor),
    deadlineMs: 180_000 / divisor,
    liveMaxIntervalMs: 3600_000 / divisor,
    quietMs: 30_000 / divisor,
    maxDirtyWaitMs: 120_000 / divisor,
    minimumIntervalMs: 120_000 / divisor,
    nearLimitIntervalMs: 240_000 / divisor,
    maxIntervalMs: 900_000 / divisor,
    warningClearMs: 300_000 / divisor,
    cooldown(walkMs: number) {
      const rest = Math.max(1000, 9 * walkMs);
      return {changeMs: rest / divisor, lifecycleMs: Math.min(rest, 10_000) / divisor};
    },
  };
}

export type StoragePacing = ReturnType<typeof storagePacing>;
export const defaultStoragePacing = storagePacing();
