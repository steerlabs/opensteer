import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { appIsServer, appIsShared, type HostClient } from "@opensteer/client/host";
import { useApp } from "@opensteer/client/react";
import {
  AppHostedEnvKeySchema,
  AppIdSchema,
  type App,
  type AppHostedEnvPatch,
  type AppHostedStage,
  type AppHostedView,
} from "@opensteer/core";
import { copyText } from "@opensteer/shared/clipboard";
import { Dialog } from "../dialog.js";
import { Icon } from "../icon.js";
import { Popover } from "../popover.js";
import { useStartTaskFor } from "../start-task-draft.js";
import { SurfaceMenu } from "../surface-menu.js";
import { act, failureWords } from "../use-action.js";

/**
 * Why an app cannot be shared now, in the person's words; null when it can. Every app, page or
 * server, is shared from a copy in Opensteer's cloud, never from this computer's own address.
 */
export function appShareUnavailable(app: App): string | null {
  if (app.hosted || app.access?.hostedAvailable) return null;
  return "Sharing publishes a copy to Opensteer's cloud, which needs an Opensteer Account.";
}

type HostedKind = "static" | "server";
type HostedStatus = "draft" | "live" | "unshared" | "archived";

/** What the cloud copy runs: said by the Home, or read from the app itself. */
function hostedKind(app: App): HostedKind {
  return app.hosted?.kind ?? (appIsServer(app) ? "server" : "static");
}

/** Where the cloud copy stands: said by the Home, or read from whether a version is live. */
function hostedStatus(hosted: AppHostedView): HostedStatus {
  return hosted.status ?? (hosted.live ? "live" : "draft");
}

/** "Dec 12" for an ISO time; null when there is none. */
function day(at: string | null | undefined): string | null {
  return at ? new Date(at).toLocaleDateString(undefined, { day: "numeric", month: "short" }) : null;
}

const failedWords: Record<AppHostedStage, string> = {
  packaging: "Upload failed",
  uploading: "Upload failed",
  building: "Build failed",
  starting: "Didn't start",
  checking: "Didn't start",
};

