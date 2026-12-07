import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
} from "react";
import {
  appCloudStatus,
  appCover,
  appFacts,
  appIsServer,
  appIsShared,
  appNeedsApiApproval,
  appNoticeTitle,
  appOrigin,
  appServerControls,
  appStatus,
  appsFilters,
  appsSummary,
  filterApps,
  markColorPaint,
  resolveDeviceDisplayName,
  sameAppOrigin,
  type AppAction,
  type AppActionFailure,
  type AppsFilter,
  type AppsList,
  type AppStatus,
  type HostClient,
} from "@opensteer/client/host";
import { useAppsList, useHostSelector } from "@opensteer/client/react";
import type { App, AppId } from "@opensteer/core";
import { useShell } from "../app-shell.js";
import { Dialog } from "../dialog.js";
import { Icon } from "../icon.js";
import { IconGlyph } from "../icon-glyph.js";
import { LoadingRows } from "../loading-rows.js";
import { PageTopbar } from "../page-header.js";
import { SegmentedControl } from "../segmented-control.js";
import { SurfaceMenu, type SurfaceMenuItem } from "../surface-menu.js";
import { useMinuteClock } from "../../ui-utils.js";
import { AreaLink } from "../workspace/area-link.js";
import { taskPath } from "../workspace/navigation.js";
import { TaskMark } from "../workspace/task-mark.js";
import { useOptionalWorkspace, type WorkspaceState } from "../workspace/workspace-context.js";
import {
  appControlsEntry,
  AppControlsDialog,
  useAppControlsAvailable,
} from "./app-access-controls.js";
import { AppShareDialog } from "./app-share.js";

/**
 * A dialog the page holds for one app. It reads the app from the list, so it stays current and
 * closes when the app goes. `returnTo` is the tile's ⋯, where focus goes back on close: the menu
 * row that opened the dialog is gone by then.
 */
type AppDialog = {
  readonly kind: "share" | "controls" | "delete";
  readonly appId: AppId;
  readonly returnTo: HTMLElement | null;
};

/**
 * Every app the person published, whichever chat made it, as a grid of faces: pressing one opens
 * it as a tab. Each says only what it is doing now and where it came from; the rest of what can be
 * done to it (settings, sharing, its server, its name, deleting it) waits behind its ⋯. The list
 * is read only while this page is shown.
 */
