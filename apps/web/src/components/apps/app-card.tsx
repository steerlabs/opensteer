import { useAppView, usePlugin } from "@opensteer/client/react";
import type { PluginEntry, HostClient } from "@opensteer/client/host";
import type { TabId } from "@opensteer/core";
import type { InstalledPluginView } from "@opensteer/protocol";
import { pluginNoPageReason, pluginOffReason } from "@opensteer/shared/appFrame";
import {
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
} from "react";
import { Link, useInRouterContext } from "react-router";
import { act, popUpFailure } from "../use-action.js";
import { TranscriptHostClientContext } from "../attachments/message-attachments.js";
import { Icon } from "../icon.js";
import { pluginPath } from "../plugins/plugin-paths.js";
import { usePopUps } from "../pop-up.js";
import { destinationPlaceKey } from "../workspace/navigation.js";
import { useOptionalWorkspace, type WorkspaceState } from "../workspace/workspace-context.js";
import { AppFrame, AppLoadFailure, AppLoading, useAppTheme } from "./app-frame.js";
import { ShareButton } from "./app-share.js";

const noSubscription = () => () => undefined;

/** While open as a tab it is a row that goes there, so a client never runs two copies. */
export function AppCard({ entry }: { readonly entry: PluginEntry }) {
  const client = useContext(TranscriptHostClientContext);
  const workspace = useOptionalWorkspace();
  const card = useRef<HTMLElement | null>(null);
  const { pluginId } = entry;
  const { plugin } = usePlugin(client, pluginId);
  // The app's one tab, while the person's list has it: then this card is a way there.
  const appTab = useSyncExternalStore(client?.subscribe ?? noSubscription, () => {
    if (!client) return null;
    for (const tab of client.getSnapshot().tabs.rows.values())
      if (tab.kind === "plugin" && tab.pluginId === pluginId) return tab;
    return null;
  });
  // The pressed control is replaced; the keyboard stays in this card.
  const keepFocus = () =>
    requestAnimationFrame(() =>
      card.current?.querySelector<HTMLElement>("button:not(:disabled), a[href]")?.focus(),
    );
  if (plugin?.plugin.hasPage === false) return null;
  const tab = client && workspace && appTab !== null;
  if (tab)
    return (
      <section className="app-card app-card--tab" ref={card}>
        <AppTabRow
          client={client}
          onClosed={keepFocus}
          tabId={appTab.tabId}
          title={appTab.title}
          workspace={workspace}
        />
      </section>
    );
  return (
    <LiveApp
      card={card}
      client={client}
      entry={entry}
      onOpened={keepFocus}
      plugin={plugin}
      workspace={workspace}
    />
  );
}

function AppTabRow({
  client,
  onClosed,
  tabId,
  title,
  workspace,
}: {
  readonly tabId: TabId;
  readonly client: HostClient;
  readonly onClosed: () => void;
  readonly title: string;
  readonly workspace: WorkspaceState;
}) {
  const popUps = usePopUps();
  const { nav, selection } = workspace;
  const destination = { kind: "tab", tabId } as const;
  const showing =
    selection.kind === "place" &&
    destinationPlaceKey(selection.destination) === destinationPlaceKey(destination);
  return (
    <>
      <button
        className="app-card__go"
        disabled={showing}
        onClick={() => nav.showPlace(destination)}
        type="button"
      >
        <span aria-hidden className="app-card__mark">
          <Icon name="app" />
        </span>
        <span className="app-card__words">
          <span className="app-card__title">{title}</span>
          <span className="app-card__where">
            {showing ? "Showing in its tab" : "Open in a tab"}
          </span>
        </span>
        {showing ? null : <Icon className="app-card__arrow" name="arrow-right" />}
      </button>
      <button
        aria-label={`Close the ${title} tab`}
        className="icon-btn"
        onClick={() => {
          void act(
            client,
            { label: "close this tab", done: "closed", happened: "this tab closed" },
            () => client.closeTabs([tabId]),
          ).catch((error: unknown) => popUpFailure(popUps)(error));
          onClosed();
        }}
        title="Close tab"
        type="button"
      >
        <Icon name="close" />
      </button>
    </>
  );
}

function LiveApp({
  card,
  client,
  entry,
  onOpened,
  plugin,
  workspace,
}: {
  readonly card: RefObject<HTMLElement | null>;
  readonly client: HostClient | null;
  readonly entry: PluginEntry;
  readonly onOpened: () => void;
  readonly plugin: InstalledPluginView | null;
  readonly workspace: WorkspaceState | null;
}) {
  const popUps = usePopUps();
  const inRouter = useInRouterContext();
  const [near, setNear] = useState(() => typeof IntersectionObserver === "undefined");
  const theme = useAppTheme();
  useEffect(() => {
    if (near || !card.current) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) setNear(true);
      },
      { rootMargin: "100% 0px" },
    );
    observer.observe(card.current);
    return () => observer.disconnect();
  }, [card, near]);
  const pluginOff = plugin?.plugin.decision === "refuse";
  const { view, failed, reason, retry, reopen } = useAppView(
    client,
    entry.pluginId,
    theme,
    near && plugin?.plugin.hasPage !== false && !pluginOff,
  );
  if (reason === pluginNoPageReason) return null;
  const off = pluginOff || reason === pluginOffReason;
  const title = plugin?.plugin.name || view?.title || entry.title;
  return (
    <section className="app-card" ref={card}>
      <header className="app-card__header">
        <span>{title}</span>
        {client && !off ? (
          <span className="app-card__actions">
            <ShareButton
              className="btn btn--ghost btn--small app-share-button"
              hostClient={client}
              pluginId={entry.pluginId}
            />
            {workspace ? (
              <button
                type="button"
                className="btn btn--ghost btn--small"
                onClick={() => {
                  const show = workspace.nav.beginPlaceOperation();
                  void act(
                    client,
                    { label: "open this app", done: "opened", happened: "this app opened" },
                    () => client.openTab({ kind: "plugin", pluginId: entry.pluginId }),
                  )
                    .then((tab) => {
                      show({ kind: "tab", tabId: tab.tabId });
                      onOpened();
                    })
                    .catch((error: unknown) => popUpFailure(popUps)(error));
                }}
              >
                Open
              </button>
            ) : null}
          </span>
        ) : null}
      </header>
      {off ? (
        <p className="app-frame__status" role="status">
          Set this plugin to Allow in{" "}
          {inRouter ? (
            <Link to={pluginPath(entry.pluginId)}>Settings → Plugins</Link>
          ) : (
            "Settings → Plugins"
          )}{" "}
          to open its page.
        </p>
      ) : failed ? (
        <AppLoadFailure retry={retry} />
      ) : view ? (
        <AppFrame
          pluginId={entry.pluginId}
          hostClient={client}
          key={view.url}
          url={view.url}
          title={title}
          theme={theme}
          retry={retry}
          reopen={reopen}
        />
      ) : client ? (
        <AppLoading />
      ) : (
        <p role="status">App unavailable</p>
      )}
    </section>
  );
}