/** "0:21" since an ISO time, kept current while shown. */
function useElapsed(since: string | null): string | null {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!since) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [since]);
  if (!since) return null;
  const seconds = Math.max(0, Math.floor((now - Date.parse(since)) / 1_000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

/** What the person is told to send an agent when a deploy fails. */
function fixDraft(app: App, hosted: AppHostedView): string {
  const failure = hosted.failure!;
  return [
    `The cloud copy of my app "${app.name}" (v${failure.sourceVersion}) failed: ${failedWords[failure.stage].toLowerCase()}. Fix the app, publish it again, and update its cloud copy.`,
    "",
    "```",
    failure.message,
    "```",
  ].join("\n");
}

type ShareActions = ReturnType<typeof useShareActions>;

/**
 * Who may open an app — "Only you" or "Anyone with the link" — and the state of the copy in
 * Opensteer's cloud that its link opens, in one line. Page and server apps share the same way.
 * Everything shown is read from the app's record, which the Home keeps current while a deploy
 * runs: closing the dialog loses nothing, and every screen shows the same.
 */
function useShareActions(app: App, hostClient: HostClient) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const server = appIsServer(app);
  const hosted = app.hosted ?? null;
  const kind = hostedKind(app);
  const status = hosted ? hostedStatus(hosted) : null;
  const unavailable = appShareUnavailable(app);
  // A server app is never shown as open to anyone unless it has a cloud copy.
  const shared = appIsShared(app);
  const entry = shared ? app.access?.entries[0] : undefined;
  // A link opens a live cloud copy; one from before cloud copies opens the page app itself.
  const linkWorks = Boolean(entry) && (hosted ? Boolean(hosted.live) : !server);

  const run = async (
    words: { readonly label: string; readonly done: string; readonly happened: string },
    work: () => Promise<unknown>,
  ): Promise<boolean> => {
    if (busy) return false;
    setBusy(true);
    setError(null);
    try {
      await act(hostClient, words, work);
      return true;
    } catch (reason: unknown) {
      setError(failureWords(reason));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const deploy = (input: { persistentData?: boolean; env?: AppHostedEnvPatch } = {}) =>
    hostClient.deployHostedApp(app.appId, input);

  return {
    app,
    hostClient,
    busy,
    error,
    server,
    hosted,
    kind,
    status,
    shared,
    entry,
    unavailable,
    /** Whether the link opens the app now: its cloud copy is live. */
    linkWorks,
    /**
     * Whether the link can be copied: live, its first publish is starting, or it is asleep (an
     * archived copy keeps its link, which wakes when the person publishes again).
     */
    canCopyLink:
      linkWorks || (Boolean(entry) && (Boolean(hosted?.operation) || status === "archived")),
    choose(audience: "only-you" | "link") {
      if ((audience === "link") === shared) return;
      if (audience === "only-you") {
        void run(
          { label: "stop sharing this app", done: "stopped", happened: "sharing stopped" },
          () => hostClient.unshareApp(app.appId),
        );
        return;
      }
      // A link opens the cloud copy: publish one first when nothing is live or on its way. A copy
      // kept since the app was made private serves again at once; an archived one publishes anew.
      const needsDeploy = !hosted || status === "archived" || (!hosted.live && !hosted.operation);
      void run(
        { label: "share this app", done: "shared", happened: "this app was shared" },
        async () => {
          if (needsDeploy) await deploy();
          await hostClient.shareApp(app.appId);
        },
      );
    },
    redeploy(input?: { persistentData?: boolean; env?: AppHostedEnvPatch }): Promise<boolean> {
      return run(
        {
          label: "update this app's cloud copy",
          done: "started",
          happened: "the update started",
        },
        () => deploy(input),
      );
    },
    cancel() {
      void run(
        {
          label: "cancel this publish",
          done: "cancelled",
          happened: "the publish was cancelled",
        },
        () => hostClient.cancelHostedApp(app.appId),
      );
    },
    remove(after: () => void) {
      void run(
        {
          label: "delete this app's cloud copy",
          done: "deleted",
          happened: "the cloud copy was deleted",
        },
        async () => {
          await hostClient.removeHostedApp(app.appId);
          after();
        },
      );
    },
  };
}

function ShareAccess({
  share,
  onClose,
}: {
  readonly share: ShareActions;
  readonly onClose: () => void;
}) {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLButtonElement | null>(null);
  const { app, busy, shared, unavailable } = share;
  // A Home no one else can reach can still make an app private.
  const locked = busy || (unavailable !== null && !shared);
  const choose = (audience: "only-you" | "link") => {
    setOpen(false);
    share.choose(audience);
  };
  return (
    <div className="app-share__access">
      <span className={`app-share__mark${share.linkWorks ? " app-share__mark--live" : ""}`}>
        <Icon name={shared ? "globe" : "lock"} />
      </span>
      <div className="app-share__who">
        <button
          aria-expanded={open}
          aria-haspopup="menu"
          aria-label={`Who can open ${app.name}`}
          className="app-share__choice"
          disabled={locked}
          onClick={() => setOpen(!open)}
          ref={anchor}
          type="button"
        >
          {shared ? "Anyone with the link" : "Only you"}
          <Icon name="chevron-down" />
        </button>
        <ShareStatus onClose={onClose} share={share} />
      </div>
      {open && anchor.current ? (
        <Popover
          anchor={anchor.current}
          below
          className="popover--surface"
          label={`Who can open ${app.name}`}
          onClose={() => setOpen(false)}
        >
          <div className="picker__section">
            <AudienceRow
              chosen={!shared}
              icon="lock"
              label="Only you"
              onChoose={() => choose("only-you")}
            />
            <AudienceRow
              chosen={shared}
              icon="globe"
              label="Anyone with the link"
              onChoose={() => choose("link")}
            />
          </div>
        </Popover>
      ) : null}
    </div>
  );
}

function AudienceRow({
  chosen,
  icon,
  label,
  onChoose,
}: {
  readonly chosen: boolean;
  readonly icon: "lock" | "globe";
  readonly label: string;
  readonly onChoose: () => void;
}) {
  return (
    <button
      aria-checked={chosen}
      className="picker__row"
      onClick={onChoose}
      role="menuitemradio"
      type="button"
    >
      <span className="picker__check picker__check--icon">
        <Icon name={icon} />
      </span>
      <span className="picker__label">{label}</span>
      {chosen ? <Icon className="app-share__chosen" name="check" /> : null}
    </button>
  );
}

/** One line under the choice: what the link does now, and the one thing to do about it. */
function ShareStatus({
  share,
  onClose,
}: {
  readonly share: ShareActions;
  readonly onClose: () => void;
}) {
  const startTask = useStartTaskFor(share.hostClient);
  const { app, busy, hosted, status, shared, unavailable, error } = share;
  const operation = hosted?.operation ?? null;
  const elapsed = useElapsed(operation?.startedAt ?? null);
  const line = (children: ReactNode, tone?: "danger") => (
    <p className={tone ? "app-share__status app-share__status--danger" : "app-share__status"}>
      {children}
    </p>
  );
  if (error) return line(error, "danger");

  const action = (label: string, onClick: () => void) => (
    <button className="app-share__action" disabled={busy} onClick={onClick} type="button">
      {label}
    </button>
  );
  const sep = <span className="app-share__sep">·</span>;
  // A deploy on its way: the first publish counts up; an update names the version it brings.
  const progress =
    hosted && operation ? (
      <>
        <span className="spinner spinner--tiny" />
        {operation.cancelling
          ? "Cancelling…"
          : hosted.live
            ? `Updating to v${operation.sourceVersion}…`
            : `Publishing… ${elapsed}`}
        {operation.cancelling ? null : action("Cancel", () => share.cancel())}
      </>
    ) : null;
  const failed = hosted?.failure ? (
    <>
      <span className="app-share__failure" title={hosted.failure.message}>
        {hosted.live
          ? `v${hosted.failure.sourceVersion} failed`
          : failedWords[hosted.failure.stage]}
      </span>
      {action("Retry", () => void share.redeploy())}
      {action("Fix", () => {
        startTask(fixDraft(app, hosted));
        onClose();
      })}
    </>
  ) : null;

  if (!shared) {
    if (unavailable) return line(unavailable);
    const mine = "Only you can open it";
    if (progress)
      return line(
        <>
          {mine}
          {sep}
          {progress}
        </>,
      );
    if (failed)
      return line(
        <>
          {mine}
          {sep}
          {failed}
        </>,
      );
    if (hosted && status === "unshared") {
      // Made private: the cloud copy waits a while, so sharing again serves the same version.
      const until = day(hosted.cleanupAt);
      return line(
        <>
          {mine}
          {until ? (
            <>
              {sep}Cloud copy kept until {until}
            </>
          ) : null}
        </>,
      );
    }
    if (hosted && status === "archived") {
      const since = day(hosted.archivedAt);
      return line(
        <>
          {mine}
          {sep}
          {since ? `Archived ${since}` : "Archived"}
          {action("Publish again", () => share.choose("link"))}
        </>,
      );
    }
    return line(mine);
  }
  if (!hosted) return line("Anyone with the link can open it");

  const { live } = hosted;
  if (!live) {
    if (progress) return line(progress);
    if (failed) return line(failed);
    if (status === "archived") {
      // An idle copy was archived but its link stays: publishing again wakes the same link.
      const since = day(hosted.archivedAt);
      return line(
        <>
          {since ? `Link asleep since ${since}` : "Link asleep"}
          {action("Publish again", () => void share.redeploy())}
        </>,
      );
    }
    return line(<>Not live yet{action("Publish", () => void share.redeploy())}</>);
  }
  // Visitors keep the live version while a newer one publishes, so name it.
  return line(
    <>
      <span className="status-dot status-dot--ok" />
      {progress ? `Live v${live.sourceVersion}` : "Live"}
      {progress ? (
        <>
          {sep}
          {progress}
        </>
      ) : failed ? (
        <>
          {sep}
          {failed}
        </>
      ) : app.version > live.sourceVersion ? (
        action(`Update to v${app.version}`, () => void share.redeploy())
      ) : null}
    </>,
  );
}

function ShareFooter({
  share,
  onDone,
}: {
  readonly share: ShareActions;
  readonly onDone?: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const link = share.entry?.link;
  useEffect(() => {
    setCopied(false);
  }, [link]);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2_000);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <div className="app-share__footer">
      <button
        className="btn btn--small"
        disabled={!share.canCopyLink || !link}
        onClick={() => {
          if (!link) return;
          void copyText(link).then((done) => setCopied(done));
        }}
        type="button"
      >
        <Icon name={copied ? "check" : "link"} />
        {copied ? "Copied" : "Copy link"}
      </button>
      {onDone ? (
        <button className="btn btn--primary btn--small" onClick={onDone} type="button">
          Done
        </button>
      ) : null}
    </div>
  );
}

/**
 * The cloud copy's settings: a server's environment and whether its saved data lasts through
 * updates (which the app declares, so it is said, not chosen), and deleting the copy.
 */
function CloudSettings({
  share,
  onBack,
  initialConfirmDelete = false,
}: {
  readonly share: ShareActions;
  readonly onBack: () => void;
  readonly initialConfirmDelete?: boolean;
}) {
  const hosted = share.hosted!;
  const [adding, setAdding] = useState(false);
  const [key, setKey] = useState("");
  const [value, setValue] = useState("");
  const [confirming, setConfirming] = useState(initialConfirmDelete);
  useEffect(() => {
    if (initialConfirmDelete) setConfirming(true);
  }, [initialConfirmDelete]);
  const deploying = share.busy || hosted.operation !== null;
  const server = share.kind === "server";
  // An archived copy publishes only when the person shares it again, never from a setting.
  const archived = share.status === "archived";
  const keyCheck = AppHostedEnvKeySchema.safeParse(key);
  const validKey = keyCheck.success;
  const keyError =
    key.length > 0 && !validKey
      ? "Use uppercase letters, numbers, and underscores (reserved names aren't allowed)."
      : null;
  return (
    <div className="app-share">
      {server ? (
        <section className="app-share__section">
          <h3 className="app-share__heading">Environment</h3>
          {hosted.envKeys.map((name) => (
            <div className="app-share__env" key={name}>
              <code>{name}</code>
              <span className="app-share__secret">••••••</span>
              <button
                aria-label={`Remove ${name}`}
                className="icon-btn"
                disabled={deploying || archived}
                onClick={() => void share.redeploy({ env: { [name]: null } })}
                type="button"
              >
                <Icon name="close" />
              </button>
            </div>
          ))}
          {adding ? (
            <>
              <form
                className="app-share__env-form"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (!validKey || deploying || archived) return;
                  void share.redeploy({ env: { [key]: value } }).then((ok) => {
                    if (!ok) return;
                    setAdding(false);
                    setKey("");
                    setValue("");
                  });
                }}
              >
                <input
                  aria-label="Name"
                  autoFocus
                  className="field__input"
                  onChange={(event) => setKey(event.target.value.toUpperCase())}
                  placeholder="NAME"
                  value={key}
                />
                <input
                  aria-label="Value"
                  className="field__input"
                  onChange={(event) => setValue(event.target.value)}
                  placeholder="Value"
                  type="password"
                  value={value}
                />
                <button
                  className="btn btn--small"
                  disabled={!validKey || deploying || archived}
                  type="submit"
                >
                  Save
                </button>
              </form>
              {keyError ? (
                <p className="app-share__status app-share__status--danger">{keyError}</p>
              ) : null}
            </>
          ) : (
            <div>
              <button
                className="btn btn--ghost btn--small"
                disabled={deploying || archived}
                onClick={() => setAdding(true)}
                type="button"
              >
                <Icon name="plus" />
                Add
              </button>
            </div>
          )}
        </section>
      ) : null}
      {server ? (
        <section className="app-share__section">
          <h3 className="app-share__heading">Saved data</h3>
          <p className="app-share__note">
            {hosted.persistentData
              ? "What people save in this app, like accounts and uploads, stays when you update it."
              : "What people save in this app is cleared each time you update it."}{" "}
            The app decides this.
          </p>
        </section>
      ) : null}
      {confirming ? (
        <div className="app-share__confirm">
          <span>
            {server && hosted.persistentData
              ? "Delete the cloud copy and everything saved in it? Its links stop working."
              : "Delete the cloud copy? Its links stop working."}
          </span>
          <div className="app-share__confirm-actions">
            <button
              className="btn btn--ghost btn--small"
              onClick={() => setConfirming(false)}
              type="button"
            >
              Cancel
            </button>
            <button
              className="btn btn--danger btn--small"
              disabled={deploying}
              onClick={() => share.remove(onBack)}
              type="button"
            >
              Delete
            </button>
          </div>
        </div>
      ) : (
        <div>
          <button
            className="btn btn--ghost btn--small app-share__delete"
            disabled={deploying}
            onClick={() => setConfirming(true)}
            type="button"
          >
            Delete cloud copy
          </button>
        </div>
      )}
      {share.error ? (
        <p className="app-share__status app-share__status--danger">{share.error}</p>
      ) : null}
    </div>
  );
}

