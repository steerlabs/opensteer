import type { HostClient } from "@opensteer/client/host";
import type { TabId } from "@opensteer/core";
import { PluginIdSchema } from "@opensteer/protocol";
import {
  appContentHeight,
  appFrameReady,
  appFrameSandbox,
  appLinkPortMessage,
  appLinkRequest,
  appPressReport,
  appOriginFrameSandbox,
  isAppOriginUrl,
  appFrameScheme,
  type AppTheme,
} from "@opensteer/shared/appFrame";
import {
  appBridgeMockRpcEventType,
  appBridgeMockRpcResultType,
  appFrameErrorReport,
  appUiActionRequest,
  type AppUiAction,
} from "@opensteer/shared/appSdk";
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { composerDraftKeyFor, composerDrafts, homeDraftId } from "../composer-drafts.js";
import { agentViewPath } from "../workspace/paths.js";
import { useOptionalWorkspace } from "../workspace/workspace-context.js";
import { noteAppPress, openAppLink, openAppOutside, type AppLinkPlaces } from "./app-links.js";

const appThemeListeners = new Set<() => void>();
let appThemeValue: AppTheme = "dark";
let appThemeInlineScheme = "";
let appThemeStop: (() => void) | null = null;

function readAppTheme(): AppTheme {
  return typeof document !== "undefined" &&
    getComputedStyle(document.documentElement).colorScheme === "light"
    ? "light"
    : "dark";
}

function updateAppTheme(): void {
  const next = readAppTheme();
  if (next === appThemeValue) return;
  appThemeValue = next;
  for (const listener of appThemeListeners) listener();
}

function subscribeAppTheme(listener: () => void): () => void {
  if (appThemeListeners.size === 0 && typeof document !== "undefined") {
    appThemeInlineScheme = document.documentElement.style.colorScheme;
    appThemeValue = readAppTheme();
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        if (record.attributeName === "data-theme") {
          updateAppTheme();
          return;
        }
        if (record.attributeName === "style") {
          const inlineScheme = document.documentElement.style.colorScheme;
          if (inlineScheme !== appThemeInlineScheme) {
            appThemeInlineScheme = inlineScheme;
            updateAppTheme();
            return;
          }
        }
      }
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme", "style"],
    });
    const query = window.matchMedia?.("(prefers-color-scheme: dark)");
    query?.addEventListener("change", updateAppTheme);
    appThemeStop = () => {
      observer.disconnect();
      query?.removeEventListener("change", updateAppTheme);
    };
  }
  appThemeListeners.add(listener);
  return () => {
    appThemeListeners.delete(listener);
    if (appThemeListeners.size === 0) {
      appThemeStop?.();
      appThemeStop = null;
    }
  };
}

function getAppThemeSnapshot(): AppTheme {
  return appThemeStop ? appThemeValue : readAppTheme();
}

export function useAppTheme(): AppTheme {
  return useSyncExternalStore(subscribeAppTheme, getAppThemeSnapshot, () => "dark");
}

export function AppLoadFailure({
  fill = false,
  retry,
  reopen,
}: {
  readonly fill?: boolean;
  readonly retry: () => void;
  /** A fresh entry address: offered as a page of its own, where a frame of it could not load. */
  readonly reopen?: (() => Promise<string>) | undefined;
}) {
  const outside = reopen ? (
    <button
      className={fill ? "btn" : "btn btn--small"}
      type="button"
      onClick={() => openAppOutside(reopen)}
    >
      Open in a new window
    </button>
  ) : null;
  return fill ? (
    <div className="place-state" role="alert">
      <p className="place-state__title">Could not load this app</p>
      <button className="btn" onClick={retry} type="button">
        Try again
      </button>
      {outside}
    </div>
  ) : (
    <p role="alert">
      Could not load this app.{" "}
      <button className="btn btn--small" type="button" onClick={retry}>
        Retry
      </button>{" "}
      {outside}
    </p>
  );
}

