// @vitest-environment happy-dom
import { act, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MockHostClient } from "@opensteer/client/mock";
import type { HostClient } from "@opensteer/client/host";
import { PluginsArea } from "../plugins/plugins-area.js";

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

function versionRow(node: ParentNode, version: number) {
  const found = [...node.querySelectorAll(".card__row")].find(
    (row) => row.querySelector(".card__row-title")?.textContent === `Version ${version}`,
  );
  expect(found).toBeDefined();
  return found!;
}

describe("Web plugin versions", () => {
  it("activates a retained version by number from Settings without launch approval controls", async () => {
    client = new MockHostClient({ latencyMs: 0 });
    await client.load();
    await client.rpc["plugins.accounts.list"]({});
    const rpc = client.rpc;
    const read = async (...args: Parameters<HostClient["rpc"]["plugins.get"]>) => {
      const result = await rpc["plugins.get"](...args);
      if (!result.ok) return result;
      return {
        ...result,
        data: {
          ...result.data,
          versions: result.data.versions.map((version) => ({
            ...version,
            version: Number(version.id.split("_").at(-1)),
          })),
        },
      };
    };
    Object.defineProperty(client, "rpc", {
      value: new Proxy(rpc, {
        get: (target, name) => (name === "plugins.get" ? read : Reflect.get(target, name)),
      }),
    });
    const dispatch = vi.spyOn(client, "dispatch");
    harness.client = client;
    const node = document.createElement("div");
    document.body.append(node);
    root = createRoot(node);

    await act(async () =>
      root!.render(
        <MemoryRouter initialEntries={["/settings/plugins/installed/plg_linear"]}>
          <PluginsArea />
        </MemoryRouter>,
      ),
    );
    await vi.waitFor(() => expect(versionRow(node, 3).textContent).toContain("In use"));
    expect(versionRow(node, 1).textContent).toContain("Use this version");
    expect(node.textContent).not.toContain("Opensteer API access");
    expect(node.textContent).not.toContain("Use as Home");
    expect(node.textContent).not.toContain("Use as Sidebar");

    await act(async () => versionRow(node, 1).querySelector("button")!.click());
    const dialog = document.querySelector('[role="dialog"]')!;
    const confirm = [...dialog.querySelectorAll("button")].find(
      (button) => button.textContent === "Use this version",
    )!;
    await act(async () => confirm.click());
    expect(dispatch).toHaveBeenCalledWith({
      type: "plugins.version.activate",
      idempotencyKey: expect.any(String),
      pluginId: "plg_linear",
      version: 1,
    });
    await vi.waitFor(() => expect(versionRow(node, 1).textContent).toContain("In use"));
    expect(node.textContent).not.toContain("Version 1 needs approval");
  });
});
