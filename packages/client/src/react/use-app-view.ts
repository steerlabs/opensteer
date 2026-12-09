import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { HostClient } from "../host/client.js";
import { isAppOriginUrl, type AppTheme } from "@opensteer/shared/appFrame";
const noSubscription = () => () => undefined;

/** View capabilities live only in the mounted reader, never in saved client state. */
export function useAppView(
  client: HostClient | null,
  pluginId: string,
  theme: AppTheme,
  enabled = true,
  /** Where in the page it opens, with its query: a phone layout's row names one. */
  path?: string,
) {
  const readRevision = useCallback(() => {
    const snapshot = client?.getSnapshot();
    return `${snapshot?.pluginViewVersions?.[pluginId] ?? 0}:${snapshot?.connection ?? "offline"}:${snapshot?.session ?? "checking"}:${snapshot?.user?.id ?? ""}:${snapshot?.deploymentId ?? ""}:${snapshot?.sessionId ?? ""}`;
  }, [client, pluginId]);
  const revision = useSyncExternalStore(client?.subscribe ?? noSubscription, readRevision);
  const themeForRead = useRef(theme);
  themeForRead.current = theme;
  const [attempt, setAttempt] = useState(0);
  const [version, , session, viewer, deployment, sessionId] = revision.split(":");
  const key = useMemo(
    () => ({}),
    [client, pluginId, path, enabled, version, session, viewer, deployment, sessionId, attempt],
  );
  const [result, setResult] = useState<{
    key: object;
    view?: { title: string; url: string };
    failed?: boolean;
    /** Why the Home refused the view, when it said (`app-address-unavailable`, `plugin-off`, `plugin-no-page`). */
    reason?: string;
  } | null>(null);
  useEffect(() => {
    if (!client || !enabled) return;
    const controller = new AbortController();
    void client.viewPluginPage(pluginId, themeForRead.current, controller.signal, path).then(
      (view) => {
        if (!controller.signal.aborted)
          setResult((previous) => ({
            key,
            view:
              previous?.key === key &&
              previous.view &&
              isAppOriginUrl(view.url) &&
              isAppOriginUrl(previous.view.url) &&
              new URL(view.url).origin === new URL(previous.view.url).origin
                ? { ...view, url: previous.view.url }
                : view,
          }));
      },
      (error: unknown) => {
        const reason =
          error instanceof Error && "reason" in error && typeof error.reason === "string"
            ? error.reason
            : undefined;
        if (!controller.signal.aborted)
          setResult((previous) =>
            previous?.key === key && previous.view
              ? previous
              : { key, failed: true, ...(reason === undefined ? {} : { reason }) },
          );
      },
    );
    return () => controller.abort();
  }, [client, pluginId, path, enabled, key, revision]);
  return {
    view: result?.key === key ? (result.view ?? null) : null,
    failed: result?.key === key && result.failed === true,
    reason: result?.key === key ? (result.reason ?? null) : null,
    retry: () => setAttempt((value) => value + 1),
    /** A fresh entry address, with a ticket of its own, for opening the page outside its view. */
    reopen: async (): Promise<string> => {
      if (!client) throw new Error("No Home is connected");
      const fresh = await client.viewPluginPage(pluginId, themeForRead.current, undefined, path);
      return fresh.url;
    },
  };
}
