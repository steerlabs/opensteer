import { useEffect, useState, type ReactNode } from "react";
import {
  appIsShared,
  publishAppVersion,
  shareAppWithLink,
  activateAppRelease,
  mutationIdempotencyKey,
  unwrapRpcResult,
} from "@opensteer/client/host";
import {
  AppHostedEnvKeySchema,
  type AppHostedBlocker,
  type AppHostedEnvPatch,
  type AppHostedStage,
  type AppHostedView,
} from "@opensteer/core";
import type { InstalledPluginView, PluginSummaryView } from "@opensteer/protocol";
import { copyText } from "@opensteer/shared/clipboard";
import { useShell } from "../app-shell.js";
import { Icon } from "../icon.js";
import { SettingsError } from "../settings/primitives.js";
import { useStartTaskFor } from "../start-task-draft.js";
import { act, failureWords } from "../use-action.js";

type HostedStatus = NonNullable<AppHostedView["status"]>;
type ShareActions = ReturnType<typeof useShareActions>;

function useShareActions(data: InstalledPluginView, reload: () => void) {
  const { hostClient } = useShell();
  const { hosted, plugin, share } = data;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const hostedServer = hosted?.kind ? hosted.kind !== "static" : data.server?.kind === "start";
  const status = hosted ? hostedStatus(hosted) : null;
  const entry = share?.entries[0];
  const shared = appIsShared(data);
  const unavailable =
    hosted || share?.hostedAvailable ? null : unavailableWords(share?.hostedBlocker);

  const run = async (
    label: string,
    done: string,
    work: () => Promise<unknown>,
  ): Promise<boolean> => {
    if (busy) return false;
    setBusy(true);
    setError(null);
    try {
      await act(hostClient, { label, done }, work);
      return true;
    } catch (reason: unknown) {
      setError(failureWords(reason));
      return false;
    } finally {
      reload();
      setBusy(false);
    }
  };

  const deploy = (env?: AppHostedEnvPatch, version = plugin.version) =>
    !env
      ? publishAppVersion(hostClient, plugin.id, version, hosted, "publish")
      : hostClient.dispatch({
          type: "plugins.hosted.deploy",
          idempotencyKey: mutationIdempotencyKey(`plugin-hosted-deploy:${plugin.id}`),
          pluginId: plugin.id,
          ...(version !== null ? { version } : {}),
          ...(env ? { env } : {}),
        });

  return {
    plugin,
    hostClient,
    busy,
    error,
    hosted,
    hostedServer,
    status,
    shared,
    entry,
    unavailable,
    canCopyLink: Boolean(
      entry && (hosted?.live || hosted?.operation || !hosted || status === "archived"),
    ),
    choose(audience: "only-you" | "link") {
      if ((audience === "link") === shared) return;
      if (audience === "only-you") {
        void run("stop sharing this plugin", "stopped", () =>
          hostClient.dispatch({
            type: "plugins.share.revoke",
            idempotencyKey: mutationIdempotencyKey(`plugin-share-revoke:${plugin.id}`),
            pluginId: plugin.id,
          }),
        );
        return;
      }
      void run("share this plugin", "shared", () =>
        shareAppWithLink(hostClient, plugin.id, plugin.version, hosted),
      );
    },
    useRelease(which: "current" | "previous") {
      if (!hosted) return;
      return run("update the cloud copy", "started", () =>
        activateAppRelease(hostClient, plugin.id, hosted, which),
      );
    },
    test() {
      return run("test the server privately", "started", () =>
        publishAppVersion(hostClient, plugin.id, plugin.version, hosted, "test"),
      );
    },
    redeploy(input?: { env: AppHostedEnvPatch }) {
      return run("update the cloud copy", "started", () =>
        deploy(input?.env, input && hosted?.live ? hosted.live.sourceVersion : plugin.version),
      );
    },
    cancel() {
      void run("cancel this publish", "cancelled", () =>
        hostClient.dispatch({
          type: "plugins.hosted.cancel",
          idempotencyKey: mutationIdempotencyKey(`plugin-hosted-cancel:${plugin.id}`),
          pluginId: plugin.id,
          removeIfNeverLive: true,
        }),
      );
    },
    remove() {
      void run("delete the cloud copy", "deleted", () =>
        hostClient.dispatch({
          type: "plugins.hosted.remove",
          idempotencyKey: mutationIdempotencyKey(`plugin-hosted-remove:${plugin.id}`),
          pluginId: plugin.id,
        }),
      );
    },
  };
}

