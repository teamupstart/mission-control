// What the inbox pane's real code exports for a browser spec: the controller, the view, the drawing
// and the daemon client it calls. Bundled by `modv2-inbox.ts`, never imported by a spec directly,
// because Playwright's loader reads `src/modv2/tsconfig.json`, which has no `@shared` alias.
export { fetchInbox, fetchResidents, fetchTranscript, postAnswer, postResidentAction, postSend, postWorkflowFix, registerSession } from "../../src/mod/client.ts";
export { createInboxController } from "../../src/modv2/hooks/inbox-controller.ts";
export { drawInbox } from "../../src/modv2/hooks/inbox-draw.ts";
export { inboxNodes } from "../../src/modv2/hooks/inbox-view.ts";
export { drawWorkflowBand } from "../../src/modv2/hooks/workflow-band-draw.ts";
export { bandTabs, buildBand, CLOSED_VIEW } from "../../src/modv2/hooks/workflow-band-model.ts";
// The launcher's own request and client, for the spec that files a run the way the launcher does.
export { postRun } from "../../src/mod/client.ts";
export { openFlow, runRequest } from "../../src/modv2/hooks/launcher-steps.ts";
