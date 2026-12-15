import type { BaseWindow, BaseWindowConstructorOptions } from "electron";
import type { ShutdownLog } from "../../app/desktop-shutdown.js";

export type SessionEndWindow = Pick<BaseWindow, "destroy" | "isDestroyed" | "on">;

/** A top-level window no one sees and that runs no page: it exists only to hear Windows. */
export const sessionEndWindowOptions: BaseWindowConstructorOptions = {
  focusable: false,
  height: 1,
  show: false,
  skipTaskbar: true,
  title: "Opensteer",
  width: 1,
};

/**
 * Windows says a session is ending (sign-out, restart, shut down, or an installer's Restart
 * Manager closing apps) only to top-level windows, and Opensteer often has none open while it
 * runs in the notification area: Electron's power monitor never says so on Windows. One hidden
 * window hears it and starts the desktop's own quit, so the Home's database and Host stop cleanly.
 *
 * Asked whether the session may end, Opensteer holds it while that quit runs (within the quit's
 * own deadline) rather than let Windows end them mid-write; told that it ends regardless, it quits
 * with whatever time is left.
 */
export function watchWindowsSessionEnd(options: {
  readonly createWindow: (options: BaseWindowConstructorOptions) => SessionEndWindow;
  readonly terminate: (reason: string) => void;
  readonly log: ShutdownLog;
}): () => void {
  const window = options.createWindow(sessionEndWindowOptions);
  window.on("query-session-end", (event) => {
    event.preventDefault();
    options.log("desktop.windows.session-ending", { reasons: event.reasons.join(",") });
    options.terminate("windows-session-end");
  });
  window.on("session-end", (event) => {
    options.log("desktop.windows.session-ended", { reasons: event.reasons.join(",") });
    options.terminate("windows-session-end");
  });
  return () => {
    if (!window.isDestroyed()) window.destroy();
  };
}
