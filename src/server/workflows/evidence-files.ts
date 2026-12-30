import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
} from "node:fs";
import type { LlmImageInput } from "@shared/llm.ts";
import { sniffRasterImageMimeType } from "@shared/images.ts";
import {
  WORKFLOW_IMAGE_LIMITS,
  WORKFLOW_TEXT_EVIDENCE_LIMITS,
  type WorkflowEvidenceImage,
} from "@shared/workflow.ts";
import { resolveCheckoutFile } from "../archives/checkout.ts";
import { isInside } from "../archives/paths.ts";
import { validateLlmImages } from "../llm/images.ts";
import { WorkflowImageEvidenceError } from "./evidence-error.ts";

// Safe reads of evidence files inside a checkout, shared by both workflow engines.

export interface InspectedImage {
  path: string;
  bytes: number;
  mimeType: WorkflowEvidenceImage["mimeType"];
  sha256: string;
  data: Buffer;
}

export interface InspectedTextArtifact {
  path: string;
  bytes: number;
  mimeType: "text/plain";
  sha256: string;
  content: string;
  /** The file was over the limit, so its middle was left out. Only with the `shorten` option. */
  shortened?: true;
}

// TextDecoder strips a leading BOM unless ignoreBOM is true. Evidence content must retain it
// so its encoded bytes still match the immutable source byte count and digest.
const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

// Darwin exposes this open(2) flag but Node does not currently publish it in fs.constants.
// Unlike O_NOFOLLOW, it rejects a symlink in any path component atomically with the open.
const DARWIN_O_NOFOLLOW_ANY = 0x20000000;

export function checkoutOpenFlags(checkoutRoot: string | undefined): number {
  const noFollow = checkoutRoot && process.platform === "darwin"
    ? DARWIN_O_NOFOLLOW_ANY
    : (constants.O_NOFOLLOW ?? 0);
  return constants.O_RDONLY | noFollow;
}

export function assertOpenedInsideCheckout(
  fd: number,
  path: string,
  checkoutRoot: string,
  kind: "image" | "artifact",
): void {
  const label = kind === "image" ? "Evidence image" : "Text evidence";
  if (!isInside(checkoutRoot, path)) {
    throw new WorkflowImageEvidenceError(`${kind}_path`, `${label} left its issued checkout`);
  }
  if (process.platform === "darwin") {
    // O_NOFOLLOW_ANY already made path resolution and the open one atomic operation.
    return;
  }
  if (process.platform === "linux") {
    let openedPath: string;
    try {
      openedPath = realpathSync(`/proc/self/fd/${fd}`);
    } catch {
      throw new WorkflowImageEvidenceError(
        `${kind}_path`,
        `${label} opened without a verifiable checkout target`,
      );
    }
    if (!isInside(checkoutRoot, openedPath)) {
      throw new WorkflowImageEvidenceError(
        `${kind}_path`,
        `${label} escaped its issued checkout while it was opened`,
      );
    }
    return;
  }
  throw new WorkflowImageEvidenceError(
    `${kind}_path`,
    `${label} cannot be opened safely on this platform`,
  );
}

/** The first and last parts of `content`, cut to `maxBytes` in total around a visible mark. */
export function shortenEvidenceText(head: Buffer, tail: Buffer, totalBytes: number, maxBytes: number): string {
  // Leave room for the mark, and never start or end inside a multi-byte character.
  const room = Math.max(0, maxBytes - 120);
  const headBytes = Math.floor(room / 4);
  const first = headBytes === 0 ? "" : trimmedUtf8(head.subarray(0, headBytes));
  const last = trimmedUtf8(tail.subarray(Math.max(0, tail.byteLength - (room - headBytes))));
  const left = totalBytes - Buffer.byteLength(first) - Buffer.byteLength(last);
  return `${first}\n[shortened: ${left} bytes left out here]\n${last}`;
}

