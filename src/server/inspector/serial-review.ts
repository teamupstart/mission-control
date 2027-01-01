// Both Inspectors stream content in order and combine at most four children per
// level. A singleton tail passes through unchanged. Never accept a partial tree.
const fanIn = 4;
export async function reduceInspectorReview<T>(
  stream: AsyncIterable<T>, count: number, combine: (group: T[], final: boolean) => Promise<T>,
): Promise<T> {
  async function* synthesize(children: AsyncIterable<T>, final: boolean) {
    let group: T[] = [];
    for await (const child of children) {
      group.push(child);
      if (group.length === fanIn) {
        yield await combine(group, final);
        group = [];
      }
    }
    if (group.length === 1) yield group[0]!;
    else if (group.length) yield await combine(group, final);
  }
  const source = stream;
  const expected = count;
  async function* checked() {
    let seen = 0;
    for await (const child of source) {
      seen++;
      yield child;
    }
    if (!seen || seen !== expected) throw new Error("Incomplete Inspector review");
  }
  stream = checked();
  for (; count > 1; count = Math.ceil(count / fanIn)) stream = synthesize(stream, count <= fanIn);
  let root: T | undefined;
  for await (const node of stream) root = node;
  if (root === undefined) throw new Error("Missing Inspector synthesis");
  return root;
}

export function mergeInspectorFindings<T>(children: { findings: T[] }[], findings: T[]): T[] {
  return [...children.flatMap(child => child.findings), ...findings];
}

export const DEFAULT_SERIAL_WINDOW = 128_000;

// Only project the provider copy. The unit digest and replay use the full
// child records, including the call IDs nested in inherited resolutions.
export function inspectorPromptJson(value: unknown) {
  return JSON.stringify(value, (key, field) => key === "call" || key === "receipt" ? undefined : field)
    .replaceAll("<", "\\u003c");
}

// A whole edit may fit the patch budget but exceed the rendered assignment
// budget. Search only within one edit, and never split a UTF-8 character.
export function fittingEnd(bytes: Buffer, start: number, upper: number, fits: (to: number) => boolean) {
  let lo = start + 1, hi = upper, best = start;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    let cut = mid;
    while (cut > start && (bytes[cut]! & 0xc0) === 0x80) cut--;
    // A midpoint inside the first character says nothing about whether
    // that character fits. Its first legal end is still to the right.
    if (cut === start) {
      lo = mid + 1;
      continue;
    }
    if (fits(cut)) {
      best = cut;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  const newline = bytes.subarray(start, best).lastIndexOf(10);
  return newline < 0 ? best : start + newline + 1;
}
