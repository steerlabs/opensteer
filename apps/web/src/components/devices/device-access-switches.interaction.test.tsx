// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { createId } from "@opensteer/core";
import { mockIphoneScreenDevice } from "@opensteer/client/mock";
import { DeviceCapabilitiesSection } from "./device-access-switches.js";

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = "";
});

it("lists an iPhone's Screen to set up beside its apps, with the way to set it up", async () => {
  const screen = mockIphoneScreenDevice("ready");
  const iphone = {
    ...screen,
    selfRunnerId: createId("runner"),
    phoneDisplay: null,
    capabilities: [
      {
        id: "apple-calendar",
        name: "Calendar",
        allowed: true,
        revocable: true,
        level: "read" as const,
        detail: "Write-only",
        state: "ready" as const,
        reason: null,
      },
      {
        id: "iphone-screen",
        name: "Screen",
        allowed: false,
        revocable: false,
        detail: "Not yet: plug this iPhone into Studio Mac",
        state: "unavailable" as const,
        reason: { kind: "setup-required" as const },
      },
    ],
  };
  const setUp = vi.fn();
  const container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  await act(async () =>
    root!.render(
      <DeviceCapabilitiesSection
        editors={{}}
        machine={iphone}
        notice={null}
        onRevoke={() => undefined}
        onSetUse={() => undefined}
        pending={null}
        remedy={{}}
        setUp={{
          "iphone-screen": (
            <button onClick={setUp} type="button">
              Set up
            </button>
          ),
        }}
      />,
    ),
  );
  const text = container.textContent ?? "";
  expect(text).toContain("Calendar");
  expect(text).toContain("Not yet: plug this iPhone into Studio Mac");
  expect(text).not.toContain("Screen (agents ask first)");
  const button = [...container.querySelectorAll("button")].find(
    (entry) => entry.textContent === "Set up",
  )!;
  await act(async () => button.click());
  expect(setUp).toHaveBeenCalledOnce();
});
