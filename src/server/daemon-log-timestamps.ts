/**
 * Side-effect module: timestamps the daemon's stdout and stderr (`log-timestamps.ts`).
 *
 * Imported FIRST by `index.ts`. ES modules evaluate their imports in order, so placing it there
 * stamps every line written while the rest of the daemon's module graph loads.
 */
import { installLogTimestamps } from "./log-timestamps.ts";

installLogTimestamps();
