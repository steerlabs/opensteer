import { usePageVisible } from "../../ui-utils.js";
import { useEffect, useState } from "react";
import {
  mutationIdempotencyKey,
  republishApp,
  restartHostedApp,
  unwrapRpcResult,
} from "@opensteer/client/host";
import { AppHostedEnvKeySchema, type AppHostedEnvPatch, type AppHostedView } from "@opensteer/core";
import type { InstalledPluginView } from "@opensteer/protocol";
import { useShell } from "../app-shell.js";
import { SharePanel } from "../apps/app-share.js";
import { Icon } from "../icon.js";
import { SettingsError } from "../settings/primitives.js";
import { act, failureWords } from "../use-action.js";

/**
 * The app's Sharing card: the same Share panel the app's tab opens, and below it what runs in the
 * cloud for a shared server.
 */
export function PluginSharing({
  data,
  reload,
}: {
  readonly data: InstalledPluginView;
  readonly reload: () => void;
}) {
  const { hostClient } = useShell();
  return (
    <section className="settings-group" aria-label="Sharing">
      <h2 className="settings-group__title">Sharing</h2>
      <div className="card plugin-sharing">
        {data.share ? (
          <SharePanel hostClient={hostClient} onChanged={reload} plugin={data} />
        ) : null}
        {data.hosted ? <CloudCopy data={data} hosted={data.hosted} reload={reload} /> : null}
      </div>
    </section>
  );
}

type CloudActions = ReturnType<typeof useCloudActions>;

function useCloudActions(data: InstalledPluginView, hosted: AppHostedView, reload: () => void) {
  const { hostClient } = useShell();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pluginId = data.plugin.id;
  const run = async (label: string, done: string, work: () => Promise<unknown>) => {
    if (busy) return false;
    setBusy(true);
    setError(null);
    try {
      await act(hostClient, { label, done }, work);
      return true;
    } catch (reason: unknown) {
      setError(failureWords(reason) ?? "That didn't work. Try again.");
      return false;
    } finally {
      reload();
      setBusy(false);
    }
  };
  return {
    busy,
    error,
    /** New settings ship with the version the link shows: the active one. */
    setEnv: (env: AppHostedEnvPatch) =>
      run("update the cloud copy", "started", () =>
        republishApp(hostClient, pluginId, data.plugin.version, env),
      ),
    restart: () =>
      run("restart the server", "started", () => restartHostedApp(hostClient, pluginId, hosted)),
    remove: () =>
      run("delete the cloud copy", "deleted", () =>
        hostClient.dispatch({
          type: "plugins.hosted.remove",
          idempotencyKey: mutationIdempotencyKey(`plugin-hosted-remove:${pluginId}`),
          pluginId,
        }),
      ),
  };
}

/** What runs in the cloud: a server's restart, settings, saved data and logs, and removing it. */
function CloudCopy({
  data,
  hosted,
  reload,
}: {
  readonly data: InstalledPluginView;
  readonly hosted: AppHostedView;
  readonly reload: () => void;
}) {
  const actions = useCloudActions(data, hosted, reload);
  const [showLogs, setShowLogs] = useState(false);
  const server = hosted.kind ? hosted.kind === "server" : data.plugin.server?.kind === "start";
  // One the Home refuses is only taken away, like one that is archived.
  const archived = hosted.status === "archived" || data.plugin.refused !== undefined;
  const current = hosted.releases?.current;
  return (
    <div className="plugin-sharing__cloud">
      <div className="plugin-sharing__cloud-head">
        <h3 className="plugin-sharing__heading">
          <Icon name="cloud" />
          Cloud copy
          {current ? (
            <span className="plugin-sharing__version">v{current.sourceVersion}</span>
          ) : null}
        </h3>
        {server && current && !hosted.operation && !archived ? (
          <button
            className="btn btn--ghost btn--small"
            disabled={actions.busy}
            onClick={() => void actions.restart()}
            type="button"
          >
            <Icon name="reload" />
            Restart
          </button>
        ) : null}
        {server && !archived ? (
          <button
            aria-expanded={showLogs}
            className="btn btn--ghost btn--small"
            onClick={() => setShowLogs(!showLogs)}
            type="button"
          >
            <Icon name="terminal" />
            Logs
          </button>
        ) : null}
      </div>
      <SettingsError message={actions.error} />
      {showLogs ? (
        <CloudLogs deploying={Boolean(hosted.operation)} pluginId={data.plugin.id} />
      ) : null}
      <CloudSettings actions={actions} archived={archived} hosted={hosted} server={server} />
    </div>
  );
}

function CloudSettings({
  actions,
  archived,
  hosted,
  server,
}: {
  readonly actions: CloudActions;
  readonly archived: boolean;
  readonly hosted: AppHostedView;
  readonly server: boolean;
}) {
  const [adding, setAdding] = useState(false);
  const [key, setKey] = useState("");
  const [value, setValue] = useState("");
  const [confirming, setConfirming] = useState(false);
  const saved = Boolean(hosted.releases?.hasVolume) || hosted.persistentData;
  const deploying = actions.busy || hosted.operation !== null;
  const keyCheck = AppHostedEnvKeySchema.safeParse(key);
  const validKey = keyCheck.success;
  const keyError =
    key.length > 0 && !validKey
      ? "Use uppercase letters, numbers, and underscores (reserved names aren't allowed)."
      : null;
  return (
    <>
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
                onClick={() => void actions.setEnv({ [name]: null })}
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
                  void actions.setEnv({ [key]: value }).then((ok) => {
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
                  className="text-input"
                  onChange={(event) => setKey(event.target.value.toUpperCase())}
                  placeholder="NAME"
                  value={key}
                />
                <input
                  aria-label="Value"
                  className="text-input"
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
              onClick={() => void actions.remove()}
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
    </>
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
  const visible = usePageVisible();
  const [logs, setLogs] = useState<string | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!visible) return;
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
  }, [pluginId, hostClient, tick, deploying, visible]);
  useEffect(() => {
    if (!deploying || !visible) return;
    const timer = setInterval(() => setTick((count) => count + 1), 5_000);
    return () => clearInterval(timer);
  }, [deploying, visible]);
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
