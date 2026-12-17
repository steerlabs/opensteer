// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import { createId } from "@opensteer/core";
import { mockIphoneScreenDevice } from "@opensteer/client/mock";
import { DeviceCapabilitiesSection } from "./device-access-switches.js";

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = "";
});

it("lists an iPhone's apps and leaves its Screen to its own section", async () => {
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
      />,
    ),
  );
  const text = container.textContent ?? "";
  expect(text).toContain("Calendar");
  expect(text).not.toContain("Screen");
  expect(text).not.toContain("plug this iPhone into Studio Mac");
});
