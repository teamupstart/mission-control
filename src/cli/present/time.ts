/**
 * "2m ago": how long before `now` something happened, in the largest whole unit. Under ten
 * seconds reads "just now"; a time in the future (clock skew) reads the same, never negative.
 */
export function relativeTime(then: number, now: number): string {
  const seconds = Math.floor(Math.max(0, now - then) / 1000);
  if (seconds < 10) return "just now";
  if (seconds < 60) return seconds + "s ago";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return minutes + "m ago";
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return hours + "h ago";
  const days = Math.floor(hours / 24);
  if (days < 365) return days + "d ago";
  return Math.floor(days / 365) + "y ago";
}

/** A local date and time for a wide column, such as `2026-12-13 23:02`. */
export function clockTime(epochMs: number): string {
  const d = new Date(epochMs);
  const two = (n: number): string => String(n).padStart(2, "0");
  return d.getFullYear() + "-" + two(d.getMonth() + 1) + "-" + two(d.getDate()) + " " + two(d.getHours()) + ":" + two(d.getMinutes());
}
