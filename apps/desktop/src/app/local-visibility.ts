import type { PowerMonitor, SystemPreferences } from "electron";
import type { MacSessionState } from "@opensteer/protocol";

type Listener<T> = (value: T) => void;

/** A projection only notifies when its own value changes. */
function projection<T>(initial: T) {
  let value = initial;
  const listeners = new Set<Listener<T>>();
  return {
    getSnapshot: () => value,
    subscribe(listener: Listener<T>) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    update(next: T) {
      if (value === next) return;
      value = next;
      for (const listener of listeners) listener(next);
    },
    clear: () => listeners.clear(),
  };
}

/** One set of OS events. Display visibility, capture policy and native readiness
 * intentionally have different semantics, especially during a resume. */
export class DesktopLocalVisibility {
  readonly #dispose: (() => void)[] = [];
  readonly getSnapshot: () => boolean;
  readonly subscribe: (listener: Listener<boolean>) => () => void;
  readonly screenLock: {
    isLocked(): boolean;
    subscribe(listener: Listener<boolean>): () => void;
  };
  readonly macSession: {
    getSnapshot(): MacSessionState;
    subscribe(listener: Listener<MacSessionState>): () => void;
  };

  constructor(
    power: PowerMonitor,
    preferences: Pick<
      SystemPreferences,
      "subscribeWorkspaceNotification" | "unsubscribeWorkspaceNotification"
    >,
    platform: NodeJS.Platform,
  ) {
    const sample = (): MacSessionState => {
      const state = power.getSystemIdleState(1);
      if (state === "locked") return "locked";
      return state === "active" || state === "idle" ? "interactive" : "unknown";
    };
    let session = sample();
    let viewerLocked = session === "locked";
    let suspended = false;
    let active = true;
    let screenAwake = true;
    const visible = projection(!viewerLocked);
    const capture = projection(viewerLocked);
    const readiness = projection(session);
    this.getSnapshot = visible.getSnapshot;
    this.subscribe = visible.subscribe;
    this.screenLock = { isLocked: capture.getSnapshot, subscribe: capture.subscribe };
    const publish = () => {
      readiness.update(!active || suspended ? "inactive" : session);
      capture.update(session === "locked");
      visible.update(!viewerLocked && !suspended && active && screenAwake);
    };
    this.macSession = {
      getSnapshot: () => {
        // A transient unknown at wake may recover before the next request.
        if (session === "unknown" && active && !suspended) {
          session = sample();
          if (session === "locked") viewerLocked = true;
          publish();
        }
        return readiness.getSnapshot();
      },
      subscribe: readiness.subscribe,
    };
    const observe = (
      event:
        | "lock-screen"
        | "unlock-screen"
        | "suspend"
        | "resume"
        | "user-did-resign-active"
        | "user-did-become-active",
      update: () => void,
    ) => {
      const changed = () => {
        update();
        publish();
      };
      const events: NodeJS.EventEmitter = power;
      events.on(event, changed);
      this.#dispose.push(() => events.off(event, changed));
    };
    observe("lock-screen", () => {
      session = "locked";
      viewerLocked = true;
    });
    observe("unlock-screen", () => {
      session = "interactive";
      viewerLocked = false;
    });
    observe("suspend", () => {
      suspended = true;
    });
    const resample = () => {
      session = sample();
      // Visibility stays conservative until the explicit unlock notification.
      viewerLocked ||= session === "locked";
    };
    observe("resume", () => {
      suspended = false;
      resample();
    });
    if (platform === "darwin") {
      observe("user-did-resign-active", () => {
        active = false;
      });
      observe("user-did-become-active", () => {
        active = true;
        resample();
      });
      for (const [notification, awake] of [
        ["NSWorkspaceScreensDidSleepNotification", false],
        ["NSWorkspaceScreensDidWakeNotification", true],
      ] as const) {
        const id = preferences.subscribeWorkspaceNotification(notification, () => {
          screenAwake = awake;
          publish();
        });
        this.#dispose.push(() => preferences.unsubscribeWorkspaceNotification(id));
      }
    }
    this.#dispose.push(visible.clear, capture.clear, readiness.clear);
  }

  dispose(): void {
    for (const dispose of this.#dispose.splice(0)) dispose();
  }
}
