// @vitest-environment happy-dom
import { act, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MockHostClient } from "@opensteer/client/mock";
import type { HostClient } from "@opensteer/client/host";
import { AppsPage } from "./apps-page.js";

const harness = vi.hoisted(() => ({ client: null as unknown as HostClient }));
vi.mock("../app-shell.js", () => ({
  useShell: () => ({
    hostClient: harness.client,
    snapshot: useSyncExternalStore(harness.client.subscribe, harness.client.getSnapshot),
    openMobileNavigation: () => {},
  }),
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
let client: MockHostClient | undefined;

afterEach(() => {
  act(() => root?.unmount());
  client?.dispose();
  document.body.replaceChildren();
  globalThis.sessionStorage?.clear();
});

function clickButton(container: ParentNode, label: string) {
  const buttons = [...container.querySelectorAll("button")];
  const target = buttons.find(
    (btn) => btn.textContent?.trim() === label || btn.getAttribute("aria-label")?.trim() === label,
  );
  if (!target) {
    throw new Error(
      `Button "${label}" not found. Available: ${buttons.map((b) => b.textContent?.trim() || b.getAttribute("aria-label")).join(", ")}`,
    );
  }
  act(() => {
    target.click();
  });
}

describe("Web programmable apps", () => {
  it("supports static version rollback without API or shell approval controls", async () => {
    client = new MockHostClient({ latencyMs: 0 });
    await client.load();
    harness.client = client;
    const node = document.createElement("div");
    document.body.append(node);
    root = createRoot(node);

    await act(async () =>
      root!.render(
        <MemoryRouter>
          <AppsPage />
        </MemoryRouter>,
      ),
    );

    await vi.waitFor(() => {
      expect(node.textContent).toContain("LinkedIn Room");
    });

    // Open LinkedIn Room controls dialog from its menu
    clickButton(node, "LinkedIn Room options");
    clickButton(document.body, "Versions");
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("v2 · Current");
      expect(document.body.textContent).toContain("v1");
    });

    expect(document.body.textContent).not.toContain("Opensteer API access");
    expect(document.body.textContent).not.toContain("Use as Home");
    expect(document.body.textContent).not.toContain("Use as Sidebar");

    // Roll back to the retained v1.
    clickButton(document.body, "Roll back");
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("v1 · Current");
      expect(document.body.textContent).not.toContain("Version 1 needs approval");
    });
  });
});
