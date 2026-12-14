/** Only driver-authored diagnostics may cross into the resident summary. A
 * rejected SDK control can include raw settings, commands or local paths. */
export class ResidentWorkspaceError extends Error {}