export function AppLoading({ fill = false }: { readonly fill?: boolean }) {
  return fill ? (
    <div aria-busy className="place-state app-frame__cover" role="status">
      <p className="place-state__title">Loading app…</p>
    </div>
  ) : (
    <p className="app-frame__status" role="status">
      Loading app…
    </p>
  );
}

/**
 * Where links out of an app go from here: the workspace's own opener. Read
 * through a ref, so a port given to a document keeps the latest.
 */
export function useAppLinkPlaces(inWorkspace = true): { readonly current: AppLinkPlaces } {
  const found = useOptionalWorkspace();
  const workspace = inWorkspace ? found : null;
  const places = useRef<AppLinkPlaces>({ open: null });
  places.current = { open: workspace?.openWebLink ?? null };
  return places;
}

export function AppFrame({
  pluginId,
  fill = false,
  hostClient = null,
  onRuntimeError,
  recovery,
  retry,
  reopen,
  theme,
  title,
  url,
  workspaceLinks = true,
}: {
  readonly pluginId?: string;
  readonly fill?: boolean;
  readonly hostClient?: HostClient | null;
  readonly onRuntimeError?: (message: string) => void;
  /** Optional recovery controls (e.g. Reset to default Home) shown on load or runtime error. */
  readonly recovery?: ReactNode;
  /**
   * False where the workspace cannot show the tab a link would open (a dialog
   * over Settings, which fills the window): links go to the person's browser.
   */
  readonly workspaceLinks?: boolean;
  readonly retry: () => void;
  /** A fresh entry address; see `AppLoadFailure`. */
  readonly reopen?: () => Promise<string>;
  readonly theme: AppTheme;
  readonly title: string;
  readonly url: string;
}) {
  const frame = useRef<HTMLIFrameElement | null>(null);
  const [height, setHeight] = useState(280);
  const readyUrl = useRef<string | null>(null);
  const themeRef = useRef(theme);
  themeRef.current = theme;
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  const [runtimeError, setRuntimeError] = useState<string | null>(null);
  const parsed = new URL(url);
  const origin = isAppOriginUrl(url) ? parsed.origin : "null";
  const src =
    origin === "null" && globalThis.location?.protocol === "app:"
      ? `${appFrameScheme}://view${parsed.pathname}${parsed.search}`
      : url;
  const foundWorkspace = useOptionalWorkspace();
  const activeWorkspace = workspaceLinks ? foundWorkspace : null;
  const linkPlaces = useRef<AppLinkPlaces>({ open: null });
  linkPlaces.current = { open: activeWorkspace?.openWebLink ?? null };
  const contextRef = useRef({
    pluginId,
    hostClient,
    workspace: activeWorkspace,
    onRuntimeError,
  });
  contextRef.current = {
    pluginId,
    hostClient,
    workspace: activeWorkspace,
    onRuntimeError,
  };
  const sendTheme = () => {
    frame.current?.contentWindow?.postMessage(
      {
        type: "opensteer-app:theme",
        theme: themeRef.current,
      },
      origin === "null" ? "*" : origin,
    );
  };
  // Each document the frame loads gets its own port when it says it is ready, kept for the
  // frame's life so a re-run listener never strands the port a document already holds.
  // On an opaque sandbox (`origin === "null"`), a navigated third-party page also has origin
  // `"null"`, so at most one port is issued for the initial load and subsequent loads revoke it.
  const ports = useRef<MessagePort[]>([]);
  const opaquePortIssued = useRef(false);
  const opaqueInitialLoadSeen = useRef(false);
  const closePorts = () => {
    for (const port of ports.current.splice(0)) {
      port.onmessage = null;
      port.close();
    }
  };
  useEffect(() => {
    opaquePortIssued.current = false;
    opaqueInitialLoadSeen.current = false;
    return () => {
      closePorts();
    };
  }, [src]);
  useEffect(() => {
    const handleUiAction = (action: AppUiAction) => {
      const { hostClient: client, workspace: ws } = contextRef.current;
      if (!ws) return;
      if (action.action === "navigate") {
        const target = action.target;
        if ("taskId" in target) {
          ws.nav.openConversation(ws.nav.threadPath(target.taskId));
        } else if ("tabId" in target) {
          ws.nav.showPlace({ kind: "tab", tabId: target.tabId as TabId });
        } else if ("appId" in target) {
          const parsedPluginId = PluginIdSchema.safeParse(target.appId);
          if (!parsedPluginId.success || !client) return;
          for (const tab of client.getSnapshot().tabs.rows.values()) {
            if (tab.kind === "plugin" && tab.pluginId === parsedPluginId.data) {
              ws.nav.showPlace({ kind: "tab", tabId: tab.tabId });
              return;
            }
          }
          const show = ws.nav.beginPlaceOperation();
          void client
            .openTab({ kind: "plugin", pluginId: parsedPluginId.data })
            .then((tab) => show({ kind: "tab", tabId: tab.tabId }))
            .catch(() => undefined);
        } else if ("path" in target && target.path === "/") {
          ws.nav.openConversation("/");
        }
        return;
      }
      if (action.action === "open-request") {
        if (!client) return;
        const found = client
          .getSnapshot()
          .waitingRequests.find((item) => item.request.id === action.requestId);
        if (!found) return;
        const threadId = found.presentation?.threadId ?? found.request.originatingThreadId;
        // An ask no task made opens where it is answered: a connected agent's in its view, the
        // Home's own (a plugin schedule's approval) on Home, above the composer.
        const connectionId = found.request.originatingConnectionId;
        const path = threadId
          ? ws.nav.threadPath(threadId)
          : connectionId
            ? agentViewPath(connectionId)
            : "/";
        ws.nav.openConversation(path, { focusRequest: action.requestId });
        return;
      }
      if (action.action === "draft-message") {
        if (!client) return;
        const snapshot = client.getSnapshot();
        const key = composerDraftKeyFor(
          snapshot.deploymentId,
          snapshot.user?.id ?? null,
          action.taskId
            ? { kind: "thread", threadId: action.taskId }
            : { kind: "task", draftId: homeDraftId },
        );
        if (key && action.text.trim()) {
          void composerDrafts.handBack(key, {
            edit: (existing) => (existing.trim() ? `${existing}\n\n${action.text}` : action.text),
          });
        }
        if (action.taskId) {
          ws.nav.openConversation(ws.nav.threadPath(action.taskId));
        } else {
          const folderQuery = action.folder ? `&folder=${encodeURIComponent(action.folder)}` : "";
          ws.nav.openConversation(`/?compose=1${folderQuery}`);
        }
      }
    };
    const givePort = (target: Window) => {
      let lastPressAt = 0;
      const channel = new MessageChannel();
      channel.port1.onmessage = (event: MessageEvent) => {
        if (appPressReport(event.data)) {
          lastPressAt = Date.now();
          noteAppPress(frame.current);
          return;
        }
        const uiAction = appUiActionRequest(event.data);
        if (uiAction !== null) {
          if (origin === "null") return;
          // Defense-in-depth: require a recent trusted press reported on this shielded port.
          if (Date.now() - lastPressAt > 2_000) return;
          lastPressAt = 0;
          handleUiAction(uiAction);
          return;
        }
        const link = appLinkRequest(event.data);
        if (link !== null)
          openAppLink(link, linkPlaces.current, { kind: "frame", frame: frame.current });
      };
      ports.current.push(channel.port1);
      // A document keeps the first port it is given, and says it is ready once; only an app
      // repeating that itself could reach this bound, and only its own links stop.
      while (ports.current.length > 32) {
        const oldest = ports.current.shift()!;
        oldest.onmessage = null;
        oldest.close();
      }
      target.postMessage(
        { type: appLinkPortMessage, uiActions: origin !== "null" },
        origin === "null" ? "*" : origin,
        [channel.port2],
      );
    };
    const receive = (event: MessageEvent) => {
      const target = frame.current?.contentWindow;
      if (!target || event.source !== target || event.origin !== origin) return;
      if (appFrameReady(event.data)) {
        if (origin === "null" && opaquePortIssued.current) return;
        readyUrl.current = url;
        setLoaded(true);
        setFailed(false);
        setRuntimeError(null);
        if (origin === "null") opaquePortIssued.current = true;
        givePort(target);
        sendTheme();
        return;
      }
      const reportedError = appFrameErrorReport(event.data);
      if (reportedError !== null) {
        setRuntimeError(reportedError);
        contextRef.current.onRuntimeError?.(reportedError);
        return;
      }
      if (
        event.data &&
        typeof event.data === "object" &&
        (event.data as { type?: unknown }).type === appBridgeMockRpcEventType
      ) {
        const { hostClient: client, pluginId: id } = contextRef.current;
        if (!client?.handleAppBridgeMock || !id) return;
        const req = event.data as {
          id?: number;
          kind?: "info" | "rpc";
          payload?: Record<string, unknown>;
        };
        if (typeof req.id !== "number" || (req.kind !== "info" && req.kind !== "rpc")) return;
        const replyTarget = origin === "null" ? "*" : origin;
        void client.handleAppBridgeMock(id, req.kind, req.payload ?? {}).then(
          (result) => {
            target.postMessage(
              { type: appBridgeMockRpcResultType, id: req.id, ok: true, result },
              replyTarget,
            );
          },
          (err: unknown) => {
            const errObj = err as { code?: string; reason?: string; message?: string } | null;
            target.postMessage(
              {
                type: appBridgeMockRpcResultType,
                id: req.id,
                ok: false,
                error: {
                  code: errObj?.code ?? "error",
                  ...(errObj?.reason ? { reason: errObj.reason } : {}),
                  message: errObj?.message ?? "Request failed",
                },
              },
              replyTarget,
            );
          },
        );
        return;
      }
      const height = appContentHeight(event.data);
      if (height !== null && !fill) setHeight(height);
    };
    window.addEventListener("message", receive);
    return () => window.removeEventListener("message", receive);
  }, [fill, url, origin]);
  useEffect(() => {
    if (readyUrl.current === url) sendTheme();
  }, [theme, url]);
  return (
    <div className={fill ? "app-frame app-frame--fill" : "app-frame"}>
      {runtimeError && !failed ? (
        <div className="app-frame__error-strip" role="alert">
          <span className="app-frame__error-text">App error: {runtimeError}</span>
          <span className="app-frame__error-actions">
            <button
              className="btn btn--small"
              onClick={() => {
                setRuntimeError(null);
                retry();
              }}
              type="button"
            >
              Reload
            </button>
            {recovery}
            <button
              className="btn btn--ghost btn--small"
              onClick={() => setRuntimeError(null)}
              type="button"
            >
              Dismiss
            </button>
          </span>
        </div>
      ) : null}
      {failed ? (
        <AppLoadFailure
          fill={fill}
          retry={retry}
          // An app at an HTTPS address of its own is a frame of another site, whose cookie a
          // browser may keep from it there; as a page of its own, the cookie is its site's.
          reopen={origin.startsWith("https:") ? reopen : undefined}
        />
      ) : !loaded ? (
        <AppLoading fill={fill} />
      ) : null}
      <iframe
        ref={frame}
        key={src}
        title={title}
        src={src}
        sandbox={origin === "null" ? appFrameSandbox : appOriginFrameSandbox}
        referrerPolicy="no-referrer"
        style={{
          ...(fill ? {} : { height: Math.max(160, Math.min(640, height)) }),
          ...(failed ? { display: "none" } : {}),
        }}
        onError={() => setFailed(true)}
        onLoad={() => {
          if (origin === "null") {
            if (opaqueInitialLoadSeen.current) {
              opaquePortIssued.current = true;
              closePorts();
            } else {
              opaqueInitialLoadSeen.current = true;
            }
          }
          if (readyUrl.current !== url) {
            setFailed(true);
          }
        }}
      />
    </div>
  );
}
