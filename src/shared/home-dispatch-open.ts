import { z } from "zod";

/**
 * Wire contract of `GET /dispatch/open-targets`, the read behind `mctl open`: every session, task
 * and resident profile a person can ask Mission Control to show. The daemon builds the list, so
 * the CLI keeps no copy of what counts as a session, a backlog task or a profile. It also owns
 * the dashboard addresses `mctl open` links to, because the dashboard's router reads the same
 * strings. Browser safe: no `node:` imports. A later change only adds optional fields.
 */

/** The kinds `mctl open` resolves over, in the order a name is looked up and a picker lists them. */
export const OPEN_TARGET_KINDS = ["session", "task", "profile", "stream"] as const;
export type OpenTargetKind = (typeof OPEN_TARGET_KINDS)[number];

/** One item that can be opened. Optional fields are absent, never null, when not known. */
export const OpenTargetSchema = z.object({
  kind: z.enum(OPEN_TARGET_KINDS),
  /** The session id, the task id or the resident profile id. */
  id: z.string().min(1),
  /** What a person reads: a session's call sign or name, a task's title, a profile's name. */
  name: z.string().min(1),
  /** Every other name the item answers to (a session's own name, a task's call sign). */
  aliases: z.array(z.string().min(1)).optional(),
  /** The task a session works for, so a task id still finds its session. */
  taskId: z.string().min(1).optional(),
  /** What tells similar items apart: a session's state and provider, a task's status. */
  detail: z.string().optional(),
  /** True while the item holds an open attention-inbox item. */
  needsYou: z.boolean().optional(),
});
export type OpenTarget = z.infer<typeof OpenTargetSchema>;

export const OpenTargetListSchema = z.object({ targets: z.array(OpenTargetSchema) });
export type OpenTargetList = z.infer<typeof OpenTargetListSchema>;

/**
 * The dashboard hash that shows one item. `#/fleet?session=` selects a session on the fleet,
 * `#/fleet?task=` opens a task's editor over it and `#/residents/<id>` is the profile's page.
 * `web/workflows/useWorkflowRoute.ts` parses and prints the same strings.
 */
export function openTargetHash(kind: OpenTargetKind, id: string): string {
  const encoded = encodeURIComponent(id);
  if (kind === "session") return `#/fleet?session=${encoded}`;
  if (kind === "task") return `#/fleet?task=${encoded}`;
  if (kind === "stream") return `#/fleet?stream=${encoded}`;
  return `#/residents/${encoded}`;
}

/** Where `mctl open` showed the link: the desktop app, the browser, or nowhere (it was only printed). */
export const OPEN_OUTCOMES = ["desktop", "browser", "none"] as const;
export type OpenOutcome = (typeof OPEN_OUTCOMES)[number];

/** What `mctl open --json` prints: the item, its link, and where the link went. */
export const OpenResultSchema = z.object({
  target: z.object({ kind: z.enum(OPEN_TARGET_KINDS), id: z.string().min(1), name: z.string().min(1) }),
  link: z.string().min(1),
  opened: z.enum(OPEN_OUTCOMES),
});
export type OpenResult = z.infer<typeof OpenResultSchema>;

/**
 * The one-time word `mctl open` puts on a link it hands to the desktop app, and the app's window
 * posts back to the daemon it is connected to. Seeing it is how `mctl` knows the app that took the
 * link serves the daemon `mctl` reads, rather than another one that dropped it.
 */
export const OPEN_ACK_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;
export const OpenAckRequestSchema = z.object({ nonce: z.string().regex(OPEN_ACK_PATTERN) });
export const OpenAckStatusSchema = z.object({ acknowledged: z.boolean() });

/** The dashboard link to one item, on the daemon's own origin (`http://127.0.0.1:7317`). */
export function openTargetLink(origin: string, kind: OpenTargetKind, id: string): string {
  return `${origin.replace(/\/+$/, "")}/${openTargetHash(kind, id)}`;
}
