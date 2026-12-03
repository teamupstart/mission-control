// SQLite stores timestamps as signed 64-bit integers. These shifts are persisted
// in the bucket tables, so changing the step requires rebuilding their contents.
export const bucketStepBits = 8;
export const bucketShifts = Array.from({ length: Math.ceil(64 / bucketStepBits) }, (_, i) => i * bucketStepBits);
