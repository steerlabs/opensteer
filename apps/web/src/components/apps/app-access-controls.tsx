import { useEffect, useId, useState } from "react";
import type { HostClient } from "@opensteer/client/host";
import { useApp, useHostSelector, useUiSurfaces } from "@opensteer/client/react";
import {
  AppIdSchema,
  type App,
  type AppApiAccess,
  type AppUiSlot,
  type AppVersionSummary,
} from "@opensteer/core";
import { Dialog } from "../dialog.js";
import { Icon } from "../icon.js";
import { SegmentedControl } from "../segmented-control.js";
import { act, failureWords } from "../use-action.js";

const accessOptions = [
  { label: "Off", value: "none" },
  { label: "Read", value: "read" },
  { label: "Read & work", value: "read-write" },
] as const;

const slotLabels: Record<AppUiSlot, string> = {
  home: "Home screen",
  sidebar: "Sidebar",
};

function accessDescription(access: AppApiAccess): string {
  switch (access) {
    case "read":
      return "Can read your tasks, messages, pending requests, open tabs, apps, and automations. Data it reads may leave the app. Versions share browser storage.";
    case "read-write":
      return "Can read the above, organize tasks and tabs, and start or message approval-required tasks. Data it reads may leave the app. Versions share browser storage.";
    default:
      return "Private per-app KV storage works without API access. Opensteer tasks, tabs, and requests stay hidden.";
  }
}

function versionAccessLabel(access: AppApiAccess): string {
  if (access === "read-write") return "Read & work";
  if (access === "read") return "Read";
  return "Off";
}

