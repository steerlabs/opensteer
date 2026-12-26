// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { webFrameHost } from "./hosted-frame-host.js";

it("checks only a visible, current frame that agreed to answer, even if a lost port never closes", () => {
  vi.useFakeTimers();
  const container = document.createElement("div");
  const host = webFrameHost(container, { watch: false, desktop: false });
  const gone = vi.fn();
  let port: MessagePort;
  vi.stubGlobal(
    "MessageChannel",
    class {
      port1 = (port = { postMessage: vi.fn(), close: vi.fn() } as unknown as MessagePort);
      port2 = {};
    },
  );
  const source = { location: { replace: vi.fn() }, postMessage: vi.fn() };
  vi.spyOn(container, "append").mockImplementation((frame) => {
    Object.defineProperty(frame, "contentWindow", { value: source });
  });
  const start = (can: string[]) => {
    host.load(
      "https://frame.example/run",
      () =>
        host.post({
          os: "browser",
          t: "connect",
          v: 1,
          visible: true,
          focused: true,
          keys: [],
          caps: { presence: false },
        }),
      vi.fn(),
      gone,
    );
    window.dispatchEvent(
      new MessageEvent("message", {
        data: { t: "ready", can },
        origin: "https://frame.example",
        source: source as unknown as Window,
      }),
    );
    return port;
  };
  const second = () => vi.advanceTimersByTime(1000);
  try {
    start([]);
    vi.advanceTimersByTime(60000);
    const old = start(["ping"]);
    second();
    expect(old.postMessage).toHaveBeenCalledWith({ t: "ping" });
    const current = start(["ping"]);
    for (let i = 0; i < 5; i++) {
      second();
      current.onmessage!(new MessageEvent("message", { data: { t: "pong" } }));
    }
    host.post({ t: "visibility", visible: false, focused: false });
    vi.advanceTimersByTime(60000);
    host.post({ t: "visibility", visible: true, focused: true });
    vi.advanceTimersByTime(1999);
    old.onmessage!(new MessageEvent("message", { data: { t: "pong" } }));
    expect(gone).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(gone).toHaveBeenCalledOnce();
    host.clear();
    vi.advanceTimersByTime(60000);
    expect(gone).toHaveBeenCalledOnce();
  } finally {
    host.clear();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
