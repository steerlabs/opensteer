import { memo, useState, type CSSProperties } from "react";
import { Link } from "react-router";
import {
  formatTimeAgo,
  markColorPaint,
  threadInDirectory,
  unwrapRpcResult,
  type HostClient,
} from "@opensteer/client/host";
import { useDebouncedValue, useHostSelector, usePagedList } from "@opensteer/client/react";
import type { PluginSummaryView } from "@opensteer/protocol";
import { useMinuteClock } from "../../ui-utils.js";
import { useShell } from "../app-shell.js";
import { Icon } from "../icon.js";
import { IconGlyph } from "../icon-glyph.js";
import { LoadingRows } from "../loading-rows.js";
import { PageTopbar } from "../page-header.js";
import { pluginPath } from "../plugins/plugins-area.js";
import { SettingsError } from "../settings/primitives.js";
import { useSettingsRead } from "../settings/use-settings-read.js";
import { useToast } from "../toast.js";
import { act, readWords, toastFailure } from "../use-action.js";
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
  const first = useSettingsRead(
    () => hostClient.rpc["plugins.installed.list"](filter).then(unwrapRpcResult),
    `apps:${query}`,
    false,
    undefined,
    "apps",
  );
  const cursor = first.data?.cursor ?? null;
  const [openedMore, setOpenedMore] = useState<string | null>(null);
  const showMore = cursor !== null && openedMore === cursor;
  const more = usePagedList(
    showMore
      ? async (next) => {
          const result = await hostClient.rpc["plugins.installed.page"]({
            ...filter,
            cursor: next ?? cursor,
          }).then(unwrapRpcResult);
          return { items: result.plugins, nextCursor: result.cursor };
        }
      : null,
    `apps-more:${query}:${cursor}`,
    hostClient,
  );
  const apps =
    first.data?.plugins && showMore ? [...first.data.plugins, ...more.items] : first.data?.plugins;
  const moreCursor = showMore ? more.nextCursor : cursor;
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
        <SettingsError message={first.error} />
        {first.error ? (
          <button className="btn btn--small" onClick={first.reload} type="button">
            Try again
          </button>
        ) : !apps ? (
          <LoadingRows label="Loading apps" />
        ) : null}
        {apps?.length === 0 ? (
          <p className="apps-empty">
            {query ? "No apps match your search." : "No apps yet. Ask your agent to build one."}
          </p>
        ) : null}
        {apps && apps.length > 0 ? (
          <ul aria-label="Apps" className="apps-grid">
            {apps.map((plugin) => (
              <AppTile
                hostClient={hostClient}
                key={plugin.id}
                now={now}
                plugin={plugin}
                workspace={workspace}
              />
            ))}
          </ul>
        ) : null}
        <SettingsError message={readWords(more.error)} />
        {moreCursor || more.loading || more.error ? (
          <button
            className="btn btn--small"
            disabled={more.loading || more.loadingMore}
            onClick={() => {
              if (!showMore) setOpenedMore(cursor);
              else if (more.error) more.reload();
              else more.more();
            }}
            type="button"
          >
            {more.loading || more.loadingMore ? "Loading…" : "Show more apps"}
          </button>
        ) : null}
      </div>
    </div>
  );
}

const serverStatus = {
  running: { label: "Running", tone: "ok" },
  stopped: { label: "Stopped", tone: "muted" },
  failed: { label: "Failed", tone: "bad" },
  offline: { label: "Offline", tone: "warn" },
} satisfies Record<
  NonNullable<PluginSummaryView["server"]>["state"],
  { label: string; tone: string }
>;

const AppTile = memo(function AppTile({
  hostClient,
  now,
  plugin,
  workspace,
}: {
  readonly hostClient: HostClient;
  readonly now: number;
  readonly plugin: PluginSummaryView;
  readonly workspace: WorkspaceState | null;
}) {
  const toast = useToast();
  const [opening, setOpening] = useState(false);
  const origin = useHostSelector(hostClient, (snapshot) =>
    plugin.taskId ? threadInDirectory(plugin.taskId, snapshot) : undefined,
  );
  const paint = markColorPaint[origin?.color ?? (plugin.server ? "teal" : "blue")];
  const status = plugin.server ? serverStatus[plugin.server.state] : null;
  return (
    <li aria-busy={opening} className="app-tile">
      <button
        aria-label={`Open ${plugin.name}`}
        className="app-tile__cover"
        disabled={opening || !workspace}
        onClick={() => {
          if (!workspace || opening) return;
          setOpening(true);
          const show = workspace.nav.beginPlaceOperation();
          void act(hostClient, { label: "open this plugin", done: "opened" }, () =>
            hostClient.openTab({ kind: "plugin", pluginId: plugin.id }),
          )
            .then((tab) => show({ kind: "tab", tabId: tab.tabId }))
            .catch((reason: unknown) => toastFailure(toast)(reason))
            .finally(() => setOpening(false));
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
          <IconGlyph icon={origin?.icon ?? (plugin.server ? "server" : "document")} />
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
            <span>{formatTimeAgo(plugin.updatedAt, new Date(now))}</span>
          </p>
          {origin ? (
            <AreaLink className="app-tile__origin" to={taskPath(origin.id)}>
              <TaskMark mark={{ icon: origin.icon, color: origin.color ?? null }} size={16} />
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
    </li>
  );
});
