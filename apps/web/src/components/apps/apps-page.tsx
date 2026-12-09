import { memo, useState, type CSSProperties } from "react";
import { Link } from "react-router";
import {
  appCover,
  appFacts,
  appNoticeTitle,
  appOrigin,
  appStatus,
  markColorPaint,
  resolveDeviceDisplayName,
  sameAppOrigin,
  type AppActionFailure,
  type HostClient,
  type PluginsList,
} from "@opensteer/client/host";
import { useDebouncedValue, useHostSelector, usePluginsList } from "@opensteer/client/react";
import type { PluginSummaryView } from "@opensteer/protocol";
import { useMinuteClock } from "../../ui-utils.js";
import { useShell } from "../app-shell.js";
import { Icon } from "../icon.js";
import { IconGlyph } from "../icon-glyph.js";
import { LoadingRows } from "../loading-rows.js";
import { PageTopbar } from "../page-header.js";
import { pluginPath } from "../plugins/plugins-area.js";
import { SettingsError } from "../settings/primitives.js";
import { act, readWords } from "../use-action.js";
import { AreaLink } from "../workspace/area-link.js";
import { taskPath } from "../workspace/navigation.js";
import { TaskMark } from "../workspace/task-mark.js";
import { useOptionalWorkspace, type WorkspaceState } from "../workspace/workspace-context.js";

export function AppsPage() {
  const { hostClient, openMobileNavigation } = useShell();
  const workspace = useOptionalWorkspace();
  const now = useMinuteClock();
  const [search, setSearch] = useState("");
  const query = useDebouncedValue(search.trim());
  const filter = { hasPage: true, ...(query ? { query } : {}) };
  const { list, state } = usePluginsList(hostClient, filter);
  const apps = state.plugins;
  return (
    <div className="page">
      <PageTopbar onOpenNavigation={openMobileNavigation} title="Apps" />
      <div className="page__inner apps-page">
        <header className="apps-head">
          <h1 className="page__title">Apps</h1>
          <label className="apps-search">
            <Icon name="search" />
            <input
              aria-label="Search apps"
              maxLength={200}
              onChange={(event) => setSearch(event.currentTarget.value)}
              placeholder="Search apps"
              type="search"
              value={search}
            />
          </label>
        </header>
        <SettingsError message={state.error} />
        {state.error ? (
          <button className="btn btn--small" onClick={() => void list.reload()} type="button">
            Try again
          </button>
        ) : !apps ? (
          <LoadingRows label="Loading apps" />
        ) : null}
        {state.notices.map((notice) => (
          <p className="notice" key={notice.pluginId} role={notice.message ? "alert" : "status"}>
            <span>
              {appNoticeTitle(notice)}
              {notice.message ? `. ${notice.message}` : null}
            </span>
            {notice.message ? (
              <button
                className="btn btn--small"
                onClick={() => list.dismissFailure(notice.pluginId)}
                type="button"
              >
                Dismiss
              </button>
            ) : null}
          </p>
        ))}
        {apps?.length === 0 ? (
          <p className="apps-empty">
            {query ? "No apps match your search." : "No apps yet. Ask your agent to build one."}
          </p>
        ) : null}
        {apps && apps.length > 0 ? (
          <ul aria-label="Apps" className="apps-grid">
            {apps.map((plugin) => (
              <AppTile
                failure={state.failures.get(plugin.id) ?? null}
                hostClient={hostClient}
                key={plugin.id}
                list={list}
                now={now}
                opening={state.pending.get(plugin.id) === "open"}
                plugin={plugin}
                workspace={workspace}
              />
            ))}
          </ul>
        ) : null}
        <SettingsError message={readWords(state.moreError)} />
        {state.cursor ? (
          <button
            className="btn btn--small"
            disabled={state.loadingMore}
            onClick={() => void list.more()}
            type="button"
          >
            {state.loadingMore ? "Loading…" : "Show more apps"}
          </button>
        ) : null}
      </div>
    </div>
  );
}

const AppTile = memo(function AppTile({
  failure,
  hostClient,
  list,
  now,
  opening,
  plugin,
  workspace,
}: {
  readonly failure: AppActionFailure | null;
  readonly hostClient: HostClient;
  readonly list: PluginsList;
  readonly now: number;
  readonly opening: boolean;
  readonly plugin: PluginSummaryView;
  readonly workspace: WorkspaceState | null;
}) {
  const origin = useHostSelector(
    hostClient,
    (snapshot) => appOrigin(snapshot, plugin.taskId),
    sameAppOrigin,
  );
  const cover = appCover(plugin, origin?.mark ?? null);
  const paint = markColorPaint[cover.color];
  const status = appStatus(plugin, opening ? "open" : null);
  // Which computer runs it is worth saying only once there is more than one, or if removed.
  const computer = useHostSelector(hostClient, (snapshot) => {
    const computerId = plugin.server?.computerId ?? null;
    if (!computerId) return null;
    const deviceId =
      snapshot.machines.find(
        (machine) => machine.id === computerId || machine.selfRunnerId === computerId,
      )?.id ?? computerId;
    const name = resolveDeviceDisplayName({
      deviceId,
      machines: snapshot.machines,
      removedDevices: snapshot.removedDevices,
    });
    if (name && name.endsWith(" (removed)")) return name;
    return snapshot.machines.length > 1 ? name : null;
  });
  const facts = appFacts(plugin, { computer, now: new Date(now) });
  return (
    <li aria-busy={opening} className="app-tile">
      <button
        aria-label={`Open ${plugin.name}`}
        className="app-tile__cover"
        disabled={opening || !workspace}
        onClick={() => {
          if (!workspace || opening) return;
          const show = workspace.nav.beginPlaceOperation();
          void list.track(plugin.id, "open", async () => {
            const tab = await act(hostClient, { label: "open this plugin", done: "opened" }, () =>
              hostClient.openTab({ kind: "plugin", pluginId: plugin.id }),
            );
            show({ kind: "tab", tabId: tab.tabId });
          });
        }}
        style={
          {
            "--app-cover-from": paint.tile[0],
            "--app-cover-to": paint.tile[1],
          } as CSSProperties
        }
        type="button"
      >
        <span aria-hidden className="app-tile__glyph">
          <IconGlyph icon={cover.icon} />
        </span>
      </button>
      <div className="app-tile__meta">
        <div className="app-tile__words">
          <h2 className="app-tile__name" title={plugin.name}>
            {plugin.name}
          </h2>
          <p className="app-tile__line">
            {status ? (
              <span className={`app-status app-status--${status.tone}`}>
                <span aria-hidden className="app-status__dot" />
                {status.label}
              </span>
            ) : null}
            {facts.map((fact) => (
              <span key={fact}>{fact}</span>
            ))}
          </p>
          {origin ? (
            <AreaLink className="app-tile__origin" to={taskPath(origin.threadId)}>
              <TaskMark mark={origin.mark} size={16} />
              <span>{origin.title || "Chat"}</span>
            </AreaLink>
          ) : null}
        </div>
        <Link
          aria-label={`Settings for ${plugin.name}`}
          className="icon-btn"
          to={pluginPath(plugin.id)}
          title="Plugin settings"
        >
          <Icon name="settings" />
        </Link>
      </div>
      {failure ? (
        <p className="notice notice--error" role="alert">
          <span>{failure.message}</span>
          <button
            aria-label="Dismiss"
            className="icon-btn"
            onClick={() => list.dismissFailure(plugin.id)}
            type="button"
          >
            <Icon name="close" />
          </button>
        </p>
      ) : null}
    </li>
  );
});
