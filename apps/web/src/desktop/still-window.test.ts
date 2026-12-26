// @vitest-environment happy-dom
import type { HostSnapshot } from "@opensteer/client/host";
import { mockMainComputerStatus } from "@opensteer/client/mock";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { keepWindowStill } from "./still-window.js";

const at = {
  works: { mainComputer: mockMainComputerStatus("ok") },
  rests: { mainComputer: mockMainComputerStatus("moving-packing") },
  /** What a client knows once its computer has gone, or refused its session. */
  gone: { connection: "offline" as const },
  refused: { session: "authentication-required" as const, mainComputer: undefined },
};

function computer() {
  let snapshot = {
    connection: "connected",
    session: "authenticated",
    ...at.works,
  } as HostSnapshot;
  const heard = new Set<() => void>();
  return {
    client: {
      getSnapshot: () => snapshot,
      subscribe: (listener: () => void) => {
        heard.add(listener);
        return () => void heard.delete(listener);
      },
    },
    says(patch: Partial<HostSnapshot>) {
      snapshot = { ...snapshot, ...patch };
      for (const listener of heard) listener();
    },
  };
}

const root = () => document.getElementById("root")!;
const still = () => document.querySelector<HTMLElement>(".still-window");

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "requestAnimationFrame"] });
  document.body.innerHTML =
    '<div id="root"><p>My task</p><textarea></textarea></div><div role="dialog">Devices</div>';
});
afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = "";
});

it("keeps the last picture of the window from one computer to the next", async () => {
  const [old, next] = [computer(), computer()];
  next.says(at.gone);
  root().querySelector("textarea")!.value = "Half a sentence";
  const leaveOld = keepWindowStill(old.client);
  old.says(at.rests);
  expect(still()).toBeNull();
  old.says(at.gone);
  // Whatever the app shows meanwhile, the person sees their task.
  root().innerHTML = "<p>Opening Opensteer…</p>";
  expect(still()?.textContent).toContain("My task");
  expect(still()?.textContent).toContain("Devices");
  expect(still()?.querySelector("textarea")?.value).toBe("Half a sentence");
  expect(still()?.inert).toBe(true);
  leaveOld();
  const leaveNext = keepWindowStill(next.client);
  expect(still()).not.toBeNull();
  next.says({ connection: "connected" });
  await vi.advanceTimersByTimeAsync(100);
  expect(still()).toBeNull();
  leaveNext();
});

it("shows what is there after a while, and at once where the same computer answers again", async () => {
  const one = computer();
  const leave = keepWindowStill(one.client);
  one.says(at.rests);
  one.says(at.refused);
  expect(still()).not.toBeNull();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(still()).toBeNull();
  one.says({ ...at.rests, session: "authenticated", connection: "connected" });
  one.says(at.gone);
  expect(still()).not.toBeNull();
  one.says({ connection: "connected" });
  await vi.advanceTimersByTimeAsync(100);
  expect(still()).toBeNull();
  leave();
});

it("leaves any other loss, and a switch that was stopped, to the app", () => {
  const one = computer();
  const leave = keepWindowStill(one.client);
  one.says(at.gone);
  expect(still()).toBeNull();
  one.says({ connection: "connected", ...at.rests });
  one.says(at.works);
  expect(still()).toBeNull();
  one.says(at.refused);
  expect(still()).toBeNull();
  leave();
});
