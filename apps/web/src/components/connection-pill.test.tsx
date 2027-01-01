// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { ConnectionPill, type ConnectionPillNotice } from "./connection-pill.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function notice(source: string, label: string): ConnectionPillNotice {
  return { key: `${source}:connection:`, label, tone: "muted", trying: false, action: null };
}

function show(source: string, value: ConnectionPillNotice | null): string {
  if (!root) {
    const node = document.createElement("div");
    document.body.append(node);
    root = createRoot(node);
  }
  act(() => root!.render(<ConnectionPill notice={value} ready={value === null} source={source} />));
  return document.querySelector("[aria-live]")?.textContent ?? "";
}

it("announces recovery only for the connection whose interruption was heard", () => {
  expect(show("personal", notice("personal", "Can't reach Studio"))).toBe("Can't reach Studio");
  // The route moved to a team that is fine: the computer did not come back.
  expect(show("team:a", null)).toBe("");
  expect(show("team:b", notice("team:b", "Can't reach Acme"))).toBe("Can't reach Acme");
  expect(show("team:c", notice("team:c", "Can't reach Beta"))).toBe("Can't reach Beta");
  expect(show("team:c", null)).toBe("Connected");
});

it("removes the outage and retry button on recovery without an exit event under reduced motion", () => {
  const matchMedia = window.matchMedia.bind(window);
  vi.spyOn(window, "matchMedia").mockImplementation((query) =>
    matchMedia(query === "(prefers-reduced-motion: reduce)" ? "all" : query),
  );
  const retry = vi.fn();
  const outage = {
    ...notice("personal", "Your Cloud Computer isn’t responding"),
    action: { label: "Try again", onPress: retry },
  };
  expect(show("personal", outage)).toBe(outage.label);
  const pill = document.querySelector(".connection-pill")!;
  act(() => {
    pill.dispatchEvent(new Event("animationend", { bubbles: true }));
  });
  expect(pill.textContent).toContain("Try again");
  expect(show("personal", null)).toBe("Connected");
  expect(document.querySelector(".connection-pill")).toBeNull();

  expect(show("personal", outage)).toBe(outage.label);
  document.querySelector<HTMLButtonElement>(".connection-pill__action")!.click();
  expect(retry).toHaveBeenCalledOnce();
});

it("keeps the normal exit fade but also clears the warning if its end event never arrives", () => {
  vi.useFakeTimers();
  const outage = notice("personal", "Can't reach Studio");
  show("personal", outage);
  show("personal", null);
  const leaving = document.querySelector(".connection-pill--leaving")!;
  expect(leaving.textContent).toBe(outage.label);
  act(() => {
    leaving.dispatchEvent(new Event("animationend", { bubbles: true }));
  });
  expect(document.querySelector(".connection-pill")).toBeNull();

  show("personal", outage);
  show("personal", null);
  act(() => {
    vi.advanceTimersByTime(500);
  });
  expect(document.querySelector(".connection-pill")).toBeNull();
});