export function PluginSharing({
  data,
  reload,
}: {
  readonly data: InstalledPluginView;
  readonly reload: () => void;
}) {
  const share = useShareActions(data, reload);
  const [showLogs, setShowLogs] = useState(false);
  const link = share.entry?.link;
  const [copiedLink, setCopiedLink] = useState<string | null>(null);
  useEffect(() => {
    if (!copiedLink) return;
    const timer = setTimeout(() => setCopiedLink(null), 2_000);
    return () => clearTimeout(timer);
  }, [copiedLink]);
  const preview = share.hosted?.releases?.preview;
  const version = share.plugin.version;
  const hasLogs = share.hosted && share.hostedServer && share.status !== "archived";
  return (
    <section className="settings-group" aria-label="Sharing">
      <h2 className="settings-group__title">Sharing</h2>
      <div className="card plugin-sharing">
        <ShareStatus share={share} />
        {data.share ? (
          <div className="form-actions">
            <button
              className="btn btn--small"
              disabled={
                share.busy ||
                (!share.shared &&
                  (share.unavailable !== null ||
                    (!share.hosted?.live && preview?.state === "checking")))
              }
              onClick={() => share.choose(share.shared ? "only-you" : "link")}
              type="button"
            >
              {share.shared ? "Stop sharing" : "Share with a link"}
            </button>
            {share.hostedServer &&
            !share.unavailable &&
            !share.hosted?.operation &&
            version !== null &&
            version !== share.hosted?.live?.sourceVersion ? (
              preview?.sourceVersion === version && preview.state === "verified" ? (
                <span className="plugin-sharing__status">v{version} passed its private check</span>
              ) : (
                <button
                  className="btn btn--small"
                  disabled={share.busy}
                  type="button"
                  title="Build and test with disposable data and no live secrets"
                  onClick={() => void share.test()}
                >
                  Test v{version} privately
                </button>
              )
            ) : null}
            {!share.shared &&
            !share.unavailable &&
            !share.hosted?.operation &&
            share.plugin.version !== null &&
            share.plugin.version !== share.hosted?.live?.sourceVersion ? (
              <button
                className="btn btn--small"
                disabled={share.busy}
                type="button"
                onClick={() => void share.redeploy()}
              >
                Publish v{share.plugin.version} privately
              </button>
            ) : null}
            {link ? (
              <button
                className="btn btn--small"
                disabled={!share.canCopyLink}
                onClick={() => void copyText(link).then((ok) => ok && setCopiedLink(link))}
                type="button"
              >
                <Icon name={copiedLink === link ? "check" : "link"} />
                {copiedLink === link ? "Copied" : "Copy link"}
              </button>
            ) : null}
          </div>
        ) : null}
        {share.hosted ? <CloudSettings share={share} /> : null}
        {hasLogs ? (
          <div>
            <button
              aria-expanded={showLogs}
              className="btn btn--small"
              onClick={() => setShowLogs(!showLogs)}
              type="button"
            >
              {showLogs ? "Hide logs" : "Logs"}
            </button>
            {showLogs ? (
              <CloudLogs pluginId={data.plugin.id} deploying={Boolean(share.hosted?.operation)} />
            ) : null}
          </div>
        ) : null}
      </div>
    </section>
  );
}

