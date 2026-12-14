import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import {
  sessionEndWindowOptions,
  watchWindowsSessionEnd,
  type SessionEndWindow,
} from "./session-end.js";

function fixture() {
  const window = Object.assign(new EventEmitter(), {
    destroyed: false,
    destroy: vi.fn(() => {
      window.destroyed = true;
    }),
    isDestroyed: () => window.destroyed,
  });
  const createWindow = vi.fn(() => window as unknown as SessionEndWindow);
  const terminate = vi.fn();
  const log = vi.fn();
  const stop = watchWindowsSessionEnd({ createWindow, terminate, log });
  const sessionEvent = (reasons: string[]) => ({ preventDefault: vi.fn(), reasons });
  return { createWindow, log, sessionEvent, stop, terminate, window };
}

describe("watchWindowsSessionEnd", () => {
  it("listens from one hidden window that never takes focus or a taskbar button", () => {
    const { createWindow } = fixture();
    expect(createWindow).toHaveBeenCalledExactlyOnceWith(sessionEndWindowOptions);
    expect(sessionEndWindowOptions).toMatchObject({
      focusable: false,
      show: false,
      skipTaskbar: true,
    });
  });

  it("holds a session asking to end while Opensteer quits", () => {
    const { log, sessionEvent, terminate, window } = fixture();
    const event = sessionEvent(["logoff"]);
    window.emit("query-session-end", event);
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(log).toHaveBeenCalledWith("desktop.windows.session-ending", { reasons: "logoff" });
    expect(terminate).toHaveBeenCalledExactlyOnceWith("windows-session-end");
  });

  it("quits with what time is left when the session ends regardless", () => {
    const { log, sessionEvent, terminate, window } = fixture();
    const event = sessionEvent(["shutdown", "critical"]);
    window.emit("session-end", event);
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith("desktop.windows.session-ended", {
      reasons: "shutdown,critical",
    });
    expect(terminate).toHaveBeenCalledExactlyOnceWith("windows-session-end");
  });

  it("destroys its window once, when stopped", () => {
    const { stop, window } = fixture();
    stop();
    stop();
    expect(window.destroy).toHaveBeenCalledOnce();
  });
});
