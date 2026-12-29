import {
  MAX_LABEL,
  SYSTEM_NOTIFICATION_SOURCE_PATTERN,
  type SystemNotificationSettingsLink,
} from "@shared/system-notifications.ts";

export type SystemNotificationStatus = "open" | "acknowledged" | "resolved";

/** Durable system notification row projected with parsed structured context. */
export interface StoredSystemNotification<TContext = Record<string, unknown>> {
  id: string;
  source: string;
  key: string;
  sourceLabel: string;
  status: SystemNotificationStatus;
  fingerprint: string;
  acknowledgedFingerprint: string | null;
  occurrenceRevision: number;
  occurrenceCount: number;
  title: string;
  summary: string;
  details: string | null;
  context: TContext | null;
  settingsLink: SystemNotificationSettingsLink | null;
  canFix: boolean;
  remediationTaskId: string | null;
  firstSeenAt: number;
  lastSeenAt: number;
  acknowledgedAt: number | null;
  resolvedAt: number | null;
}

export interface SystemNotificationRetryResult {
  ok: boolean;
  message?: string;
}

export interface SystemNotificationSourceDescriptor<TContext = Record<string, unknown>> {
  /** Stable kebab-case identifier, e.g. "database-backup". */
  readonly id: string;
  /** Display label shown on the card, e.g. "Database backup". */
  readonly label: string;
  /**
   * Server-authored troubleshooting prompt builder. Runs when the operator clicks
   * "Fix with agent". Never accepts browser-supplied prompt text.
   */
  buildFixBrief?: (record: StoredSystemNotification<TContext>) => string;
  /**
   * Optional direct server-side retry handler. Should re-attempt the operation and
   * call resolve() on success (or raise() on renewed failure).
   */
  retry?: (record: StoredSystemNotification<TContext>) => Promise<SystemNotificationRetryResult>;
}

// Type-erased internal storage so typed source descriptors can live in one registry map.
type AnySourceDescriptor = SystemNotificationSourceDescriptor<any>;

/**
 * Lightweight typed registry of daemon error sources that can raise system alerts.
 *
 * Consumers register once at daemon composition with `registerSource`. Unregistered sources
 * (for example after a downgrade or removal) still read safely: `canRetry` evaluates to `false`
 * and remediation falls back to a safe generic server-authored brief.
 */
export class SystemNotificationSourceRegistry {
  private readonly sources = new Map<string, AnySourceDescriptor>();

  registerSource<TContext = Record<string, unknown>>(
    descriptor: SystemNotificationSourceDescriptor<TContext>,
  ): void {
    const id = descriptor.id;
    if (!SYSTEM_NOTIFICATION_SOURCE_PATTERN.test(id)) {
      throw new Error(`Invalid system notification source id "${id}"`);
    }
    const label = descriptor.label.trim();
    if (!label || label.length > MAX_LABEL) {
      throw new Error(`Invalid system notification source label for "${id}"`);
    }
    if (this.sources.has(id)) {
      throw new Error(`System notification source "${id}" is already registered`);
    }
    this.sources.set(id, {
      ...descriptor,
      label,
    });
  }

  getSource(id: string): AnySourceDescriptor | undefined {
    return this.sources.get(id);
  }

  listSources(): readonly AnySourceDescriptor[] {
    return [...this.sources.values()];
  }
}
