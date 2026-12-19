import { useEffect, useReducer } from "react";
import { currentBrowserExit } from "@opensteer/control-plane-protocol/browser-exit";
import { selectBrowserExit } from "../host/browser-exit.js";
import type { HostClient } from "../host/client.js";
import { useHostSelector } from "./use-host-snapshot.js";

// A disconnected client can outlive the Home's expiry notification.
export function useBrowserExit(client: HostClient) {
  const saved = useHostSelector(client, selectBrowserExit);
  const [, expire] = useReducer((n: number) => n + 1, 0);
  const view = saved && currentBrowserExit(saved, Date.now());
  const until = view?.observation?.verified ? view.observation.expiresAt : null;
  useEffect(() => {
    if (!until) return;
    const timer = setTimeout(expire, Math.max(0, until - Date.now()));
    return () => clearTimeout(timer);
  }, [until]);
  return view;
}