/** Decode a slice of a UTF-8 file, dropping a character cut at either end. */
function trimmedUtf8(slice: Buffer): string {
  let start = 0;
  while (start < Math.min(3, slice.byteLength) && (slice[start]! & 0xc0) === 0x80) start++;
  for (let end = slice.byteLength; end >= Math.max(start, slice.byteLength - 3); end--) {
    try {
      return strictUtf8.decode(slice.subarray(start, end));
    } catch {
      // A character was cut at the end. Try one byte less.
    }
  }
  throw new WorkflowImageEvidenceError("artifact_encoding", "Text evidence must be valid UTF-8");
}

function shortenedText(fd: number, path: string, size: number): InspectedTextArtifact {
  const max = WORKFLOW_TEXT_EVIDENCE_LIMITS.maxBytesPerArtifact;
  const head = Buffer.alloc(max);
  const tail = Buffer.alloc(max);
  const headRead = readSync(fd, head, 0, max, 0);
  const tailRead = readSync(fd, tail, 0, max, Math.max(0, size - max));
  const content = shortenEvidenceText(head.subarray(0, headRead), tail.subarray(0, tailRead), size, max);
  const data = Buffer.from(content);
  return {
    path,
    bytes: data.byteLength,
    mimeType: "text/plain",
    sha256: createHash("sha256").update(data).digest("hex"),
    content,
    shortened: true,
  };
}

