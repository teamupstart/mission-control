import { randomUUID } from "node:crypto";
import { isActiveTask } from "@shared/task-status.ts";
import type { Session, Task } from "@shared/types.ts";
import { getTask, inTransaction, openDb } from "./db.ts";
import { getSdkSession } from "./sdk/store.ts";
import { exactTaskSlots, killedTaskAttempt, type TaskSlotIdentity } from "./worktrees/owners.ts";

interface KillAttempt {
  id: string;
  taskId: string;
  sessionId: string;
  generation: string;
  leases: TaskSlotIdentity[];
  acknowledged: boolean;
  departed: boolean;
  cardRemoved: boolean;
  // Only live terminal discovery can refresh a pending stop without restoring the runtime.
  terminalProcess?: Pick<Session, "pid" | "startedAt">;
}

// Checkout ownership can change independently in each repository. This key binds the
// stop to the runtime and dispatch. The receipt's lease rows bind its individual targets.
function killGeneration(task: Task, sessionId: string): string {
  return JSON.stringify([task.id, task.dispatchedAt, sessionId, task.terminalResourceId, task.homeName, task.homeBackend ?? null]);
}

/** Join the stop acknowledgement with verified departure, in either order. Only
 * acknowledged requests survive daemon restart. Neither event alone permits removal. */
export class TaskKillReceipts {
  private readonly attempts = new Set<KillAttempt>();

  constructor(private readonly onProof: () => void) {
    const db = openDb();
    const leases = db.prepare("SELECT * FROM task_kill_receipt_leases WHERE receipt_id = ?");
    const rows = db.prepare("SELECT id, task_id, session_id, generation FROM task_kill_receipts").all();
    for (const row of rows) {
      this.attempts.add({ id: String(row.id), taskId: String(row.task_id), sessionId: String(row.session_id),
        generation: String(row.generation), acknowledged: true, departed: false, cardRemoved: false,
        leases: leases.all(String(row.id)).map(lease => ({ slotId: String(lease.slot_id), leaseId: String(lease.lease_id),
          position: Number(lease.position), path: String(lease.path) })) });
    }
  }

  begin(task: Task, session: Session) {
    if (task.sessionId !== session.id || !isActiveTask(task.status)) return null;
    let leases: TaskSlotIdentity[];
    try {
      leases = exactTaskSlots(openDb(), task);
    } catch (error) {
      console.warn(`[mission-control] could not capture quarantine cleanup leases for Kill of ${session.id}:`, error);
      return null;
    }
    if (!leases.length) return null;
    const attempt = { id: randomUUID(), taskId: task.id, sessionId: session.id,
      generation: killGeneration(task, session.id), leases, acknowledged: false, departed: false, cardRemoved: false,
      terminalProcess: session.runtime === "terminal" && session.startedAt !== null ? { pid: session.pid, startedAt: session.startedAt } : undefined };
    this.attempts.add(attempt);
    return { attempt, [Symbol.dispose]: () => { if (!attempt.acknowledged) this.attempts.delete(attempt); } };
  }

  private matchingLeases(attempt: KillAttempt) {
    const task = getTask(attempt.taskId);
    if (!task) return;
    if (task.sessionId !== attempt.sessionId && !((attempt.cardRemoved || attempt.departed) && task.sessionId === null &&
        (task.status === "failed" || task.status === "cancelled"))) return;
    if (attempt.generation !== killGeneration(task, attempt.sessionId)) return;
    const current = exactTaskSlots(openDb(), task);
    const slots = current.filter(slot => attempt.leases.some(captured => captured.slotId === slot.slotId &&
      captured.leaseId === slot.leaseId && captured.position === slot.position && captured.path === slot.path));
    if (slots.length) return { task, slots };
  }

