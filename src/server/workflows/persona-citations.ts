import type { WorkflowContextSnapshot } from "@shared/workflow.ts";

// Both the prompt and verdict parser use this index over the frozen manifest order.
// Reserve canonical IDs before assigning labels so old reviews can still cite them verbatim.
function indexCitations(ids: Iterable<string>, prefix: string, delivered?: ReadonlySet<string>) {
  const reserved = new Set<string>();
  const duplicates = new Set<string>();
  for (const id of ids) {
    if (reserved.has(id)) duplicates.add(id);
    reserved.add(id);
  }
  const labels = new Map<string, string>();
  const paths = new Map<string, string>();
  let next = 1;
  for (const id of reserved) {
    if (duplicates.has(id)) continue;
    let label: string;
    do {
      label = prefix + next++;
    } while (reserved.has(label));
    if (delivered && !delivered.has(id)) continue;
    labels.set(id, label);
    paths.set(label, id);
    paths.set(id, id);
  }
  return { labels, paths };
}

export function personaCitations(
  images: Iterable<string> = [],
  artifacts: Iterable<string> = [],
  deliveredImageIds?: ReadonlySet<string>,
  retainedArtifactIds?: ReadonlySet<string>,
) {
  return {
    image: indexCitations(images, "I", deliveredImageIds),
    artifact: indexCitations(artifacts, "A", retainedArtifactIds),
  };
}

export type PersonaCitations = ReturnType<typeof personaCitations>;

/** Diagnose a pre-label reply with its original lookup. The retry advertises today's frozen labels. */
export function canonicalOnlyCitations(citations: PersonaCitations): PersonaCitations {
  function canonicalOnly({ labels }: PersonaCitations["artifact"]) {
    return { labels, paths: new Map(Array.from(labels.keys(), id => [id, id])) };
  }
  return { artifact: canonicalOnly(citations.artifact), image: canonicalOnly(citations.image) };
}

export function frozenPersonaCitations(evidence: Pick<WorkflowContextSnapshot["evidence"], "images" | "artifacts">, deliveredImages?: ReadonlySet<string>) {
  return personaCitations(
    evidence.images?.map(image => image.id),
    evidence.artifacts?.map(artifact => artifact.id),
    deliveredImages,
    new Set(evidence.artifacts?.filter(item => item.availability === "retained").map(item => item.id)),
  );
}

/** Reuse a matching frozen context, or restore its ordered rows from the original submission. */
export function restorePersonaManifest<T extends { id: string }>(
  ids: readonly string[] | undefined, captured: T[], retained: () => T[] = () => captured,
): T[] {
  if (!ids || (ids.length === captured.length && ids.every((id, i) => id === captured[i]?.id))) return captured;
  const rows = new Map(retained().map(item => [item.id, item]));
  return ids.map(id => {
    const row = rows.get(id);
    if (!row) throw new Error(`Frozen Persona evidence ${id} is unavailable`);
    return row;
  });
}
