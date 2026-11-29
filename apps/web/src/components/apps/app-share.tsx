import { useId, useState } from "react";
import type { HostClient } from "@opensteer/client/host";
import { useApp } from "@opensteer/client/react";
import type { App, AppId } from "@opensteer/core";
import { CopyBlock } from "../copy-block.js";
import { Dialog } from "../dialog.js";
import { Icon } from "../icon.js";
import { SegmentedControl } from "../segmented-control.js";
import { act, failureWords } from "../use-action.js";

type Audience = "only-you" | "link";
const audiences = [
  { label: "Only you", value: "only-you" },
  { label: "Anyone with the link", value: "link" },
] as const;

/** Why an app cannot be shared now, in the person's words; null when it can. */
export function appShareUnavailable(app: App): string | null {
  if (app.access && !app.access.available)
    return "Other people can't reach this Home, so its apps can't be shared.";
  // A server app has its server's record; a page has none.
  if (app.server !== null)
    return "Only page apps can be shared for now: this app runs a server on your computer.";
  return null;
}

/** The small mark wherever apps are listed: said only when someone other than you may open it. */
export function AppSharedMark({ app }: { readonly app: Pick<App, "shared"> }) {
  return app.shared ? <span className="chip chip--accent">Anyone with the link</span> : null;
}

/**
 * Who may open an app: "Only you" or "Anyone with the link". Turning it on shares the app and
 * shows its link to copy; turning it off ends every link, so the app is private again. One link
 * shows here, whatever the app's list holds.
 */
export function AppSharePanel({
  app,
  hostClient,
}: {
  readonly app: App;
  readonly hostClient: HostClient;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const shared = app.shared === true;
  const link = app.access?.entries[0]?.link ?? null;
  const unavailable = appShareUnavailable(app);
  const change = (audience: Audience) => {
    if (busy || (audience === "link") === shared) return;
    setBusy(true);
    setError(null);
    void act(
      hostClient,
      audience === "link"
        ? { label: "share this app", done: "shared", happened: "this app was shared" }
        : { label: "stop sharing this app", done: "stopped", happened: "sharing stopped" },
      async () => {
        if (audience === "link") await hostClient.shareApp(app.appId);
        else await hostClient.unshareApp(app.appId);
      },
    )
      .catch((reason: unknown) => setError(failureWords(reason)))
      .finally(() => setBusy(false));
  };
  return (
    <div className="app-share">
      <SegmentedControl<Audience>
        ariaLabel={`Who can open ${app.name}`}
        // A server app, or a Home no one else can reach, can still be made private.
        disabled={busy || (unavailable !== null && !shared)}
        onChange={change}
        options={audiences}
        value={shared ? "link" : "only-you"}
      />
      {unavailable ? <p className="field__hint">{unavailable}</p> : null}
      {shared && link ? (
        <>
          <p className="field__hint">
            Anyone who has this link can open the app, without an Opensteer account.
          </p>
          <CopyBlock label="Link" value={link} />
        </>
      ) : null}
      {error ? (
        <p className="notice notice--error" role="alert">
          <Icon name="alert-circle" />
          <span>{error}</span>
        </p>
      ) : null}
    </div>
  );
}

/** The share control on an app's tab and its card: a button that opens the panel. */
export function AppShareButton({
  appId,
  hostClient,
}: {
  readonly appId: AppId;
  readonly hostClient: HostClient;
}) {
  const app = useApp(hostClient, appId);
  const [open, setOpen] = useState(false);
  const titleId = useId();
  if (!app) return null;
  return (
    <>
      <button
        aria-label={
          app.shared ? `${app.name} is shared: anyone with the link` : `Share ${app.name}`
        }
        className="btn btn--ghost btn--small"
        onClick={() => setOpen(true)}
        type="button"
      >
        <Icon name={app.shared ? "link" : "share"} />
        {app.shared ? "Shared" : "Share"}
      </button>
      {open ? (
        <Dialog
          labelledBy={titleId}
          narrow
          onClose={() => setOpen(false)}
          title={`Share ${app.name}`}
        >
          <AppSharePanel app={app} hostClient={hostClient} />
        </Dialog>
      ) : null}
    </>
  );
}
