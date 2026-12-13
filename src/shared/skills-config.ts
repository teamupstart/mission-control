import { z } from "zod";
import { PullRequestWritingOverrideSchema } from "./pull-request-writing-source.ts";
import { GRILL_FIRST_TASK_KINDS, type GrillFirstTaskKind } from "./task.ts";
import { boundedRecord, partialPatch } from "./zod-shapes.ts";

/** Skill rows one config may name: the catalog is a few hundred at most. */
export const SKILLS_CONFIG_MAX_ENTRIES = 5_000;

/**
 * Which catalog skills are symlinked into `~/.claude/skills`, and how far the sessions
 * have been told about it. Same partial-patch shape as ForemanConfig, over the same
 * `app_config` KV, so a new key needs no migration.
 *
 * An absent Skills record is initialized by the daemon with both switches on.
 * Schema defaults retain the meaning of sparse records saved by older builds.
 */
export const SkillsConfigSchema = z.object({
  /** Shared by direct skill invocations and workflow PR phases. */
  alwaysDraftPr: z.boolean().default(false),
  pullRequestSkillMarkdown: PullRequestWritingOverrideSchema.nullable().default(null),
  /** Pinned by new managed plans; rendered previews are retained regardless. */
  commitPlanHtml: z.boolean().default(false),
  planStorage: z.enum(["repository", "local"]).default("repository"),
  /**
   * Grill me first: the kinds whose new tasks start with it on, from Settings -> Tasks. Empty,
   * so every kind starts off. Pinned on each task at creation and overridable per dispatch.
   * On, the session runs the Grill session action before its work; off, the task is exactly
   * the task it always was. Bounded by the kinds that offer it: each appears at most once.
   */
  grillFirstKinds: z.array(z.enum(GRILL_FIRST_TASK_KINDS as unknown as [GrillFirstTaskKind, ...GrillFirstTaskKind[]]))
    .max(GRILL_FIRST_TASK_KINDS.length)
    .default([]),
  /** Master switch. Off symlinks NOTHING, whatever `skills` says. */
  enabled: z.boolean().default(false),
  /** Missing row overrides use this policy. Legacy stored rows default to off. */
  defaultSkillEnabled: z.boolean().default(false),
  /**
   * "Also install for sessions Mission Control didn't start". Under the `session-scoped-skills`
   * preview, each session Mission Control launches gets its own skill folder, and the global
   * skills folders get our links only while this is on. Ignored while that preview is off, when
   * the links are written as they always were. One switch for every harness; off by default.
   */
  globalInstall: z.boolean().default(false),
  /** Catalog id -> enabled. Ids absent from the catalog are ignored, not an error. */
  skills: boundedRecord(z.string(), z.boolean(), SKILLS_CONFIG_MAX_ENTRIES).default({}),
  /**
   * The reload watermark - the whole coalescing story, and a WATERMARK, NOT A QUEUE.
   *
   * A session never needs more than one reload to become current no matter how many
   * skills were flipped: `/reload-skills` re-reads the directory, so one reload reads
   * whatever is there NOW. Flip five skills in ten seconds and this lands at 5; a
   * session that reloads once is done. A queue would have typed five commands into
   * every pane.
   *
   * Bumped ONLY when the reconciler actually changed the symlink set - never on any
   * config write. Bumping it on an unrelated write would reload every session, and
   * each reload writes a command and its response into a session's context.
   */
  generation: z.number().int().default(0),
  /**
   * When `generation` last moved (epoch ms). Not decoration: it is what stops a
   * session that booted AFTER the change from being told to pick it up.
   *
   * Claude scans `~/.claude/skills` at startup, so a session whose process started
   * once the symlink was already on disk loaded the current set by construction and
   * has nothing to reload. Without this, every newly discovered session - forever -
   * would have an unsolicited `/reload-skills` typed into it the first time it went
   * idle, because it has no ack row and `0 < generation`.
   */
  generationAt: z.number().int().default(0),
});
export type SkillsConfig = z.infer<typeof SkillsConfigSchema>;

/** Partial update of the skills config from the dashboard. */
export const SkillsConfigPatchSchema = partialPatch(
  SkillsConfigSchema.pick({ enabled: true, skills: true, commitPlanHtml: true, planStorage: true, grillFirstKinds: true, alwaysDraftPr: true, globalInstall: true }),
)
  .refine((o) => Object.keys(o).length > 0, { message: "empty config update" });
export type SkillsConfigPatch = z.infer<typeof SkillsConfigPatchSchema>;
