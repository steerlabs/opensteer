import { useEffect, useId, useState } from "react";
import type { HostClient } from "@opensteer/client/host";
import { useApp, useHostSelector } from "@opensteer/client/react";
import { AppIdSchema, type App, type AppVersionSummary } from "@opensteer/core";
import { Dialog } from "../dialog.js";
import { Icon } from "../icon.js";
import { act, failureWords } from "../use-action.js";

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
  const [versions, setVersions] = useState<readonly AppVersionSummary[] | null>(null);
  const [versionsError, setVersionsError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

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
  }, [app.appId, app.version, hostClient]);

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

  return (
    <div className="app-controls">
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

      {error ? (
        <p className="notice notice--error" role="alert">
          <Icon name="alert-circle" />
          <span>{error}</span>
        </p>
      ) : null}
    </div>
  );
}

/** Whether this Home offers app version history at all. */
export function useAppControlsAvailable(hostClient: HostClient): boolean {
  return useHostSelector(hostClient, (snapshot) => snapshot.programmableAppsAvailable === true);
}

/** An app's version history, opened by any control that names the app. */
export function AppControlsDialog({
  app,
  hostClient,
  onClose,
}: {
  readonly app: App;
  readonly hostClient: HostClient;
  readonly onClose: () => void;
}) {
  const titleId = useId();
  return (
    <Dialog labelledBy={titleId} narrow onClose={onClose} title={app.name}>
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
  return (
    <>
      <button
        aria-label={`Version history for ${app.name}`}
        className="btn btn--ghost btn--small"
        onClick={() => setOpen(true)}
        type="button"
      >
        <Icon name="sliders" />
        Versions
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