/** Why sharing is off, as the Host names it; a Host from before it named one gets both reasons. */
function unavailableWords(blocker: AppHostedBlocker | undefined): string {
  if (blocker === "signed-out") return "Sign in to your Opensteer Account to share this plugin.";
  if (blocker === "unavailable") return "Sharing isn’t available right now. Try again later.";
  return "Sharing uses Opensteer’s cloud and requires an Opensteer Account.";
}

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
function fixDraft(plugin: PluginSummaryView, hosted: AppHostedView): string {
  const failure = hosted.failure!;
  return [
    `The cloud copy of my plugin "${plugin.name}" (v${failure.sourceVersion}) failed: ${failedWords[failure.stage].toLowerCase()}. Fix the plugin, publish it again, and update its cloud copy.`,
    "",
    "```",
    failure.message,
    "```",
  ].join("\n");
}

function ShareStatus({ share }: { readonly share: ShareActions }) {
  const startTask = useStartTaskFor(share.hostClient);
  const { plugin, busy, hosted, status, shared, unavailable, error } = share;
  const operation = hosted?.operation ?? null;
  const elapsed = useElapsed(operation?.startedAt ?? null);
  const line = (children: ReactNode, tone?: "danger") => (
    <p
      className={
        tone ? "plugin-sharing__status plugin-sharing__status--danger" : "plugin-sharing__status"
      }
    >
      {children}
    </p>
  );
  if (error) return line(error, "danger");

  const action = (label: string, onClick: () => void) => (
    <button className="plugin-sharing__action" disabled={busy} onClick={onClick} type="button">
      {label}
    </button>
  );
  const sep = <span className="plugin-sharing__sep">·</span>;
  // A deploy on its way: the first publish counts up; an update names the version it brings.
  const progress =
    hosted && operation ? (
      <>
        <span className="spinner spinner--tiny" />
        {operation.cancelling
          ? "Cancelling…"
          : hosted.releases?.preview?.state === "checking"
            ? `Testing v${operation.sourceVersion} privately…`
            : hosted.live
              ? `Updating to v${operation.sourceVersion}…`
              : `Publishing… ${elapsed}`}
        {operation.cancelling ? null : action("Cancel", () => share.cancel())}
      </>
    ) : null;
  const failed = hosted?.failure ? (
    <>
      <span className="plugin-sharing__failure" title={hosted.failure.message}>
        {hosted.live
          ? `v${hosted.failure.sourceVersion} failed`
          : failedWords[hosted.failure.stage]}
      </span>
      {hosted.releases?.preview?.state === "failed"
        ? null
        : action("Retry", () => void share.redeploy())}
      {action("Fix", () => {
        startTask(fixDraft(plugin, hosted));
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
          {action("Publish again", () =>
            hosted.releases?.current ? void share.useRelease("current") : void share.redeploy(),
          )}
        </>,
      );
    }
    return line(mine);
  }
  if (!hosted) return line("Anyone with the link can open the page");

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
          {action("Publish again", () =>
            hosted.releases?.current ? void share.useRelease("current") : void share.redeploy(),
          )}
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
      ) : plugin.version !== null && plugin.version > live.sourceVersion ? (
        action(`Update to v${plugin.version}`, () => void share.redeploy())
      ) : null}
    </>,
  );
}