function CloudLogs({ app, hostClient }: { readonly app: App; readonly hostClient: HostClient }) {
  const [logs, setLogs] = useState<string | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const deploying = app.hosted?.operation !== null && app.hosted?.operation !== undefined;
  useEffect(() => {
    let current = true;
    void hostClient
      .getHostedAppLogs(app.appId)
      .then((result) => {
        if (!current) return;
        setError(null);
        setTruncated(result.truncated);
        setLogs(result.logs || "No logs yet.");
      })
      .catch(() => current && setError("Couldn't read the logs."));
    return () => {
      current = false;
    };
  }, [app.appId, hostClient, tick, deploying]);
  useEffect(() => {
    if (!deploying) return;
    const timer = setInterval(() => setTick((count) => count + 1), 5_000);
    return () => clearInterval(timer);
  }, [deploying]);
  return (
    <div className="app-share">
      <div className="app-share__confirm-actions">
        {truncated ? <span className="app-share__status">Showing the latest logs</span> : null}
        <button
          className="btn btn--ghost btn--small"
          onClick={() => setTick((count) => count + 1)}
          type="button"
        >
          Refresh
        </button>
      </div>
      {error ? (
        <p className="app-share__status app-share__status--danger">{error}</p>
      ) : (
        <pre className="app-share__logs">{logs ?? "Loading…"}</pre>
      )}
    </div>
  );
}

