import { useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { unwrapRpcResult } from "@opensteer/client/host";
import { uiSafeModeCookie, type UiBuild, type UiPlatform } from "@opensteer/protocol";
import { desktopBridge } from "../../../desktop/desktop-bridge.js";
import { useShell } from "../../app-shell.js";
import { Icon } from "../../icon.js";
import { failureWords } from "../../use-action.js";
import { taskPath } from "../../workspace/navigation.js";
import { SettingsDisclosure, SettingsError, SettingsRow } from "../primitives.js";
import { useSettingsRead } from "../use-settings-read.js";

const platforms = [
  ["web", "Web"],
  ["mobile", "Phone"],
] as const;

function buildTitle(build: UiBuild): string {
  return `Build ${build.buildId.slice(4, 12)}`;
}

/** What the platform's line says about the interface in use. */
function interfaceDetail(platform: UiPlatform, active: UiBuild | null): string {
  if (!active) return "Standard";
  if (!active.compatible)
    return platform === "mobile"
      ? "Standard is active. This Opensteer doesn't read the selected layout's version."
      : "Standard is active. The selected build needs to be rebuilt for this Opensteer.";
  return active.behind
    ? `Active: ${buildTitle(active)}, built for an earlier Opensteer.`
    : `Active: ${buildTitle(active)}`;
}

const settingsPath = "/settings/general#settings-general-interface";

function inSafeMode(): boolean {
  return document.cookie.split(/; */u).includes(`${uiSafeModeCookie}=1`);
}

/** The Home's interface builds, read again whenever another client publishes or switches one. */
function useUiState(enabled = true) {
  const { hostClient } = useShell();
  return useSettingsRead(
    async () => (enabled ? unwrapRpcResult(await hostClient.rpc["ui.get"]({})) : null),
    enabled ? "ui-builds" : "ui-builds:off",
    false,
    undefined,
    "interface builds",
    enabled ? "settings" : undefined,
  );
}

/**
 * Refreshes a web browser tab immediately when the Home's served web interface
 * changes (e.g. `ui.publish`, `ui.activate`, or Disconnect revert). Skipped in
 * safe mode and in the Desktop app, where Desktop main owns switching origins.
 */
export function useWebInterfaceRefresh(onReload: () => void = () => window.location.reload()) {
  const { hostClient } = useShell();
  const safeMode = inSafeMode();
  const served = /^https?:$/u.test(window.location.protocol) && desktopBridge() === null;
  const read = useUiState(served && !safeMode);
  const active = read.data?.platforms.web.active;
  const servedBuildId = active?.compatible ? active.buildId : null;
  const baselineRef = useRef<{
    readonly hostClient: typeof hostClient;
    readonly buildId: string | null;
  } | null>(null);
  const reloadingRef = useRef(false);
  const reloadRef = useRef(onReload);
  reloadRef.current = onReload;

  useEffect(() => {
    if (!served || safeMode || !read.data || reloadingRef.current) return;
    const baseline = baselineRef.current;
    if (baseline === null || baseline.hostClient !== hostClient) {
      baselineRef.current = { hostClient, buildId: servedBuildId };
      return;
    }
    if (baseline.buildId !== servedBuildId) {
      reloadingRef.current = true;
      reloadRef.current();
    }
  }, [hostClient, read.data, safeMode, served, servedBuildId]);
}

export function WebInterfaceRefresh({
  onReload,
}: {
  readonly onReload?: () => void;
} = {}) {
  useWebInterfaceRefresh(onReload);
  return null;
}

/**
 * Shown by the standard web interface wherever it is open when it stands in for a published one:
 * because this browser is in safe mode, or because the active build was made for an older Home.
 */
export function StandardInterfaceNotice() {
  const safeMode = inSafeMode();
  const served = /^https?:$/u.test(window.location.protocol) && desktopBridge() === null;
  const read = useUiState(served && !safeMode);
  const [dismissed, setDismissed] = useState(false);
  const active = read.data?.platforms.web.active;
  const outdated = active ? !active.compatible : false;
  if (!served || dismissed || (!safeMode && !outdated)) return null;
  return (
    <div className="notice shell-operation" role="status">
      <Icon name="alert-circle" />
      <div className="shell-operation__body">
        <p className="shell-operation__detail">
          {safeMode
            ? "Safe mode: this browser shows the standard interface."
            : "Your interface was built for an earlier Opensteer, so the standard one is shown until it is updated."}
        </p>
      </div>
      <div className="shell-operation__actions">
        {safeMode ? (
          <a className="btn btn--small" href="/?safe-mode=0">
            Leave safe mode
          </a>
        ) : (
          <Link className="btn btn--small" to={settingsPath}>
            Open Interface settings
          </Link>
        )}
        <button
          aria-label="Dismiss"
          className="btn btn--small btn--ghost"
          onClick={() => setDismissed(true)}
          type="button"
        >
          <Icon name="close" />
        </button>
      </div>
    </div>
  );
}

export function InterfaceGroup() {
  const { hostClient } = useShell();
  const read = useUiState();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const safeMode = inSafeMode();

  async function activate(platform: UiPlatform, buildId: string | null) {
    setSaving(true);
    setError(null);
    try {
      await hostClient.dispatch({
        type: "ui.activate",
        idempotencyKey: `ui-activate:${crypto.randomUUID()}`,
        platform,
        buildId,
      });
      if (
        platform === "web" &&
        !safeMode &&
        desktopBridge() === null &&
        /^(http|https):$/u.test(window.location.protocol)
      ) {
        window.location.reload();
      } else {
        read.reload();
      }
    } catch (caught) {
      setError(failureWords(caught) ?? "Could not switch the interface.");
    } finally {
      setSaving(false);
    }
  }

  // A task of yours rebuilds the web build on this Opensteer; the one in use stays until it publishes.
  async function update() {
    setSaving(true);
    setError(null);
    try {
      await hostClient.dispatch({
        type: "ui.update",
        idempotencyKey: `ui-update:${crypto.randomUUID()}`,
        platform: "web",
      });
      read.reload();
    } catch (caught) {
      setError(failureWords(caught) ?? "Could not start the update.");
    } finally {
      setSaving(false);
    }
  }

  const data = read.data;
  if (!data) return read.error ? <SettingsError message={read.error} /> : null;
  const activeBuilds = platforms.map(([platform]) => data.platforms[platform].active);
  const outdated = activeBuilds.some((build) => build && (!build.compatible || build.behind));
  const updating = platforms.some(([platform]) => data.platforms[platform].updateTaskId);
  const status = safeMode
    ? "Safe mode"
    : outdated
      ? "Needs attention"
      : updating
        ? "Updating…"
        : activeBuilds.some(Boolean)
          ? "Custom"
          : "Standard";
  return (
    <SettingsDisclosure
      id="settings-general-interface"
      title="Interface"
      icon="devices"
      status={status}
      attention={safeMode || outdated || updating || !!read.error || !!error}
    >
      {safeMode ? (
        <SettingsRow
          title="Safe mode is on"
          detail="This browser is using the standard interface."
          action={
            <a className="btn" href="/?safe-mode=0">
              Leave safe mode
            </a>
          }
        />
      ) : null}
      {platforms.map(([platform, title]) => {
        const { active, builds, updateTaskId } = data.platforms[platform];
        return (
          <div key={platform}>
            <SettingsRow
              title={title}
              detail={
                <>
                  {interfaceDetail(platform, active)}
                  {updateTaskId ? (
                    <>
                      {" "}
                      <Link to={taskPath(updateTaskId)}>Update task</Link>
                    </>
                  ) : null}
                </>
              }
              action={
                active ? (
                  <>
                    {/* Only a web build is made from source, so only it updates. */}
                    {platform === "web" && (active.behind || !active.compatible) ? (
                      <button
                        className="btn"
                        type="button"
                        disabled={saving}
                        aria-label={`Update the ${title.toLowerCase()} interface`}
                        onClick={() => void update()}
                      >
                        Update
                      </button>
                    ) : null}
                    <button
                      className="btn"
                      type="button"
                      disabled={saving}
                      onClick={() => void activate(platform, null)}
                    >
                      Use standard interface
                    </button>
                  </>
                ) : undefined
              }
            />
            {builds.map((build) => (
              <SettingsRow
                key={build.buildId}
                title={buildTitle(build)}
                detail={[
                  new Date(build.createdAt).toLocaleString(),
                  build.author.label,
                  !build.compatible
                    ? "Incompatible"
                    : build.buildId === active?.buildId
                      ? "Active"
                      : null,
                ]
                  .filter(Boolean)
                  .join(" · ")}
                action={
                  build.compatible && build.buildId !== active?.buildId ? (
                    <button
                      className="btn"
                      type="button"
                      disabled={saving}
                      aria-label={`Activate ${title.toLowerCase()} ${buildTitle(build).toLowerCase()}`}
                      onClick={() => void activate(platform, build.buildId)}
                    >
                      Activate
                    </button>
                  ) : undefined
                }
              />
            ))}
          </div>
        );
      })}
      {error || read.error ? <SettingsError message={(error ?? read.error)!} /> : null}
    </SettingsDisclosure>
  );
}