function formatBytes(bytes: number | null): string | null {
  if (bytes === null) return null;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function AppControlsPanel({
  app,
  hostClient,
}: {
  readonly app: App;
  readonly hostClient: HostClient;
}) {
  const surfaces = useUiSurfaces(hostClient, true);
  const [versions, setVersions] = useState<readonly AppVersionSummary[] | null>(null);
  const [versionsError, setVersionsError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const isStatic = app.kind === "html" && app.server === null;
  const grant = app.apiGrant ?? { access: "none" as const, approvedVersion: null, stale: false };

  useEffect(() => {
    if (!hostClient.listAppVersions) return;
    let active = true;
    void hostClient.listAppVersions(app.appId).then(
      (list) => {
        if (active) {
          setVersions(list);
          setVersionsError(null);
        }
      },
      (err: unknown) => {
        if (active) setVersionsError(failureWords(err));
      },
    );
    return () => {
      active = false;
    };
  }, [app.appId, app.version, grant.access, hostClient]);

  const changeAccess = (next: AppApiAccess) => {
    if (busy || !isStatic || next === grant.access) return;
    setBusy(true);
    setError(null);
    void act(
      hostClient,
      next === "none"
        ? { label: "turn off API access", done: "updated", happened: "API access was turned off" }
        : { label: "update API access", done: "updated", happened: "API access was updated" },
      async () => {
        if (next === "none") {
          await hostClient.revokeAppApiAccess?.(app.appId);
        } else {
          await hostClient.grantAppApiAccess?.(app.appId, app.version, next);
        }
      },
    )
      .catch((reason: unknown) => setError(failureWords(reason)))
      .finally(() => setBusy(false));
  };

  const rollbackTo = (version: number) => {
    if (busy || version === app.version) return;
    setBusy(true);
    setError(null);
    void act(
      hostClient,
      {
        label: `roll back to v${version}`,
        done: "rolled back",
        happened: `rolled back to v${version}`,
      },
      async () => {
        await hostClient.rollbackApp?.(app.appId, version);
      },
    )
      .catch((reason: unknown) => setError(failureWords(reason)))
      .finally(() => setBusy(false));
  };

  const toggleSlot = (slot: AppUiSlot, boundHere: boolean) => {
    setError(null);
    void (boundHere ? surfaces.reset(slot) : surfaces.bind(slot, app.appId));
  };

  return (
    <div className="app-controls">
      <section className="app-controls__section">
        <h3 className="app-controls__heading">Opensteer API access</h3>
        {isStatic ? (
          <>
            {grant.stale ? (
              <p className="notice" role="status">
                <Icon name="alert-circle" />
                <span>
                  Version {app.version} needs approval before API access resumes
                  {grant.approvedVersion !== null
                    ? ` (v${grant.approvedVersion} was approved).`
                    : "."}
                </span>
              </p>
            ) : null}
            <SegmentedControl<AppApiAccess>
              ariaLabel={`Opensteer API access for ${app.name}`}
              disabled={busy}
              onChange={changeAccess}
              options={accessOptions}
              value={grant.access}
            />
            <p className="field__hint">{accessDescription(grant.access)}</p>
          </>
        ) : (
          <p className="field__hint">
            Opensteer API access is only available for static HTML apps and static bundles, not
            local server apps.
          </p>
        )}
      </section>

      {isStatic ? (
        <section className="app-controls__section">
          <h3 className="app-controls__heading">UI surface</h3>
          <div className="app-controls__slots">
            {(["home", "sidebar"] as const).map((slot) => {
              const current = surfaces.surfaces.find((binding) => binding.slot === slot);
              const boundHere = current?.appId === app.appId;
              const slotBusy = surfaces.pendingSlot === slot;
              return (
                <div className="app-controls__slot-row" key={slot}>
                  <div className="app-controls__slot-info">
                    <span className="app-controls__slot-name">{slotLabels[slot]}</span>
                    <span className="field__hint">
                      {boundHere
                        ? "Active now"
                        : current
                          ? `Currently using ${current.appName}`
                          : "Default Opensteer UI"}
                    </span>
                  </div>
                  <button
                    className={boundHere ? "btn btn--small" : "btn btn--ghost btn--small"}
                    disabled={slotBusy}
                    onClick={() => toggleSlot(slot, boundHere)}
                    type="button"
                  >
                    {boundHere
                      ? "Reset to default"
                      : `Use as ${slot === "home" ? "Home" : "Sidebar"}`}
                  </button>
                </div>
              );
            })}
          </div>
          <p className="field__hint">
            Custom surfaces keep a top bar with 1-click Reset, and <code>?safe-mode=1</code> always
            loads Opensteer’s default UI.
          </p>
        </section>
      ) : null}

      <section className="app-controls__section">
        <h3 className="app-controls__heading">Versions</h3>
        {versionsError ? (
          <p className="field__hint">{versionsError}</p>
        ) : versions === null ? (
          <p className="field__hint">Loading version history…</p>
        ) : versions.length === 0 ? (
          <p className="field__hint">No saved versions.</p>
        ) : (
          <ul className="app-controls__versions">
            {versions.map((item) => {
              const size = formatBytes(item.sizeBytes);
              const canRollback = !item.active && item.kind === "html";
              return (
                <li className="app-controls__version-row" key={item.version}>
                  <div className="app-controls__version-meta">
                    <span className="app-controls__version-title">
                      v{item.version}
                      {item.active ? " · Current" : ""}
                    </span>
                    <span className="field__hint">
                      {[
                        item.kind === "server"
                          ? "Server"
                          : item.fileCount && item.fileCount > 1
                            ? `${item.fileCount} files`
                            : "HTML",
                        size,
                        item.kind === "html"
                          ? `API: ${versionAccessLabel(item.approvedAccess)}`
                          : null,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </span>
                  </div>
                  {canRollback ? (
                    <button
                      className="btn btn--ghost btn--small"
                      disabled={busy}
                      onClick={() => rollbackTo(item.version)}
                      type="button"
                    >
                      Roll back
                    </button>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </section>

      {error || surfaces.error ? (
        <p className="notice notice--error" role="alert">
          <Icon name="alert-circle" />
          <span>{error ?? surfaces.error}</span>
        </p>
      ) : null}
    </div>
  );
}

/** Whether this Home offers app settings and API access at all. */
export function useAppControlsAvailable(hostClient: HostClient): boolean {
  return useHostSelector(hostClient, (snapshot) => snapshot.programmableAppsAvailable === true);
}

/**
 * The settings control's words for an app: what its API access is, or that a new version waits
 * for approval (then it asks for attention).
 */
export function appControlsEntry(app: App): {
  readonly label: string;
  readonly icon: "shield" | "sliders";
  readonly attention: boolean;
} {
  const stale = app.apiGrant?.stale === true;
  const access = app.apiGrant?.access ?? "none";
  return {
    label: stale
      ? "Approve API"
      : access === "read-write"
        ? "API: Read & work"
        : access === "read"
          ? "API: Read"
          : "Customize",
    icon: stale ? "shield" : "sliders",
    attention: stale,
  };
}

/** An app's settings and API access, opened by any control that names the app. */
export function AppControlsDialog({
  app,
  hostClient,
  onClose,
  returnFocusTo,
}: {
  readonly app: App;
  readonly hostClient: HostClient;
  readonly onClose: () => void;
  /** Where focus goes on close, when what opened it is gone by then (a menu row). */
  readonly returnFocusTo?: HTMLElement | null;
}) {
  const titleId = useId();
  return (
    <Dialog
      labelledBy={titleId}
      narrow
      onClose={onClose}
      returnFocusTo={returnFocusTo ?? null}
      title={app.name}
    >
      <AppControlsPanel app={app} hostClient={hostClient} />
    </Dialog>
  );
}

export function AppControlsButton({
  app,
  hostClient,
}: {
  readonly app: App;
  readonly hostClient: HostClient;
}) {
  const available = useAppControlsAvailable(hostClient);
  const [open, setOpen] = useState(false);
  if (!available) return null;
  const entry = appControlsEntry(app);
  return (
    <>
      <button
        aria-label={`App settings and API access for ${app.name}`}
        className={entry.attention ? "btn btn--small" : "btn btn--ghost btn--small"}
        onClick={() => setOpen(true)}
        type="button"
      >
        <Icon name={entry.icon} />
        {entry.label}
      </button>
      {open ? (
        <AppControlsDialog app={app} hostClient={hostClient} onClose={() => setOpen(false)} />
      ) : null}
    </>
  );
}

export function AppControlsFor({
  appId,
  hostClient,
}: {
  readonly appId: string;
  readonly hostClient: HostClient;
}) {
  const available = useAppControlsAvailable(hostClient);
  const parsed = AppIdSchema.safeParse(appId);
  const app = useApp(hostClient, available && parsed.success ? parsed.data : null);
  return app ? <AppControlsButton app={app} hostClient={hostClient} /> : null;
}
