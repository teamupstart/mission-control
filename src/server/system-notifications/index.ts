export {
  MAX_BOOT_SYSTEM_NOTIFICATIONS,
  RaiseSystemNotificationInputSchema,
  clearBootSystemNotificationQueue,
  consumeBootSystemNotifications,
  drainBootSystemNotifications,
  queueBootSystemNotification,
  recordBootSystemNotificationFile,
  type BootHandoffEntryOutcome,
  type RaiseSystemNotificationInput,
} from "./boot-handoff.ts";
export {
  SystemNotificationSourceRegistry,
  type StoredSystemNotification,
  type SystemNotificationRetryResult,
  type SystemNotificationSourceDescriptor,
  type SystemNotificationStatus,
} from "./registry.ts";
export {
  buildRemediationBrief,
  ensureRemediationWorkspace,
  remediationTaskTitle,
  sanitizeRemediationDirName,
} from "./remediation.ts";
export { registerSystemNotificationRoutes } from "./routes.ts";
export {
  SystemNotificationService,
  type AcknowledgeOutcome,
  type RetryOutcome,
  type StartFixOutcome,
  type SystemNotificationRegistryPort,
  type SystemNotificationServiceDeps,
  type SystemNotificationTaskCreator,
} from "./service.ts";