export function AppsPage() {
  const { hostClient, openMobileNavigation } = useShell();
  const workspace = useOptionalWorkspace();
  const { list, state } = useAppsList(hostClient);
  const now = useMinuteClock();
  const [filter, setFilter] = useState<AppsFilter>("all");
  const [query, setQuery] = useState("");
  const [dialog, setDialog] = useState<AppDialog | null>(null);
  const apps = state.apps;
  const shown = useMemo(
    () => (apps === null ? null : filterApps(apps, filter, query)),
    [apps, filter, query],
  );
  const summary = apps === null ? null : appsSummary(apps);
  const dialogApp = dialog ? (apps?.find((app) => app.appId === dialog.appId) ?? null) : null;
  const search = useRef<HTMLInputElement | null>(null);
  /** Where focus goes once the open dialog has closed. */
  const refocus = useRef<HTMLElement | null>(null);
  const closeDialog = (next: HTMLElement | null = dialog?.returnTo ?? null) => {
    refocus.current = next;
    setDialog(null);
  };
  // After the dialog's own cleanup: its ⋯ while that tile is still shown, else the search field
  // (the tile left the filter, or the app is being deleted).
  useEffect(() => {
    if (dialog !== null) return;
    const target = refocus.current;
    refocus.current = null;
    if (target) (target.isConnected ? target : search.current)?.focus();
  }, [dialog]);
  return (
    <div className="page">
      <PageTopbar onOpenNavigation={openMobileNavigation} title="Apps" />
      <div className="page__inner apps-page">
        <header className="apps-head">
          <div className="apps-head__words">
            <h1 className="page__title">Apps</h1>
            {summary && summary.total > 0 ? (
              <p className="apps-head__summary">
                {summary.total === 1 ? "1 app" : `${summary.total} apps`}
                {summary.running > 0 ? (
                  <span className="apps-head__running">
                    <span aria-hidden="true" className="app-status__dot" />
                    {summary.running} running
                  </span>
                ) : null}
              </p>
            ) : null}
          </div>
          {apps && apps.length > 0 ? (
            <div className="apps-head__tools">
              <label className="apps-search">
                <Icon name="search" />
                <input
                  aria-label="Search apps"
                  ref={search}
                  onChange={(event) => setQuery(event.currentTarget.value)}
                  placeholder="Search apps"
                  type="search"
                  value={query}
                />
              </label>
              <SegmentedControl
                ariaLabel="Show apps"
                onChange={setFilter}
                options={appsFilters}
                value={filter}
              />
            </div>
          ) : null}
        </header>
        {state.error ? (
          <p aria-live="assertive" className="notice notice--error" role="alert">
            <Icon name="alert-circle" />
            <span>{state.error}</span>
            <button className="btn btn--small" onClick={() => void list.reload()} type="button">
              Try again
            </button>
          </p>
        ) : null}
        {state.notices.map((notice) =>
          notice.message === null ? (
            <p aria-live="polite" className="notice" key={notice.appId} role="status">
              <Icon name="clock" />
              <span>{appNoticeTitle(notice)}</span>
            </p>
          ) : (
            <p
              aria-live="assertive"
              className="notice notice--error"
              key={notice.appId}
              role="alert"
            >
              <Icon name="alert-circle" />
              <span>
                {appNoticeTitle(notice)}: {notice.message}
              </span>
              <button
                className="btn btn--small"
                onClick={() => list.dismissFailure(notice.appId)}
                type="button"
              >
                Dismiss
              </button>
            </p>
          ),
        )}
        {apps === null && !state.error ? <LoadingRows label="Loading apps" /> : null}
        {apps?.length === 0 ? (
          <p className="apps-empty">
            No apps yet. Ask your agent to build one, and it appears here.
          </p>
        ) : null}
        {apps && apps.length > 0 && shown?.length === 0 ? (
          <p className="apps-empty">
            No apps match.{" "}
            <button
              className="btn btn--ghost btn--small"
              onClick={() => {
                setQuery("");
                setFilter("all");
              }}
              type="button"
            >
              Show all apps
            </button>
          </p>
        ) : null}
        {shown && shown.length > 0 ? (
          <ul aria-label="Apps" className="apps-grid">
            {shown.map((app) => (
              <AppTile
                app={app}
                failure={state.failures.get(app.appId) ?? null}
                hostClient={hostClient}
                key={app.appId}
                list={list}
                now={now}
                onDialog={setDialog}
                pending={state.pending.get(app.appId) ?? null}
                workspace={workspace}
              />
            ))}
          </ul>
        ) : null}
      </div>
      {dialog?.kind === "share" && dialogApp ? (
        <AppShareDialog app={dialogApp} hostClient={hostClient} onClose={() => closeDialog()} />
      ) : null}
      {dialog?.kind === "controls" && dialogApp ? (
        <AppControlsDialog app={dialogApp} hostClient={hostClient} onClose={() => closeDialog()} />
      ) : null}
      {dialog?.kind === "delete" && dialogApp ? (
        <Dialog
          footer={
            <>
              <button className="btn" onClick={() => closeDialog()} type="button">
                Cancel
              </button>
              <button
                className="btn btn--danger"
                onClick={() => {
                  void list.delete(dialogApp.appId);
                  // Its tile is about to go, and its ⋯ with it.
                  closeDialog(search.current);
                }}
                type="button"
              >
                Delete app
              </button>
            </>
          }
          labelledBy="app-delete-title"
          onClose={() => closeDialog()}
          title={`Delete ${dialogApp.name}?`}
        >
          <p className="browser-dialog__message">
            {appIsServer(dialogApp) ? "Its server stops and its tab closes." : "Its tab closes."}{" "}
            {dialogApp.hosted ? "Its cloud deployment and share links are also removed. " : ""}
            Its folder and data stay on its computer.
          </p>
        </Dialog>
      ) : null}
    </div>
  );
}

