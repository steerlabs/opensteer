import { useSyncExternalStore } from "react";

/**
 * Where the account sign-in's system browser is, for the first screen to say: open over the app,
 * or back with its answer while the app finishes signing in.
 *
 * Published by the authorization browser (`createAuthorizationBrowser`) and read by the Welcome.
 */
export type AccountBrowserPhase = "closed" | "open" | "returned";

export interface AccountBrowserState {
  readonly phase: AccountBrowserPhase;
  /**
   * Whether the app can close the open browser itself. iOS's authentication session can be
   * closed from the app; Android's Custom Tab closes only from its own controls, and leaving it
   * already ends the sign-in.
   */
  readonly cancellable: boolean;
}

/** What the authorization browser tells it. */
export interface AccountBrowserTracker {
  /** The browser is open; `dismiss` closes it, where the platform lets the app. */
  opened(dismiss: (() => void) | null): void;
  /** The browser came back with an answer; the app is finishing. */
  returned(): void;
  closed(): void;
}

export interface AccountBrowser extends AccountBrowserTracker {
  getSnapshot(): AccountBrowserState;
  subscribe(listener: () => void): () => void;
  /** Closes the open browser where the platform can. The sign-in then ends as cancelled. */
  cancel(): void;
}

const closed: AccountBrowserState = { cancellable: false, phase: "closed" };

export function createAccountBrowser(): AccountBrowser {
  let state = closed;
  let dismiss: (() => void) | null = null;
  const listeners = new Set<() => void>();
  const publish = (next: AccountBrowserState): void => {
    if (next.phase === state.phase && next.cancellable === state.cancellable) return;
    state = next;
    for (const listener of listeners) listener();
  };
  return {
    getSnapshot: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    opened(close) {
      dismiss = close;
      publish({ cancellable: close !== null, phase: "open" });
    },
    returned() {
      dismiss = null;
      publish({ cancellable: false, phase: "returned" });
    },
    closed() {
      dismiss = null;
      publish(closed);
    },
    cancel() {
      if (state.phase !== "open" || dismiss === null) return;
      try {
        dismiss();
      } catch {
        // Nothing open to close after all: the sign-in has already ended.
      }
    },
  };
}

/** This app's one account sign-in browser. */
export const accountBrowser = createAccountBrowser();

export function useAccountBrowser(): AccountBrowserState {
  return useSyncExternalStore(
    accountBrowser.subscribe,
    accountBrowser.getSnapshot,
    accountBrowser.getSnapshot,
  );
}
