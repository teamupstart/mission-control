import { z } from "zod";
import type { Task } from "./types.ts";

export const SessionlessFailedTaskCursorSchema = z.strictObject({
  createdAt: z.coerce.number().int().nonnegative(),
  id: z.string().min(1),
});

export type SessionlessFailedTaskCursor = z.infer<typeof SessionlessFailedTaskCursorSchema>;
export type SessionlessFailedTask = Pick<Task, "id" | "title" | "error" | "createdAt">;

export interface SessionlessFailedTaskPage {
  tasks: SessionlessFailedTask[];
  nextCursor: SessionlessFailedTaskCursor | null;
}