  accept(attempt: KillAttempt, current: Session | undefined): void {
    if (!this.attempts.has(attempt) || !this.matchingLeases(attempt)) return;
    if (current && (attempt.departed ||
        (current.runtime === "sdk" && current.state !== "stopping" && current.state !== "exited"))) return;
    if (!current && !attempt.cardRemoved && !attempt.departed) return;
    inTransaction(() => {
      const db = openDb();
      db.prepare("INSERT INTO task_kill_receipts (id, task_id, session_id, generation) VALUES (?, ?, ?, ?)")
        .run(attempt.id, attempt.taskId, attempt.sessionId, attempt.generation);
      const insert = db.prepare(`INSERT INTO task_kill_receipt_leases
        (receipt_id, slot_id, lease_id, position, path) VALUES (?, ?, ?, ?, ?)`);
      for (const lease of attempt.leases) {
        insert.run(attempt.id, lease.slotId, lease.leaseId, lease.position, lease.path);
      }
    });
    attempt.acknowledged = true;
    if (attempt.departed) this.promote(attempt);
  }

  private forget(attempt: KillAttempt): void {
    this.attempts.delete(attempt);
    if (!attempt.acknowledged) return;
    try {
      openDb().prepare("DELETE FROM task_kill_receipts WHERE id = ?").run(attempt.id);
    } catch (error) {
      // Revoke even if receipt deletion alone was refused. A receipt with no captured
      // leases cannot authorize removal after a restart.
      try {
        openDb().prepare("DELETE FROM task_kill_receipt_leases WHERE receipt_id = ?").run(attempt.id);
      } catch (cleanupError) {
        console.warn(`[mission-control] could not invalidate persisted Kill leases for ${attempt.sessionId}:`, cleanupError);
      }
      console.warn(`[mission-control] could not discard Kill receipt for ${attempt.sessionId}:`, error);
    }
  }

  sessionChanged(session: Session): void {
    for (const attempt of this.attempts) {
      if (attempt.sessionId !== session.id) continue;
      if (session.state === "exited" || session.state === "stopping") {
        attempt.terminalProcess = undefined;
        continue;
      }
      if (session.runtime === "terminal" && attempt.terminalProcess &&
          session.pid === attempt.terminalProcess.pid && session.startedAt === attempt.terminalProcess.startedAt) continue;
      // SDK registerAndEvict publishes a temporary card after recording a failed
      // restore. A real driver adoption persists "starting" before registration.
      if (session.runtime === "sdk" && session.state === "starting") {
        const status = getSdkSession(session.id)?.status;
        if (status === "failed" || status === "exited") return;
      }
      this.forget(attempt);
    }
  }

  removed(sessionId: string, runtimeDeparted: boolean): void {
    for (const attempt of this.attempts) {
      if (attempt.sessionId !== sessionId) continue;
      attempt.cardRemoved = true;
      if (runtimeDeparted) this.observeDeparture(attempt);
    }
  }

  recoverAfterDiscovery(absent: (sessionId: string, taskId: string) => boolean, seen?: ReadonlySet<string>): void {
    for (const attempt of this.attempts) {
      if (attempt.cardRemoved && seen?.has(attempt.sessionId)) {
        this.forget(attempt);
        continue;
      }
      if ((!attempt.acknowledged && !attempt.cardRemoved) || !absent(attempt.sessionId, attempt.taskId)) continue;
      const sdk = getSdkSession(attempt.sessionId);
      if (sdk && sdk.status !== "failed" && sdk.status !== "exited") continue;
      this.observeDeparture(attempt);
    }
  }

  private observeDeparture(attempt: KillAttempt): void {
    attempt.departed = true;
    try {
      if (attempt.acknowledged) this.promote(attempt);
      else if (!this.matchingLeases(attempt)) this.forget(attempt);
    } catch (error) {
      // Promotion rolls back atomically. Ordinary eviction and task settlement still run.
      console.warn(`[mission-control] could not verify quarantine cleanup proof at departure of ${attempt.sessionId}:`, error);
    }
  }

  private promote(attempt: KillAttempt): void {
    const changed = inTransaction(() => {
      const consumed = openDb().prepare("DELETE FROM task_kill_receipts WHERE id = ?").run(attempt.id);
      if (!consumed.changes) return false;
      const match = this.matchingLeases(attempt);
      if (!match) return false;
      const { task, slots } = match;
      const db = openDb();
      const mark = db.prepare("UPDATE worktree_slots SET killed_task_attempt = ? WHERE id = ?");
      for (const slot of slots) {
        mark.run(killedTaskAttempt(task.id, task.dispatchedAt, slot.leaseId), slot.slotId);
      }
      return slots.length > 0;
    });
    this.attempts.delete(attempt);
    if (changed) this.onProof();
  }
}
