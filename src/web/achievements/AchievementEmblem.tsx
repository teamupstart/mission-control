import type { AchievementEmblem as EmblemDef } from "@shared/achievements.ts";
import { TaskKindIcon } from "../components/TaskKindMark.tsx";

/**
 * An achievement's monochrome emblem, drawn in the achievement tone from skin tokens. Task-kind
 * achievements and ladders reuse the task kind's own icon shape, in gold rather than the kind's
 * accent; every other one is a single glyph. Locked, it is a dashed outline in `--exited`.
 * Decorative: the name beside it says what it is.
 */
export function AchievementEmblem({ emblem, locked }: { emblem: EmblemDef; locked: boolean }): React.JSX.Element {
  return (
    <span className={`achievement-emblem${locked ? " is-locked" : ""}`} aria-hidden>
      {emblem.kind === "task" ? <TaskKindIcon kind={emblem.task} size={16} /> : emblem.glyph}
    </span>
  );
}