const AppTile = memo(function AppTile({
  app,
  failure,
  hostClient,
  list,
  now,
  onDialog,
  pending,
  workspace,
}: {
  readonly app: App;
  readonly failure: AppActionFailure | null;
  readonly hostClient: HostClient;
  readonly list: AppsList;
  /** The minute clock, so "Updated 5m ago" stays true while the page is open. */
  readonly now: number;
  readonly onDialog: (dialog: AppDialog) => void;
  readonly pending: AppAction | null;
  readonly workspace: WorkspaceState | null;
}) {
  const [renaming, setRenaming] = useState(false);
  const [name, setName] = useState(app.name);
  const menuButton = useRef<HTMLButtonElement | null>(null);
  const setMenuButton = useCallback((button: HTMLButtonElement | null) => {
    menuButton.current = button;
  }, []);
  const origin = useHostSelector(
    hostClient,
    (snapshot) => appOrigin(snapshot, app.taskId),
    sameAppOrigin,
  );
  // Which computer runs it is worth saying only once there is more than one, or if removed.
  const computer = useHostSelector(hostClient, (snapshot) => {
    const name = resolveDeviceDisplayName({
      deviceId: app.computerId,
      machines: snapshot.machines,
      removedDevices: snapshot.removedDevices,
    });
    if (name && name.endsWith(" (removed)")) return name;
    return snapshot.machines.length > 1 ? name : null;
  });
  const controlsAvailable = useAppControlsAvailable(hostClient);
  const busy = pending !== null;
  const status = appStatus(app, pending);
  const cloud = appCloudStatus(app);
  const run = appServerControls(app);
  const shared = appIsShared(app);
  const approve = controlsAvailable && appNeedsApiApproval(app);
  const facts = appFacts(app, { slots: app.boundSlots ?? [], computer, now: new Date(now) });
  const cover = appCover(app, origin?.mark ?? null);
  const paint = markColorPaint[cover.color];
  const show = (kind: AppDialog["kind"]) =>
    onDialog({ kind, appId: app.appId, returnTo: menuButton.current });
  const open = () => {
    if (!workspace) return;
    const place = workspace.nav.beginPlaceOperation();
    void list.track(app.appId, "open", async () => {
      const tab = await hostClient.openTab({ kind: "app", appId: app.appId });
      place({ kind: "tab", tabId: tab.tabId });
    });
  };
  const rename = (event: FormEvent) => {
    event.preventDefault();
    const next = name.trim();
    setRenaming(false);
    if (next && next !== app.name) void list.rename(app.appId, next);
    else setName(app.name);
  };
  const controls = controlsAvailable ? appControlsEntry(app) : null;
  const menu: SurfaceMenuItem[] = [
    { icon: "external-link", label: "Open", disabled: busy || !workspace, onSelect: open },
    ...(controls
      ? [{ icon: controls.icon, label: controls.label, onSelect: () => show("controls") }]
      : []),
    {
      icon: shared ? "link" : "share",
      label: shared ? "Sharing" : "Share",
      detail: shared ? "Anyone with the link" : undefined,
      onSelect: () => show("share"),
    },
    ...(run.start
      ? [
          {
            icon: "bolt" as const,
            label: "Start server",
            disabled: busy,
            onSelect: () => void list.start(app.appId),
          },
        ]
      : []),
    ...(run.stop
      ? [
          {
            icon: "stop" as const,
            label: "Stop server",
            disabled: busy,
            onSelect: () => void list.stop(app.appId),
          },
        ]
      : []),
    {
      icon: "pencil",
      label: "Rename",
      disabled: busy,
      onSelect: () => {
        setName(app.name);
        setRenaming(true);
      },
    },
    {
      danger: true,
      icon: "trash",
      label: "Delete",
      disabled: busy,
      onSelect: () => show("delete"),
    },
  ];
  return (
    <li aria-busy={busy} className="app-tile" data-app-id={app.appId}>
      <button
        aria-label={`Open ${app.name}`}
        className="app-tile__cover"
        disabled={busy || !workspace}
        onClick={open}
        style={
          {
            "--app-cover-from": paint.tile[0],
            "--app-cover-to": paint.tile[1],
          } as CSSProperties
        }
        type="button"
      >
        <span aria-hidden="true" className="app-tile__glyph">
          <IconGlyph icon={cover.icon} />
        </span>
      </button>
      <div className="app-tile__meta">
        <div className="app-tile__words">
          {renaming ? (
            <form className="app-tile__rename" onSubmit={rename}>
              <input
                aria-label="App name"
                autoFocus
                maxLength={160}
                onBlur={rename}
                onChange={(event) => setName(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    setName(app.name);
                    setRenaming(false);
                  }
                }}
                value={name}
              />
            </form>
          ) : (
            <h2 className="app-tile__name" title={app.name}>
              {app.name}
            </h2>
          )}
          <p className="app-tile__line">
            {status ? <StatusWords status={status} /> : null}
            {cloud ? <StatusWords status={cloud} /> : null}
            {facts.map((fact) => (
              <span key={fact}>{fact}</span>
            ))}
          </p>
          {origin === null ? (
            <p className="app-tile__origin app-tile__origin--gone">Chat deleted</p>
          ) : (
            <AreaLink className="app-tile__origin" to={taskPath(origin.threadId)}>
              <TaskMark mark={origin.mark} size={16} />
              <span>{origin.title || "Chat"}</span>
            </AreaLink>
          )}
        </div>
        <div className="app-tile__actions">
          {approve ? (
            <button
              aria-label={`Approve API access for ${app.name}`}
              className="btn btn--small"
              onClick={() => show("controls")}
              type="button"
            >
              <Icon name="shield" />
              Approve API
            </button>
          ) : null}
          {run.start && !busy ? (
            <button
              aria-label={`Start ${app.name}`}
              className="btn btn--small"
              onClick={() => void list.start(app.appId)}
              type="button"
            >
              Start
            </button>
          ) : null}
          <SurfaceMenu buttonRef={setMenuButton} items={menu} label={`${app.name} options`} />
        </div>
      </div>
      {failure ? (
        <p className="app-tile__failure" role="alert">
          <span>{failure.message}</span>
          <button
            aria-label="Dismiss"
            className="icon-btn"
            onClick={() => list.dismissFailure(app.appId)}
            type="button"
          >
            <Icon name="close" />
          </button>
        </p>
      ) : null}
    </li>
  );
});

function StatusWords({ status }: { readonly status: AppStatus }) {
  return (
    <span className={`app-status app-status--${status.tone}`}>
      <span aria-hidden="true" className="app-status__dot" />
      {status.label}
    </span>
  );
}