export function inspectOpenTextFile(path: string, expected?: {
  bytes: number;
  sha256: string;
}, checkoutRoot?: string, shorten = false): InspectedTextArtifact {
  let fd: number | null = null;
  try {
    if (lstatSync(path).isSymbolicLink()) {
      throw new WorkflowImageEvidenceError("artifact_symlink", "Text evidence cannot be a symbolic link");
    }
    fd = openSync(path, checkoutOpenFlags(checkoutRoot));
    const before = fstatSync(fd);
    if (!before.isFile()) {
      throw new WorkflowImageEvidenceError("artifact_not_file", "Text evidence is not an ordinary file");
    }
    if (checkoutRoot) assertOpenedInsideCheckout(fd, path, checkoutRoot, "artifact");
    if (shorten && before.size > WORKFLOW_TEXT_EVIDENCE_LIMITS.maxBytesPerArtifact) {
      return shortenedText(fd, path, before.size);
    }
    if (before.size <= 0 || before.size > WORKFLOW_TEXT_EVIDENCE_LIMITS.maxBytesPerArtifact) {
      throw new WorkflowImageEvidenceError(
        "artifact_size",
        `Text evidence must be between 1 and ${WORKFLOW_TEXT_EVIDENCE_LIMITS.maxBytesPerArtifact} bytes`,
      );
    }
    const data = readFileSync(fd);
    const after = fstatSync(fd);
    if (
      before.dev !== after.dev
      || before.ino !== after.ino
      || before.size !== after.size
      || before.mtimeMs !== after.mtimeMs
    ) {
      throw new WorkflowImageEvidenceError("artifact_changed", "Text evidence changed while it was read");
    }
    let content: string;
    try {
      content = strictUtf8.decode(data);
    } catch {
      throw new WorkflowImageEvidenceError("artifact_encoding", "Text evidence must be valid UTF-8");
    }
    const sha256 = createHash("sha256").update(data).digest("hex");
    if (expected && (expected.bytes !== data.byteLength || expected.sha256 !== sha256)) {
      throw new WorkflowImageEvidenceError(
        "artifact_changed",
        "Text evidence changed after it was staged; register it again",
      );
    }
    return { path, bytes: data.byteLength, mimeType: "text/plain", sha256, content };
  } catch (error) {
    if (error instanceof WorkflowImageEvidenceError) throw error;
    throw new WorkflowImageEvidenceError("artifact_unreadable", "Text evidence could not be opened safely");
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

export function inspectOpenFile(path: string, expected?: {
  bytes: number;
  mimeType: WorkflowEvidenceImage["mimeType"];
  sha256: string;
}, checkoutRoot?: string): InspectedImage {
  let fd: number | null = null;
  try {
    if (lstatSync(path).isSymbolicLink()) {
      throw new WorkflowImageEvidenceError("image_symlink", "Evidence images cannot be symbolic links");
    }
    fd = openSync(path, checkoutOpenFlags(checkoutRoot));
    const before = fstatSync(fd);
    if (!before.isFile()) {
      throw new WorkflowImageEvidenceError("image_not_file", "Evidence image is not an ordinary file");
    }
    if (checkoutRoot) assertOpenedInsideCheckout(fd, path, checkoutRoot, "image");
    if (before.size <= 0 || before.size > WORKFLOW_IMAGE_LIMITS.maxBytesPerImage) {
      throw new WorkflowImageEvidenceError(
        "image_size",
        `Evidence image must be between 1 and ${WORKFLOW_IMAGE_LIMITS.maxBytesPerImage} bytes`,
      );
    }
    const data = readFileSync(fd);
    const after = fstatSync(fd);
    if (
      before.dev !== after.dev
      || before.ino !== after.ino
      || before.size !== after.size
      || before.mtimeMs !== after.mtimeMs
    ) {
      throw new WorkflowImageEvidenceError("image_changed", "Evidence image changed while it was read");
    }
    const mimeType = sniffRasterImageMimeType(data);
    if (!mimeType) {
      throw new WorkflowImageEvidenceError("image_mime", "Evidence is not a supported raster image");
    }
    const sha256 = createHash("sha256").update(data).digest("hex");
    const descriptor: LlmImageInput = {
      id: "staging-validation",
      path,
      mimeType,
      bytes: data.byteLength,
      sha256,
    };
    // Phase 1 remains the final format authority, including the static-GIF rule.
    validateLlmImages([descriptor]);
    if (
      expected
      && (
        expected.bytes !== data.byteLength
        || expected.mimeType !== mimeType
        || expected.sha256 !== sha256
      )
    ) {
      throw new WorkflowImageEvidenceError(
        "image_changed",
        "Evidence image changed after it was staged; register it again",
      );
    }
    return { path, bytes: data.byteLength, mimeType, sha256, data };
  } catch (error) {
    if (error instanceof WorkflowImageEvidenceError) throw error;
    throw new WorkflowImageEvidenceError("image_unreadable", "Evidence image could not be opened safely");
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

export async function inspectCheckoutImage(root: string, locator: string): Promise<InspectedImage> {
  const resolved = await resolveCheckoutFile(root, locator);
  if (!resolved.ok) {
    throw new WorkflowImageEvidenceError("image_path", `Evidence path ${resolved.reason}`);
  }
  const inspected = inspectOpenFile(resolved.path, undefined, root);
  if (inspected.bytes !== resolved.bytes) {
    throw new WorkflowImageEvidenceError("image_changed", "Evidence image changed while it was resolved");
  }
  return inspected;
}

export interface InspectTextOptions {
  /** Keep the head and tail of a file over the size limit, with a visible mark, instead of refusing it. */
  shorten?: boolean;
}

export async function inspectCheckoutTextArtifact(
  root: string,
  locator: string,
  options: InspectTextOptions = {},
): Promise<InspectedTextArtifact> {
  const resolved = await resolveCheckoutFile(root, locator);
  if (!resolved.ok) {
    throw new WorkflowImageEvidenceError("artifact_path", `Text evidence path ${resolved.reason}`);
  }
  const inspected = inspectOpenTextFile(resolved.path, undefined, root, options.shorten);
  if (inspected.bytes !== resolved.bytes && !options.shorten) {
    throw new WorkflowImageEvidenceError("artifact_changed", "Text evidence changed while it was resolved");
  }
  return inspected;
}
