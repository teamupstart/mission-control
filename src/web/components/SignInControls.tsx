import { signInConnectionKey, type ShaperSignInRow } from "../lib/shaping-settings.ts";
import { COPY_FEEDBACK_LABEL, useCopyFeedback } from "../lib/clipboard.ts";
import type { ShaperSignInProps } from "../useShaperSignIn.ts";
import { Tooltip } from "./Tooltip.tsx";

/** A row that draws controls: the flag-off row has none. */
export type SignInStatusRow = Extract<ShaperSignInRow, { kind: "status" }>;

/**
 * The controls a sign-in's state offers, and a refusal of one under them. Shared by every
 * surface that signs a shaper in: Settings' rows, Setup's sub-rows and the lapse banner, so
 * each state offers the same controls everywhere.
 *
 * - `shaper` is the shaper whose sign-in the Sign in button starts: the daemon derives the
 *   connection from it.
 * - `controlKey` is where this surface's busy state and refusals live: a shaper row's
 *   `signInRowKey`, or a connection's `signInConnectionKey` for a surface that is not a row.
 * - `label` names what is signed in to, so every control's `aria-label` names it.
 * - `signInLabel` words the primary button, which the lapse banner words "Sign in again".
 *
 * Signing in holds the control's own key. Cancelling and signing out hold the connection, so a
 * request from any control sharing it makes every one of them wait.
 */
export function SignInControls({ shaper, label, row, signIn, controlKey, signInLabel = "Sign in" }: {
  shaper: string;
  label: string;
  row: SignInStatusRow;
  signIn: ShaperSignInProps;
  controlKey: string;
  signInLabel?: string;
}): React.JSX.Element {
  const copy = useCopyFeedback({ resetOn: row.link });
  const connection = row.connection;
  const connectionKey = connection ? signInConnectionKey(connection) : null;
  const busy = signIn.busy.has(controlKey) || (connectionKey !== null && signIn.busy.has(connectionKey));
  const error = signIn.errors[controlKey] ?? (connectionKey ? signIn.errors[connectionKey] : undefined);
  const signOut = (): void => { if (connection) signIn.onSignOut(connection, controlKey); };
  const control = (name: SignInStatusRow["controls"][number]): React.JSX.Element => {
    switch (name) {
      case "sign-in":
        return (
          <Tooltip key={name} label={row.state === "pending"
            ? "Start the sign-in again from this window. The link the earlier one opened stops working."
            : "Open the server's sign-in page in your browser. Mission Control keeps the token; the browser never sees it."}>
            <button type="button" className="btn" aria-label={`${signInLabel} ${label}`} disabled={busy}
              onClick={() => signIn.onSignIn(shaper, controlKey)}>{signInLabel}</button>
          </Tooltip>
        );
      case "open":
        return (
          <Tooltip key={name} label="Open the sign-in page in your browser again">
            <button type="button" className="btn" aria-label={`Open the sign-in page for ${label}`}
              onClick={() => { if (row.link && connection) signIn.onOpen(connection, row.link, controlKey); }}>Open the sign-in page</button>
          </Tooltip>
        );
      case "copy":
        return (
          <Tooltip key={name} label={copy.copied ? COPY_FEEDBACK_LABEL : "Copy the sign-in link, to open it in another browser"}>
            <button type="button" className="btn btn-ghost" aria-label={`Copy the sign-in link for ${label}`}
              onClick={() => { if (row.link) void copy.copy(row.link); }}>{copy.copied ? COPY_FEEDBACK_LABEL : "Copy link"}</button>
          </Tooltip>
        );
      case "cancel":
        return (
          <Tooltip key={name} label="Stop waiting for this sign-in. Its link stops working.">
            <button type="button" className="btn btn-ghost" aria-label={`Cancel sign-in for ${label}`} disabled={busy || !connection}
              onClick={signOut}>Cancel sign-in</button>
          </Tooltip>
        );
      case "sign-out":
        return (
          <Tooltip key={name} label="Remove this sign-in's tokens from Mission Control and revoke them">
            <button type="button" className="btn btn-ghost" aria-label={`Sign out ${label}`} disabled={busy || !connection}
              onClick={signOut}>Sign out</button>
          </Tooltip>
        );
    }
  };
  return (
    <>
      <div className="shaping-sign-in-actions">{row.controls.map(control)}</div>
      {error && <p role="alert">{error}</p>}
      {copy.error && <p role="alert">{copy.error}</p>}
    </>
  );
}
