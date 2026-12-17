import { createContext, useContext, useEffect, useMemo, type ReactNode } from "react";
import type { DesktopUpdatesBridge, OpensteerDesktopBridge } from "@opensteer/protocol/desktop";
import { clientIssueActions } from "@opensteer/client/feedback";
import { desktopBridge } from "../desktop/desktop-bridge.js";
import {
  desktopAppUpdateRemedy,
  type DesktopAppUpdateCommand,
} from "../desktop/app-update-model.js";
import {
  ensureBlockedUpdateChecked,
  enterBlockedUpdateEpisode,
  openDesktopDownloadPage,
  runDesktopUpdate,
  switchDesktopToBetaAndInstall,
  useDesktopUpdateActivity,
} from "../desktop/update-store.js";
import { ConnectionGate, type ConnectionGateButton } from "./connection-gate.js";

type AppUpdateHost =
  | { readonly kind: "web" }
  | {
      readonly kind: "desktop";
      readonly bridge: Pick<OpensteerDesktopBridge, "updates" | "openExternalUrl"> | null;
    };

const AppUpdateContext = createContext<AppUpdateHost | null>(null);

/**
 * App-root boundary that decides how *this app* updates itself.
 * Mounted once above both `DesktopApp` and web `App`, so connection gates,
 * pills, setup screens, and place lists never need callers to pass `onUpdate`.
 */
export function AppUpdateProvider({
  bridge,
  children,
}: {
  /** Pass the Desktop bridge when running in Electron, or `null` in a web browser. */
  readonly bridge: Pick<OpensteerDesktopBridge, "updates" | "openExternalUrl"> | null;
  readonly children: ReactNode;
}) {
  const value = useMemo<AppUpdateHost>(
    () => (bridge ? { kind: "desktop", bridge } : { kind: "web" }),
    [bridge],
  );
  return <AppUpdateContext value={value}>{children}</AppUpdateContext>;
}

/** The active Desktop updates bridge from `AppUpdateProvider`, or ambient `window.opensteerDesktop`. */
export function useDesktopUpdatesBridge(): DesktopUpdatesBridge | null {
  const host = useContext(AppUpdateContext);
  if (host !== null) return host.kind === "desktop" ? (host.bridge?.updates ?? null) : null;
  return desktopBridge()?.updates ?? null;
}

export interface ResolvedAppUpdate {
  /**
   * A browser's page comes from the Opensteer it opens, so it is never out of date with it for
   * long: reloading brings the version that Opensteer runs. Words for it say so, not "Update".
   */
  readonly reloads: boolean;
  readonly primary: ConnectionGateButton | null;
  readonly fallback: { readonly label: string; readonly onPress: () => void } | null;
  readonly detail: string | null;
}

function resolveHost(context: AppUpdateHost | null, desktopOnly = false): AppUpdateHost {
  if (context !== null) return context;
  const ambient = desktopBridge();
  if (ambient) return { kind: "desktop", bridge: ambient };
  return desktopOnly ? { kind: "desktop", bridge: null } : { kind: "web" };
}

/**
 * Resolves the live update action for this app.
 *
 * When `active` is true on Desktop and the updater holds a potentially stale
 * state (`idle`, `up-to-date`, `ahead`, or check `error`), kicks off at most
 * one fresh feed check per blocked episode across the whole app.
 */
