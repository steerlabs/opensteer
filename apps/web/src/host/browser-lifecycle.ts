import { appWindowFocused, observeAppWindowFocus } from "../desktop/window-focus.js";
import { observePageVisibility, pageVisible } from "../page-visibility.js";
import type { ClientLifecycle, ClientNetworkState } from "@opensteer/client/host";

/**
 * The browser's account of what the Host client cannot see: whether anybody is
 * looking at this document, or is in it, and whether this device believes it has
 * a network. The Desktop renderer is a browser too, so it uses this as well,
 * adding how long its hidden sockets last.
 *
 * `navigator.onLine` is the only signal a page gets, and it reports the local
 * interface rather than reachability — "online" is therefore a prompt to retry
 * now, never a promise that the Host answers.
 */
export function browserClientLifecycle(
  options: Pick<ClientLifecycle, "socketTrustWindowMs"> & {
    /** Loopback on this computer does not depend on external network interfaces. */
    readonly ignoreNetwork?: boolean;
  } = {},
): ClientLifecycle {
  const { ignoreNetwork = false, ...lifecycle } = options;
  return {
    ...lifecycle,
    getSnapshot: () => ({
      network: ignoreNetwork ? "unknown" : networkState(),
      visibility: pageVisible() ? "foreground" : "background",
      focused: appWindowFocused(),
    }),
    onBackground: (listener) => visibilityListener(false, listener),
    onForeground: (listener) => visibilityListener(true, listener),
    onFocusChange: observeAppWindowFocus,
    onInput: (listener) => {
      const input = (event: Event) => {
        if (event.isTrusted) listener();
      };
      const events = ["pointerdown", "keydown", "wheel", "touchstart"];
      for (const type of events)
        document.addEventListener(type, input, { capture: true, passive: true });
      return () => {
        for (const type of events) document.removeEventListener(type, input, true);
      };
    },
    // Page Lifecycle: a frozen page runs no timers, so the client lets go before it is frozen.
    onFreeze: (listener) => documentListener("freeze", listener),
    onResume: (listener) => documentListener("resume", listener),
    onNetworkChange: (listener) => {
      if (ignoreNetwork) return () => undefined;
      const online = () => listener("online", "changed");
      const offline = () => listener("offline", "changed");
      window.addEventListener("online", online);
      window.addEventListener("offline", offline);
      return () => {
        window.removeEventListener("online", online);
        window.removeEventListener("offline", offline);
      };
    },
  };
}

function networkState(): ClientNetworkState {
  return navigator.onLine ? "online" : "offline";
}

function visibilityListener(visible: boolean, listener: () => void): () => void {
  return observePageVisibility(() => {
    if (pageVisible() === visible) listener();
  });
}

function documentListener(type: "freeze" | "resume", listener: () => void): () => void {
  if (typeof document === "undefined") return () => undefined;
  document.addEventListener(type, listener);
  return () => document.removeEventListener(type, listener);
}