/** Who may open an app, and its cloud copy: opened by any control that names the app. */
export function AppShareDialog({
  app,
  hostClient,
  onClose,
}: {
  readonly app: App;
  readonly hostClient: HostClient;
  readonly onClose: () => void;
}) {
  const titleId = useId();
  const [view, setView] = useState<"share" | "settings" | "delete" | "logs">("share");
  const share = useShareActions(app, hostClient);
  const hosted = share.hosted;
  // Only a running server writes logs; a page or an archived copy has none to read.
  const logs = share.kind === "server" && share.status !== "archived";
  useEffect(() => {
    if (!hosted) setView("share");
  }, [hosted]);
  const shown = !hosted || (view === "logs" && !logs) ? "share" : view;
  const back = (title: string) => (
    <span className="app-share__back">
      <button aria-label="Back" className="icon-btn" onClick={() => setView("share")} type="button">
        <Icon name="chevron-left" />
      </button>
      {title}
    </span>
  );
  return (
    <Dialog
      actions={
        hosted && shown === "share" ? (
          <SurfaceMenu
            items={[
              { icon: "settings", label: "Settings", onSelect: () => setView("settings") },
              ...(logs
                ? [{ icon: "list" as const, label: "Logs", onSelect: () => setView("logs") }]
                : []),
              {
                danger: true,
                icon: "trash",
                label: "Delete cloud copy",
                onSelect: () => setView("delete"),
              },
            ]}
            label="More"
          />
        ) : null
      }
      footer={shown === "share" ? <ShareFooter onDone={onClose} share={share} /> : undefined}
      labelledBy={titleId}
      narrow
      onClose={onClose}
      title={
        shown === "settings" || shown === "delete"
          ? back("Settings")
          : shown === "logs"
            ? back("Logs")
            : `Share ${app.name}`
      }
    >
      {shown === "settings" || shown === "delete" ? (
        <CloudSettings
          initialConfirmDelete={shown === "delete"}
          onBack={() => setView("share")}
          share={share}
        />
      ) : shown === "logs" ? (
        <CloudLogs app={app} hostClient={hostClient} />
      ) : (
        <div className="app-share">
          <ShareAccess onClose={onClose} share={share} />
        </div>
      )}
    </Dialog>
  );
}

/** The share control for an app record the page already holds: a button that opens the dialog. */
export function AppShareButton({
  app,
  hostClient,
}: {
  readonly app: App;
  readonly hostClient: HostClient;
}) {
  const [open, setOpen] = useState(false);
  const shared = appIsShared(app);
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
        <AppShareDialog app={app} hostClient={hostClient} onClose={() => setOpen(false)} />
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
