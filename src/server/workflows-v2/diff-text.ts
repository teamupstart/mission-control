/** One changed file, with its part of the patch. */
export interface FilePatch { path: string; text: string }

/**
 * Cut a Git patch into its files. `files` are the names Git reported for the same comparison, in
 * the same order. A section whose name can't be told for certain is returned under no name.
 */
export function splitPatch(patch: string, files: ReadonlyArray<{ path: string; oldPath?: string | null }>): {
  files: FilePatch[]; unnamed: number;
} {
  const sections = patch === "" ? [] : patch.split(/^(?=diff --git )/m);
  const out: FilePatch[] = [];
  if (sections.length === files.length) {
    sections.forEach((text, index) => out.push({ path: files[index]!.path, text }));
    return { files: out, unnamed: 0 };
  }
  // A file that became a link is two sections and one name, so the counts can differ.
  const byHeader = new Map(files.map((file) => [`diff --git a/${file.oldPath ?? file.path} b/${file.path}`, file.path]));
  let unnamed = 0;
  for (const text of sections) {
    const path = byHeader.get(text.slice(0, Math.max(0, text.indexOf("\n"))));
    if (path === undefined) unnamed += 1;
    else out.push({ path, text });
  }
  return { files: out, unnamed };
}
