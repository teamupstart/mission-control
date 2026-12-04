export type StorageReason = "created" | "reset" | "released" | "removed";
export interface StorageUnitSink { touched(path: string, reason: StorageReason): void }
export function storageUnitTouched(path: string, reason: StorageReason, sink: StorageUnitSink | undefined) {
  try { sink?.touched(path, reason); }
  catch (error) { console.warn("[mission-control] storage bookkeeping failed", error); }
}
