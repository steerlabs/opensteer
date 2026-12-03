import { useId, useState } from "react";
import type { HostClient } from "@opensteer/client/host";
import { useApp } from "@opensteer/client/react";
import {
  AppHostedEnvSchema,
  AppIdSchema,
  type App,
  type AppAccessGrantor,
  type AppHostedEnv,
} from "@opensteer/core";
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

/** A server app can only be shared once a copy is hosted in Opensteer's cloud. */
const canBeShared = (app: App) => !isServer(app) || app.hosted != null;

/** Why an app cannot be shared now, in the person's words; null when it can. */
export function appShareUnavailable(app: App): string | null {
  if (isServer(app)) {
    if (app.hosted) return null;
    if (app.access?.hostedAvailable) return null;
    return "Only page apps can be shared for now: this app runs a server on your computer.";
  }
  if (app.access && !app.access.available)
    return "Other people can't reach this Home, so its apps can't be shared.";
  return null;
}

/** The small mark wherever apps are listed: said only when someone other than you may open it. */
export function AppSharedMark({ app }: { readonly app: App }) {
  return app.shared && canBeShared(app) ? (
    <span className="chip chip--accent">Anyone with the link</span>
  ) : null;
}

const grantorWords: Record<AppAccessGrantor["kind"], string> = {
  person: "you",
  "your-own-agent": "an agent",
  automation: "an automation",
};
const when = (iso: string) =>
  new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

function parseEnvLines(raw: string): AppHostedEnv | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const env: Record<string, string> = {};
  for (const line of trimmed.split(/\r?\n/u)) {
    const clean = line.trim();
    if (!clean || clean.startsWith("#")) continue;
    const eq = clean.indexOf("=");
    if (eq <= 0) {
      throw new Error(`Invalid environment line "${clean}". Use KEY=value.`);
    }
    const key = clean.slice(0, eq).trim();
    const value = clean.slice(eq + 1);
    env[key] = value;
  }
  const parsed = AppHostedEnvSchema.safeParse(env);
  if (!parsed.success) {
    throw new Error(parsed.error.issues[0]?.message ?? "Invalid environment variables.");
  }
  return parsed.data;
}

