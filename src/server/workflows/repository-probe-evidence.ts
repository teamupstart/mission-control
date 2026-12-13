import { createHash } from "node:crypto";
import { RepositoryProbeEvidenceSchema, WorkflowContextSnapshotSchema } from "@shared/protocol.ts";
import type { WorkflowContextSnapshot } from "@shared/workflow.ts";

type Evidence = WorkflowContextSnapshot["evidence"];
export type RepositoryProbeEvidence = Pick<Evidence,
  "headSha" | "headOid" | "diffFingerprint" | "contentTreeOid" | "stagedImageGeneration"> & {
  workingTreeStatusDigest: string;
  publication?: Pick<NonNullable<Evidence["publication"]>, "version" | "localArtifacts">;
};

export function readRepositoryProbeEvidence(raw: unknown): RepositoryProbeEvidence | null {
  if (typeof raw !== "string") return null;
  try {
    const parsed = RepositoryProbeEvidenceSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

export function workingTreeStatusDigest(status: readonly string[]): string {
  return createHash("sha256").update(JSON.stringify(status)).digest("hex");
}

export function repositoryProbeEvidence(context: unknown): RepositoryProbeEvidence | null {
  const parsed = WorkflowContextSnapshotSchema.safeParse(context);
  if (!parsed.success) return null;
  const { headSha, headOid, workingTreeStatus, diffFingerprint, contentTreeOid, stagedImageGeneration, publication } = parsed.data.evidence;
  return { headSha, headOid, workingTreeStatusDigest: workingTreeStatusDigest(workingTreeStatus), diffFingerprint, contentTreeOid, stagedImageGeneration,
    publication: publication && { version: publication.version, localArtifacts: publication.localArtifacts } };
}
