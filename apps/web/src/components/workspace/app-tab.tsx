import { Link, useLocation } from "react-router";
import { memo, type ReactNode } from "react";
import { threadMark, type HostClient, type PlaceItem } from "@opensteer/client/host";
import { useAppView, usePlugin } from "@opensteer/client/react";
import { AppFrame, AppLoadFailure, AppLoading, useAppTheme } from "../apps/app-frame.js";
import { ShareButton } from "../apps/app-share.js";
import { Icon } from "../icon.js";
import { pluginPath } from "../plugins/plugins-area.js";
import { useToastToolbar } from "../toast.js";
import { useTabCloser } from "./tab-closer.js";
import { conversationAt, type TaskDirectory } from "./task-directory.js";
import { TaskMark } from "./task-mark.js";
import { useWorkspace } from "./workspace-context.js";

export const AppTab = memo(function AppTab({
  directory,
  hostClient,
  leading,
  place,
  selected,
  trailing,
}: {
  readonly directory: TaskDirectory | null;
  readonly hostClient: HostClient;
  readonly leading: ReactNode;
  readonly place: PlaceItem;
  readonly selected: boolean;
  readonly trailing: ReactNode;
}) {
  const pluginId = place.tab.pluginId ?? null;
  const theme = useAppTheme();
  const { plugin } = usePlugin(hostClient, pluginId);
  const unavailable = place.unavailableReason;
  const recovery = unavailableNext(place.tab.unavailableCode);
  const { view, failed, retry, reopen } = useAppView(
    hostClient,
    pluginId ?? "",
    theme,
    pluginId !== null && !unavailable,
  );
  return (
    <section
      aria-label={place.title}
      className="place place--opensteer-app"
      data-place-key={place.key}
      hidden={!selected}
    >
      {selected && directory ? (
        <AppTabBar
          directory={directory}
          hostClient={hostClient}
          leading={leading}
          originTaskId={plugin?.plugin.taskId ?? null}
          pluginId={pluginId}
          place={place}
          trailing={trailing}
        />
      ) : null}
      {unavailable ? (
        <div className="place-state" role="status">
          <p className="place-state__title">{unavailable}</p>
          {pluginId !== null && recovery ? (
            <p className="place-state__detail">
              {recovery} <Link to={pluginPath(pluginId)}>Settings → Plugins</Link>.
            </p>
          ) : null}
        </div>
      ) : view && pluginId !== null ? (
        <AppFrame
          pluginId={pluginId}
          fill
          hostClient={hostClient}
          key={view.url}
          retry={retry}
          reopen={reopen}
          theme={theme}
          title={place.title}
          url={view.url}
        />
      ) : failed ? (
        <AppLoadFailure fill retry={retry} />
      ) : (
        <AppLoading fill />
      )}
    </section>
  );
});

/** What the person can do about a plugin page that cannot show: only where something helps. */
function unavailableNext(code: PlaceItem["tab"]["unavailableCode"]): string | null {
  switch (code) {
    case "plugin-off":
      return "Turn it on in";
    case "plugin-stopped":
      return "Start the server in";
    case "plugin-failed":
      return "Check the server in";
    default:
      return null;
  }
}

function AppTabBar({
  directory,
  hostClient,
  leading,
  originTaskId,
  place,
  pluginId,
  trailing,
}: {
  readonly directory: TaskDirectory;
  readonly hostClient: HostClient;
  readonly leading: ReactNode;
  readonly originTaskId: string | null;
  readonly pluginId: string | null;
  readonly place: PlaceItem;
  readonly trailing: ReactNode;
}) {
  const toolbarRef = useToastToolbar();
  const requestClose = useTabCloser();
  return (
    <header className="computer-watch__bar surface-row" ref={toolbarRef}>
      {leading}
      <span className="computer-watch__source">
        <span aria-hidden className="computer-watch__glyph">
          <Icon name="app" />
        </span>
        <span className="computer-watch__app">{place.title}</span>
      </span>
      <AppOrigin directory={directory} place={place} threadId={originTaskId} />
      <span className="computer-watch__spacer" />
      {pluginId ? <ShareButton hostClient={hostClient} pluginId={pluginId} /> : null}
      {pluginId ? (
        <Link
          aria-label={`Settings for ${place.title}`}
          className="icon-btn"
          to={pluginPath(pluginId)}
        >
          <Icon name="settings" />
        </Link>
      ) : null}
      <button
        aria-label="Close tab"
        className="icon-btn"
        onClick={() => requestClose(place)}
        title="Close tab"
        type="button"
      >
        <Icon name="close" />
      </button>
      {trailing}
    </header>
  );
}

/** Only while another task is open: the bar's toggle already reaches the current one. */
function AppOrigin({
  directory,
  place,
  threadId,
}: {
  readonly directory: TaskDirectory;
  readonly place: PlaceItem;
  /** The chat that published it; null once that chat was deleted. */
  readonly threadId: string | null;
}) {
  const { dock, nav, phone } = useWorkspace();
  const { pathname } = useLocation();
  if (!threadId || conversationAt(pathname) === threadId) return null;
  const title =
    directory.rows.get(threadId)?.title ??
    directory.snapshot.threads.find((thread) => thread.id === threadId)?.title ??
    "Task";
  return (
    <button
      aria-label={`Go to the conversation that made this app: ${title}`}
      className="app-tab__origin"
      onClick={() => {
        nav.showPlaceWithConversation(place.destination, nav.threadPath(threadId));
        dock.show();
        if (!phone)
          requestAnimationFrame(() =>
            document.querySelector<HTMLElement>("[data-composer-input]")?.focus(),
          );
      }}
      title="Go to the conversation that made this app"
      type="button"
    >
      <TaskMark size={16} mark={threadMark(threadId, directory.snapshot)} />
      <span>{title}</span>
    </button>
  );
}