function CloudSettings({ share }: { readonly share: ShareActions }) {
  const hosted = share.hosted!;
  const [adding, setAdding] = useState(false);
  const [key, setKey] = useState("");
  const [value, setValue] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [rollback, setRollback] = useState<string | null>(null);
  const { current, previous, hasVolume } = hosted.releases ?? {};
  const saved = hasVolume || hosted.persistentData;
  const deploying = share.busy || hosted.operation !== null;
  const server = share.hostedServer;
  // An archived copy publishes only when the person shares it again, never from a setting.
  const archived = share.status === "archived";
  const keyCheck = AppHostedEnvKeySchema.safeParse(key);
  const validKey = keyCheck.success;
  const keyError =
    key.length > 0 && !validKey
      ? "Use uppercase letters, numbers, and underscores (reserved names aren't allowed)."
      : null;
  return (
    <div className="plugin-sharing">
      {current && !hosted.operation ? (
        <section className="plugin-sharing__section">
          <h3 className="plugin-sharing__heading">
            {archived ? "Archived" : "Cloud copy"} · v{current.sourceVersion}
          </h3>
          <div className="form-actions">
            {current.kind === "server" ? (
              <button
                className="btn btn--small"
                disabled={deploying}
                type="button"
                onClick={() => void share.useRelease("current")}
              >
                {archived ? "Restore server" : "Restart server"}
              </button>
            ) : null}
            {previous ? (
              rollback === current.id ? (
                <>
                  <p className="plugin-sharing__note">
                    This replaces the cloud code. Saved data stays current. Check that v
                    {previous.sourceVersion} can read it.
                  </p>
                  <button
                    className="btn btn--small"
                    disabled={deploying}
                    type="button"
                    onClick={() => {
                      setRollback(null);
                      void share.useRelease("previous");
                    }}
                  >
                    Confirm rollback
                  </button>
                  <button
                    className="btn btn--small"
                    type="button"
                    onClick={() => setRollback(null)}
                  >
                    Cancel
                  </button>
                </>
              ) : (
                <button
                  className="btn btn--small"
                  disabled={deploying}
                  type="button"
                  onClick={() => setRollback(current.id)}
                >
                  Roll back to v{previous.sourceVersion}
                </button>
              )
            ) : null}
          </div>
        </section>
      ) : null}
      {server ? (
        <section className="plugin-sharing__section">
          <h3 className="plugin-sharing__heading">Environment</h3>
          {hosted.envKeys.map((name) => (
            <div className="plugin-sharing__env" key={name}>
              <code>{name}</code>
              <span className="plugin-sharing__secret">••••••</span>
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
                className="plugin-sharing__env-form"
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
                <p className="plugin-sharing__status plugin-sharing__status--danger">{keyError}</p>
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
      {server || saved ? (
        <section className="plugin-sharing__section">
          <h3 className="plugin-sharing__heading">Saved data</h3>
          <p className="plugin-sharing__note">
            {hosted.persistentData
              ? "What people save in this plugin, like accounts and uploads, stays when you update it."
              : saved
                ? "The saved disk is detached and may still incur storage charges. Publishing with persistent storage reconnects it."
                : "What people save in this plugin is cleared each time you update it."}
          </p>
        </section>
      ) : null}
      {confirming ? (
        <div className="plugin-sharing__confirm">
          <span>
            {saved
              ? "Delete the cloud copy and everything saved in it? Its links stop working."
              : "Delete the cloud copy? Its links stop working."}
          </span>
          <div className="plugin-sharing__confirm-actions">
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
              onClick={() => share.remove()}
              type="button"
            >
              Delete
            </button>
          </div>
        </div>
      ) : (
        <div>
          <button
            className="btn btn--ghost btn--small plugin-sharing__delete"
            disabled={deploying}
            onClick={() => setConfirming(true)}
            type="button"
          >
            Delete cloud copy
          </button>
        </div>
      )}
    </div>
  );
}

function CloudLogs({
  pluginId,
  deploying,
}: {
  readonly pluginId: string;
  readonly deploying: boolean;
}) {
  const { hostClient } = useShell();
  const [logs, setLogs] = useState<string | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let current = true;
    void hostClient.rpc["plugins.hosted.logs"]({ pluginId })
      .then(unwrapRpcResult)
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
  }, [pluginId, hostClient, tick, deploying]);
  useEffect(() => {
    if (!deploying) return;
    const timer = setInterval(() => setTick((count) => count + 1), 5_000);
    return () => clearInterval(timer);
  }, [deploying]);
  return (
    <div className="plugin-sharing">
      <div className="plugin-sharing__confirm-actions">
        {truncated ? <span className="plugin-sharing__status">Showing the latest logs</span> : null}
        <button
          className="btn btn--ghost btn--small"
          onClick={() => setTick((count) => count + 1)}
          type="button"
        >
          Refresh
        </button>
      </div>
      <SettingsError message={error} />
      {!error || logs ? <pre className="plugin-sharing__logs">{logs ?? "Loading…"}</pre> : null}
    </div>
  );
}