/**
 * Who may open an app: "Only you" or "Anyone with the link". Turning it on shares the app and
 * shows its link to copy; turning it off ends every link, so the app is private again.
 *
 * Server apps stay local on the person's computer by default. When cloud hosting is available,
 * the person can host an isolated cloud copy here and share links to that cloud copy without
 * exposing their computer.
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
  const [persistentData, setPersistentData] = useState(app.hosted?.persistentData ?? false);
  const [showEnvEditor, setShowEnvEditor] = useState(false);
  const [envText, setEnvText] = useState("");
  const [logs, setLogs] = useState<string | null>(null);
  const [loadingLogs, setLoadingLogs] = useState(false);

  const server = isServer(app);
  const hosted = app.hosted ?? null;
  const hostedAvailable = app.access?.hostedAvailable === true;
  const unavailable = appShareUnavailable(app);
  const entries = app.access?.entries ?? [];
  // A server app is never shown as open to anyone unless it has an active cloud deployment.
  const shared = app.shared === true && canBeShared(app);
  const entry = shared ? entries[0] : undefined;
  const needsHostFirst = server && !hosted && hostedAvailable;
  const updateAvailable = hosted !== null && app.version > hosted.sourceVersion;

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

  const deployHosted = (andShare: boolean) => {
    if (busy) return;
    let parsedEnv: AppHostedEnv | undefined;
    try {
      parsedEnv = showEnvEditor ? parseEnvLines(envText) : undefined;
    } catch (parseErr) {
      setError(parseErr instanceof Error ? parseErr.message : "Invalid environment variables.");
      return;
    }
    setBusy(true);
    setError(null);
    void act(
      hostClient,
      {
        label: hosted ? "update this hosted app" : "host this app in the cloud",
        done: hosted ? "updated" : "hosted",
        happened: hosted ? "this hosted app was updated" : "this app was hosted in the cloud",
      },
      async () => {
        await hostClient.deployHostedApp(app.appId, {
          persistentData,
          ...(parsedEnv !== undefined ? { env: parsedEnv } : {}),
        });
        if (andShare && !shared) {
          await hostClient.shareApp(app.appId);
        }
      },
    )
      .then(() => {
        if (showEnvEditor) {
          setEnvText("");
          setShowEnvEditor(false);
        }
      })
      .catch((reason: unknown) => setError(failureWords(reason)))
      .finally(() => setBusy(false));
  };

  const stopHosted = () => {
    if (busy || !hosted) return;
    setBusy(true);
    setError(null);
    void act(
      hostClient,
      {
        label: "stop this hosted app",
        done: "stopped",
        happened: "this hosted app stopped",
      },
      async () => {
        await hostClient.stopHostedApp(app.appId);
      },
    )
      .catch((reason: unknown) => setError(failureWords(reason)))
      .finally(() => setBusy(false));
  };

  const removeHosted = () => {
    if (busy || !hosted) return;
    setBusy(true);
    setError(null);
    void act(
      hostClient,
      {
        label: "remove this hosted app from the cloud",
        done: "removed",
        happened: "this hosted app was removed from the cloud",
      },
      async () => {
        await hostClient.removeHostedApp(app.appId);
      },
    )
      .then(() => setLogs(null))
      .catch((reason: unknown) => setError(failureWords(reason)))
      .finally(() => setBusy(false));
  };

  const toggleLogs = () => {
    if (logs !== null) {
      setLogs(null);
      return;
    }
    setLoadingLogs(true);
    setError(null);
    void hostClient
      .getHostedAppLogs(app.appId)
      .then((result) => setLogs(result.logs || "No logs yet."))
      .catch((reason: unknown) => setError(failureWords(reason)))
      .finally(() => setLoadingLogs(false));
  };

  return (
    <div className="app-share">
      <SegmentedControl<Audience>
        ariaLabel={`Who can open ${app.name}`}
        // A Home no one else can reach can still make an app private; unhosted servers must host first.
        disabled={busy || ((unavailable !== null || needsHostFirst) && !shared)}
        onChange={change}
        options={audiences}
        value={shared ? "link" : "only-you"}
      />
      {unavailable ? <p className="field__hint">{unavailable}</p> : null}

      {needsHostFirst ? (
        <div className="app-share__cloud">
          <p className="field__hint">
            This app runs a server on your computer. Host an isolated copy in Opensteer’s cloud to
            share it safely without exposing your computer.
          </p>
          <label className="field__checkbox">
            <input
              checked={persistentData}
              disabled={busy}
              onChange={(event) => setPersistentData(event.target.checked)}
              type="checkbox"
            />
            <span>Keep ./data files across redeploys</span>
          </label>
          <div className="app-share__actions">
            <button
              className="btn btn--primary btn--small"
              disabled={busy}
              onClick={() => deployHosted(true)}
              type="button"
            >
              {busy ? "Deploying…" : "Host in cloud & share"}
            </button>
            <button
              className="btn btn--ghost btn--small"
              disabled={busy}
              onClick={() => setShowEnvEditor((open) => !open)}
              type="button"
            >
              {showEnvEditor ? "Hide env vars" : "Environment variables"}
            </button>
          </div>
          {showEnvEditor ? (
            <textarea
              aria-label="Hosted environment variables"
              className="field__textarea"
              disabled={busy}
              onChange={(event) => setEnvText(event.target.value)}
              placeholder={"KEY=value\nOPENSTEER_WEBHOOK_URL=https://..."}
              rows={3}
              value={envText}
            />
          ) : null}
        </div>
      ) : null}

      {hosted ? (
        <div className="app-share__cloud">
          <p className="field__hint">
            Hosted in Opensteer’s cloud ({hosted.state} · v{hosted.sourceVersion}
            {hosted.persistentData ? " · persistent ./data" : ""}
            {hosted.envKeys.length
              ? ` · ${hosted.envKeys.length} env var${hosted.envKeys.length === 1 ? "" : "s"}`
              : ""}
            ).
            {updateAvailable ? ` Local version v${app.version} is newer.` : ""}
          </p>
          {hosted.lastError ? (
            <p className="notice notice--error" role="alert">
              <Icon name="alert-circle" />
              <span>{hosted.lastError}</span>
            </p>
          ) : null}
          <div className="app-share__actions">
            <button
              className="btn btn--small"
              disabled={busy}
              onClick={() => deployHosted(false)}
              type="button"
            >
              {busy ? "Updating…" : updateAvailable ? `Update to v${app.version}` : "Redeploy"}
            </button>
            <button
              className="btn btn--ghost btn--small"
              disabled={busy || loadingLogs}
              onClick={toggleLogs}
              type="button"
            >
              {loadingLogs ? "Loading…" : logs !== null ? "Hide logs" : "Logs"}
            </button>
            <button
              className="btn btn--ghost btn--small"
              disabled={busy}
              onClick={() => setShowEnvEditor((open) => !open)}
              type="button"
            >
              {showEnvEditor ? "Hide env" : "Env vars"}
            </button>
            {hosted.state === "running" ? (
              <button
                className="btn btn--ghost btn--small"
                disabled={busy}
                onClick={stopHosted}
                type="button"
              >
                Stop cloud
              </button>
            ) : null}
            <button
              className="btn btn--ghost btn--small"
              disabled={busy}
              onClick={removeHosted}
              type="button"
            >
              Remove cloud
            </button>
          </div>
          {showEnvEditor ? (
            <textarea
              aria-label="Hosted environment variables"
              className="field__textarea"
              disabled={busy}
              onChange={(event) => setEnvText(event.target.value)}
              placeholder={"Replaces saved env vars on redeploy\nKEY=value"}
              rows={3}
              value={envText}
            />
          ) : null}
          {logs !== null ? <pre className="app-share__logs">{logs}</pre> : null}
        </div>
      ) : null}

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
  const shared = app.shared === true && canBeShared(app);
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