export function useAppUpdate(
  options: { readonly active?: boolean; readonly desktopOnly?: boolean } = {},
): ResolvedAppUpdate {
  const active = options.active === true;
  const host = resolveHost(useContext(AppUpdateContext), options.desktopOnly);
  const updates = host.kind === "desktop" ? (host.bridge?.updates ?? null) : null;
  const openExternal = host.kind === "desktop" ? (host.bridge?.openExternalUrl ?? null) : null;
  const activity = useDesktopUpdateActivity(updates);

  useEffect(() => {
    if (!active || host.kind !== "desktop" || !updates) return;
    return enterBlockedUpdateEpisode();
  }, [active, host.kind, updates]);

  useEffect(() => {
    if (!active || host.kind !== "desktop" || !updates) return;
    ensureBlockedUpdateChecked(updates);
  }, [
    active,
    activity.pending,
    activity.state?.reservedBy,
    activity.state?.status,
    host.kind,
    updates,
  ]);

  if (!active) {
    return { reloads: host.kind === "web", primary: null, fallback: null, detail: null };
  }

  if (host.kind === "web") {
    return {
      reloads: true,
      primary: {
        label: clientIssueActions.reload,
        onPress: () => window.location.reload(),
      },
      fallback: null,
      detail: null,
    };
  }

  // Desktop build without an updates bridge: never reload the bundled renderer
  // as an update fallback; point straight to the official download page.
  if (!updates) {
    return {
      reloads: false,
      primary: {
        label: "Download Opensteer",
        onPress: () => openDesktopDownloadPage(openExternal),
      },
      fallback: null,
      detail: "Automatic updates aren’t available for this copy. Download the latest release.",
    };
  }

  const runCommand = (command: DesktopAppUpdateCommand) => {
    switch (command) {
      case "check":
        void runDesktopUpdate("check", updates).catch(() => undefined);
        return;
      case "stage":
        void runDesktopUpdate("stage", updates).catch(() => undefined);
        return;
      case "install":
        void runDesktopUpdate("install", updates).catch(() => undefined);
        return;
      case "switch-beta-install":
        void switchDesktopToBetaAndInstall(updates).catch(() => undefined);
        return;
      case "open-download":
        openDesktopDownloadPage(openExternal);
        return;
    }
  };

  const remedy = desktopAppUpdateRemedy(activity);
  return {
    reloads: false,
    primary: {
      label: remedy.primary.label,
      busy: remedy.primary.busy,
      onPress: () => {
        if (remedy.primary.command) runCommand(remedy.primary.command);
      },
    },
    fallback: remedy.fallback
      ? {
          label: remedy.fallback.label,
          onPress: () => runCommand(remedy.fallback!.command),
        }
      : null,
    detail: remedy.detail,
  };
}

/** Quiet one-line note and optional manual download link shown inside a ConnectionGate aside. */
export function AppUpdateAside({
  detail,
  fallback,
}: {
  readonly detail: string | null;
  readonly fallback: { readonly label: string; readonly onPress: () => void } | null;
}) {
  if (!detail && !fallback) return null;
  return (
    <p className="asleep-moment">
      {detail ? <span>{detail}</span> : null}
      {detail && fallback ? " " : null}
      {fallback ? (
        <button className="link-btn" onClick={fallback.onPress} type="button">
          {fallback.label}
        </button>
      ) : null}
    </p>
  );
}

/** Reusable inline update button + guidance for setup screens and chooser rows. */
export function AppUpdateAction({
  compact = false,
  desktopOnly = true,
  showDetail = true,
}: {
  readonly compact?: boolean;
  readonly desktopOnly?: boolean;
  readonly showDetail?: boolean;
}) {
  const update = useAppUpdate({ active: true, desktopOnly });
  if (!update.primary) return null;
  const busy = update.primary.busy === true;
  return (
    <div className="app-update-action">
      {showDetail && update.detail ? <p>{update.detail}</p> : null}
      <div className="app-update-action__buttons">
        <button
          aria-busy={busy}
          aria-disabled={busy}
          className={compact ? "btn btn--small btn--primary" : "btn btn--primary"}
          disabled={busy}
          onClick={busy ? undefined : update.primary.onPress}
          type="button"
        >
          {update.primary.label}
        </button>
        {update.fallback ? (
          <button
            className={compact ? "btn btn--small btn--ghost" : "btn btn--ghost"}
            onClick={update.fallback.onPress}
            type="button"
          >
            {update.fallback.label}
          </button>
        ) : null}
      </div>
    </div>
  );
}

/**
 * Full-window update gate for Desktop compatibility blocks discovered before a
 * Host client exists (e.g. `client-too-old` during attachment establishment).
 */
export function AppUpdateGate({
  detail,
  secondary = null,
}: {
  readonly detail: string;
  readonly secondary?: ConnectionGateButton | null;
}) {
  const update = useAppUpdate({ active: true, desktopOnly: true });
  return (
    <ConnectionGate
      aside={<AppUpdateAside detail={update.detail} fallback={update.fallback} />}
      detail={detail}
      primary={update.primary}
      scope="app"
      secondary={secondary}
      stateKey="blocked:update-app"
      title="Update Opensteer"
    />
  );
}
