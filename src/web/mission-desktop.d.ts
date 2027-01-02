// Shape of the preload bridge (src/preload/index.ts) as seen from the renderer.
// Present only when running inside the Electron shell; the plain browser build
// leaves `window.missionDesktop` undefined, so every caller must guard on it.

import type { UpdateApplyOutcome, UpdateSnapshot } from "@shared/update.ts";
import type { UpdateDialogChoice, UpdateDialogRequest } from "@shared/update-dialog.ts";
import type { VoiceCardNotice, VoiceCardNoticeResult } from "@shared/voice-routing.ts";
import type { VoiceFocusTargetReport } from "@shared/voice-focus-runtime.ts";
import type { PluginClickAuthorization, ResidentLaunchAuthorization, SessionControlAuthorization, SessionSettingsAuthorization, UiPluginApproval, WorkflowDecisionAuthorization } from "@shared/session-control-authorization.ts";

import type { UiPluginTicket } from "@shared/ui-plugins.ts";

export {};

declare global {
  interface MissionDesktop {
    isDesktop: boolean;
    showVoiceCardNotice?(input: VoiceCardNotice): Promise<VoiceCardNoticeResult>;
    dismissVoiceCardNotice?(id: string): void;
    reportVoiceFocusTarget?(target: VoiceFocusTargetReport | null): void;
    onFocusVoiceConfirmation?(callback: (cardId?: string) => void): () => void;
    onRecentlyHeard?(callback: () => void): () => void;
    revealVoiceDashboard?(options?: { activate?: boolean }): void;
    fixVoiceMicrophone?(): Promise<"checked" | "unavailable">;
    checkVoiceMicrophone?(): Promise<"checked" | "unavailable">;
    version(): Promise<string>;
    openExternal(url: string): Promise<void>;
    installIntegrations(): Promise<{ ok: boolean; message: string }>;
    removeIntegrations(): Promise<{ ok: boolean; message: string }>;
    binaryInstallation?: {
      getState(): Promise<import("@shared/binary-enrollment.ts").BinaryEnrollment | null>;
      enroll(): Promise<{started: boolean; message: string}>;
    };
    /** Claim the renderer module's private capability once. */
    claimProductIssueAuthorization?(): string | null;
    claimSessionControlAuthorization?(): string | null;
    authorizeSessionControl?(capability: string, input: SessionControlAuthorization): boolean;
    authorizeSessionSettings?(capability: string, input: SessionSettingsAuthorization): boolean;
    /**
     * Arm one resident launch - request, profile and revision - for the session-control grant,
     * only inside a trusted Launch click and only for the module holding the session-control
     * capability. Optional for an older preload beside a newer dashboard.
     */
    authorizeResidentLaunch?(capability: string, input: ResidentLaunchAuthorization): boolean;
    authorizeWorkflowDecision?(capability: string, input: WorkflowDecisionAuthorization): boolean;
    /** Arm the approval of one exact copy of one plugin, only inside a trusted Approve click. */
    authorizePluginApproval?(capability: string, input: UiPluginApproval): boolean;
    /**
     * Arm one protected action, only when the operator just clicked or pressed a key inside this
     * plugin frame. It may take five seconds to say. Optional for an older preload.
     */
    authorizePluginClick?(capability: string, frame: HTMLIFrameElement, click: PluginClickAuthorization): Promise<boolean>;
    /**
     * Exchange the click just armed for a ticket the background service accepts. Optional for an
     * older preload beside a newer dashboard, which then says approving needs the app's own daemon.
     */
    pluginApprovalTicket?(capability: string, input: UiPluginApproval): Promise<UiPluginTicket | null>;
    /** Arm one exact report only for the module that claimed the private capability. */
    authorizeProductIssue?(
      capability: string,
      input: { requestId: string; draftIdentity: string },
    ): boolean;
    updates: {
      getState(): Promise<UpdateSnapshot>;
      check(): Promise<UpdateSnapshot>;
      /** Optional for an older preload beside a newer dashboard. */
      setAlpha?(alpha: boolean): Promise<UpdateSnapshot>;
      /** Start the build; the app stays open and reports progress. */
      apply(): Promise<boolean>;
      /** Restart into the prepared build. */
      install(): Promise<boolean>;
      keepSystem?(): Promise<boolean>;
      repairMigration?(): Promise<void>;
      cancel(): Promise<void>;
      defer(): Promise<void>;
      /** Optional for an older preload beside a newer dashboard. */
      dismissOutcome?(outcome: UpdateApplyOutcome): Promise<boolean>;
      onState(cb: (snapshot: UpdateSnapshot) => void): () => void;
      /**
       * Subscribe to the update questions the shell needs answered, and announce that this
       * renderer can draw them. Returns an unsubscribe.
       *
       * OPTIONAL, for `setCardJumpKeys`'s reason below and with the same teeth: an older
       * preload beside this bundle - what a partly-applied desktop update looks like - has
       * no such member, and an unguarded call would throw inside a mount effect and take
       * the dashboard down. With no member to subscribe through, this renderer never
       * announces itself, so the shell settles each question as its own dismissal - the
       * same answer as "Later" - and offers the release again at the next check. Nothing
       * falls back to a platform sheet; there is none left in the update path.
       */
      onDialog?(cb: (request: UpdateDialogRequest) => void): () => void;
      /** Confirm the notice is rendered, without answering or closing it. */
      receivedDialog?(id: string): void;
      /** Answer one question by the id it arrived with. */
      answerDialog?(id: string, choice: UpdateDialogChoice): void;
    };
    /**
     * Tell the shell whether the Board is claiming ⌘0/⌘-/⌘= for its card jump shortcuts.
     *
     * The native View menu holds those zoom accelerators whenever the dashboard is not, so
     * this is what makes switching the Jump shortcut preference off give the keys back
     * rather than leave three keys nothing answers to.
     *
     * OPTIONAL, unlike the members above it, and the `?` is doing real work. A guard written
     * `window.missionDesktop?.setCardJumpKeys(...)` covers the BRIDGE being absent and not
     * this METHOD's, so a bridge object that predates the member - an older preload beside a
     * newer renderer bundle, which is what a partly-applied desktop update looks like - throws
     * a TypeError inside a mount effect and takes the whole dashboard down with it. Declaring
     * it optional makes the compiler refuse the unguarded call, so the guard cannot be dropped
     * again by an edit that still typechecks. Add later members the same way.
     */
    setCardJumpKeys?(claimed: boolean): Promise<void>;
    /**
     * Report the applied skin's background (`#rrggbb`), so the window repaints behind the page.
     * It persists nothing: the next launch's colour comes from the daemon, from the stored skin.
     * Optional for `setCardJumpKeys`'s reason: an older preload
     * beside a newer bundle has no such member. Only `src/web/lib/skin.ts` calls it.
     */
    setWindowBackground?(color: string): Promise<void>;
    /**
     * End the process every plugin's page shares. False when it could not be ended. Optional for
     * the same reason. Only `src/web/ui-plugins/restart.ts` calls it.
     */
    restartPluginFrames?(): Promise<boolean>;
    /** Another window restarted them. Returns an unsubscribe. Optional for the same reason. */
    onPluginFramesRestarted?(callback: () => void): () => void;
    /** Subscribe to the native Settings… menu item (⌘,). Returns an unsubscribe. */
    onOpenSettings(cb: () => void): () => void;
  }

  interface Window {
    missionDesktop?: MissionDesktop;
  }
}
