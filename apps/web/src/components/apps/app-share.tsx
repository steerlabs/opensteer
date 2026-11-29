import { useId, useState } from "react";
import type { HostClient } from "@opensteer/client/host";
import { useApp } from "@opensteer/client/react";
import { AppIdSchema, type App, type AppAccessGrantor } from "@opensteer/core";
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

/** A server app has its server's record; a page has none. */
const isServer = (app: App) => app.server !== null;

/** Why an app cannot be shared now, in the person's words; null when it can. */
export function appShareUnavailable(app: App): string | null {
  if (isServer(app))
    return "Only page apps can be shared for now: this app runs a server on your computer.";
  if (app.access && !app.access.available)
    return "Other people can't reach this Home, so its apps can't be shared.";
  return null;
}

/** The small mark wherever apps are listed: said only when someone other than you may open it. */
export function AppSharedMark({ app }: { readonly app: App }) {
  return app.shared && !isServer(app) ? (
    <span className="chip chip--accent">Anyone with the link</span>
  ) : null;
}

const grantorWords: Record<AppAccessGrantor["kind"], string> = {
  person: "you",
  "your-own-agent": "your own agent",
  automation: "an automation",
};
const when = (iso: string) =>
  new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

/**
 * Who may open an app: "Only you" or "Anyone with the link". Turning it on shares the app and
 * shows its link to copy; turning it off ends every link, so the app is private again. One link
 * shows here, whatever the app's list holds. A server app shows only why it cannot be shared.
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
  const unavailable = appShareUnavailable(app);
  const entries = app.access?.entries ?? [];
  // A server app is never shown as open to anyone: its publish ended its links.
  const shared = app.shared === true && !isServer(app);
  const entry = shared ? entries[0] : undefined;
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
        // A Home no one else can reach can still make an app private.
        disabled={busy || (unavailable !== null && !shared)}
        onChange={change}
        options={audiences}
        value={shared ? "link" : "only-you"}
      />
      {unavailable ? <p className="field__hint">{unavailable}</p> : null}
      {entry ? (
        <>
          <p className="field__hint">
            Anyone who has this link can open the app, without an Opensteer account.
          </p>
          <CopyBlock label="Link" value={entry.link} />
          <p className="field__hint">
            Turned on {when(entry.createdAt)} by {grantorWords[entry.grantedBy.kind]}.{" "}
            {entry.lastUsedAt ? `Last opened ${when(entry.lastUsedAt)}.` : "Not opened yet."}
            {entry.expiresAt ? ` Stops working ${when(entry.expiresAt)}.` : ""}
          </p>
          {entries.length > 1 ? (
            <p className="field__hint">
              {entries.length - 1 === 1
                ? "1 other link also opens this app. Only you ends every one."
                : `${entries.length - 1} other links also open this app. Only you ends every one.`}
            </p>
          ) : null}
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

/** The share control for an app record the page already holds: a button that opens the panel. */
export function AppShareButton({
  app,
  hostClient,
}: {
  readonly app: App;
  readonly hostClient: HostClient;
}) {
  const [open, setOpen] = useState(false);
  const titleId = useId();
  const shared = app.shared === true && !isServer(app);
  return (
    <>
      <button
        aria-label={shared ? `${app.name} is shared: anyone with the link` : `Share ${app.name}`}
        className="btn btn--ghost btn--small"
        onClick={() => setOpen(true)}
        type="button"
      >
        <Icon name={shared ? "link" : "share"} />
        {shared ? "Shared" : "Share"}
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

/**
 * The share control where only the app's id is at hand (its tab, its card in a conversation):
 * the app opens first, and the control appears only once the Home answers for the app.
 */
export function AppShareFor({
  appId,
  hostClient,
}: {
  readonly appId: string;
  readonly hostClient: HostClient;
}) {
  const parsed = AppIdSchema.safeParse(appId);
  const app = useApp(hostClient, parsed.success ? parsed.data : null);
  return app ? <AppShareButton app={app} hostClient={hostClient} /> : null;
}
