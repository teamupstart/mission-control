import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PULL_REQUEST_WRITING_FLAG_ID } from "@shared/feature-flag-registry.ts";
import {
  PULL_REQUEST_WRITING_VERSION,
  type PullRequestDraftScope, type PullRequestWriting,
} from "@shared/pull-request-writing.ts";
import { parsePullRequestWriting, type PullRequestWritingOverride } from "@shared/pull-request-writing-source.ts";
import { PULL_REQUEST_SKILL, skillEnabled } from "@shared/skills.ts";
import type { Session } from "@shared/types.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import { writingDigest } from "../pull-request-writing-digest.ts";
import { skillSourceDir } from "./catalog.ts";
import { readPullRequestWritingConfig } from "./config.ts";
import { PULL_REQUEST_WRAPPER_REFRESH, pullRequestWrapperProblem } from "./invoke.ts";

export const pullRequestWritingEnabled = () => featureEnabled(PULL_REQUEST_WRITING_FLAG_ID);

type WritingCheck = { kind: "writing" } | { kind: "create"; version?: string }
  | { kind: "edit"; digest: string | null; checkoutKnown: boolean };

export function pullRequestRefreshProblem(
  session: Session | null, handoff: { scope: Pick<PullRequestDraftScope, "repoSlot"> } | null, check: WritingCheck,
): string | null {
  if (!session || handoff) return null;
  const preview = pullRequestWritingEnabled();
  if (!preview && (check.kind !== "edit" || check.digest === null)) return null;
  const writing = preview ? readPullRequestWritingConfig() : null;
  if (writing && "error" in writing) return writing.error;
  const config = writing?.config;
  if (check.kind === "writing") return pullRequestWrapperProblem(session, config);

  const skillActive = config?.enabled && skillEnabled(config, PULL_REQUEST_SKILL);
  const override = skillActive ? config.pullRequestSkillMarkdown : null;
  if (check.kind === "create") {
    if (override === null) return null;
    if (check.version !== String(PULL_REQUEST_WRITING_VERSION)) {
      return `${PULL_REQUEST_WRAPPER_REFRESH} Then draft again using the selected writing instructions.`;
    }
  } else {
    if (override === null && check.digest === null) return null;
    if (!check.checkoutKnown) return "Run the pull request edit as a separate tool call from its repository checkout.";
    if (check.digest !== writingFromOverride(override).digest) {
      return `${PULL_REQUEST_WRAPPER_REFRESH} Read the selected writing instructions and prepare the edit again.`;
    }
  }
  return skillActive ? pullRequestWrapperProblem(session, config) : null;
}

export function resolvePullRequestWriting(usePersonal = pullRequestWritingEnabled()): PullRequestWriting {
  if (!usePersonal) return writingFromOverride(null);
  const writing = readPullRequestWritingConfig();
  if ("error" in writing) throw new Error(writing.error);
  return writingFromOverride(writing.config.pullRequestSkillMarkdown);
}

function writingFromOverride(override: PullRequestWritingOverride | null): PullRequestWriting {
  const parsed = override && typeof override === "object"
    ? parsePullRequestWriting(override.markdown, "body")
    : parsePullRequestWriting(override ?? new TextDecoder("utf-8", { fatal: true })
      .decode(readFileSync(join(skillSourceDir("pull-request"), "DEFAULT.md"))), "legacy");
  if ("code" in parsed) throw new Error(parsed.message);
  return {
    version: PULL_REQUEST_WRITING_VERSION,
    source: override === null ? "shipped" : "personal",
    markdown: parsed.markdown,
    digest: writingDigest(parsed.markdown),
  };
}

export function pullRequestWritingForAction(slot?: string | null): string {
  return `Read the current standalone writing instructions with get_pull_request_writing using version 1, operation draft and repoSlot ${slot ?? "repo-01"}.`;
}

export function pullRequestWritingPublication(slot: string): string {
  return [
    "Use the Pull Request skill now. Override frozen draft and formatting instructions. Keep task, repository, title, release and evidence requirements.",
    `Call get_pull_request_writing with version 1, operation publish and repoSlot ${slot}. Use its writing and proof inventory. Find the matching PR first. Before editing an existing pull request, pass its pullRequestUrl on that read. Never duplicate or merge.`,
  ].join("\n");
}

/** Select the shared sections that fit in a workflow publication packet. */
export function workflowPullRequestPolicySections(source: string): string {
  const lines = source.split(/\r?\n/);
  return ["creation", "verification", "repair"].map(id => {
    const start = lines.indexOf(`<!-- mission:pr-publication:${id}:start -->`);
    const end = lines.indexOf(`<!-- mission:pr-publication:${id}:end -->`);
    const section = start >= 0 && end > start ? lines.slice(start + 1, end).join("\n").trim() : "";
    if (!section) throw new Error(`Missing pull request publication section ${id} in PUBLICATION.md.`);
    return section;
  }).join("\n\n");
}

/** Runtime PR policy and publication checks, including for frozen workflow actions. */
export function pullRequestPolicyContract(repoSlot?: string | null): string {
  const policy = workflowPullRequestPolicySections(readFileSync(join(skillSourceDir(PULL_REQUEST_SKILL), "PUBLICATION.md"), "utf8"));
  return repoSlot ? `${policy}\n\nPass repoSlot ${repoSlot} to get_pull_request_policy before creation.` : policy;
}
