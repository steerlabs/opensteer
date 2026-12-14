// @vitest-environment happy-dom
import { act } from "react";
import { MemoryRouter } from "react-router";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { MockHostClient } from "@opensteer/client/mock";
import { ShareButton } from "./app-share.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
let client: MockHostClient | undefined;
afterEach(() => {
  act(() => root?.unmount());
  client?.dispose();
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

async function app(page: boolean) {
  const host = new MockHostClient({ latencyMs: 0 });
  client = host;
  await host.load();
  const listed = await host.rpc["plugins.installed.list"]({});
  if (!listed.ok) throw new Error("Missing mock plugins");
  const plugin = listed.data.plugins?.find(
    (each) => each.hasPage === page && (!page || !each.server),
  );
  if (!plugin) throw new Error("Missing a mock plugin");
  // Each read of the plugin's detail, so the test waits for the one the button makes.
  const read = host.rpc["plugins.get"];
  const reads: Promise<unknown>[] = [];
  Object.defineProperty(host, "rpc", {
    value: new Proxy(host.rpc, {
      get: (rpc, name) =>
        name === "plugins.get"
          ? (input: Parameters<typeof read>[0]) => {
              const answer = read(input);
              reads.push(answer);
              return answer;
            }
          : Reflect.get(rpc, name),
    }),
  });
  const node = document.createElement("div");
  document.body.append(node);
  root = createRoot(node);
  await act(async () =>
    root!.render(
      <MemoryRouter>
        <ShareButton hostClient={host} pluginId={plugin.id} />
      </MemoryRouter>,
    ),
  );
  // The plugin's detail reads in the background; the button waits for it.
  await vi.waitFor(() => expect(reads.length).toBeGreaterThan(0));
  await act(async () => {
    await Promise.all(reads);
  });
  return { host, node, plugin };
}

const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const press = (element: HTMLElement | null | undefined) => act(async () => element!.click());
const inDialog = (label: string) =>
  [...dialog()!.querySelectorAll<HTMLButtonElement>("button")].find((button) =>
    button.textContent?.includes(label),
  );

it("shares an app from its Share button in one step, and hands over its link", async () => {
  const { host, node, plugin } = await app(true);
  const dispatch = vi.spyOn(host, "dispatch");
  const share = await vi.waitFor(() => node.querySelector<HTMLButtonElement>("button")!);
  expect(share.textContent).toBe("Share");
  expect(share.hasAttribute("data-shared")).toBe(false);

  await press(share);
  expect(dialog()?.getAttribute("aria-label")).toBe(`Share ${plugin.name}`);
  expect(inDialog("Copy link")?.disabled).toBe(true);
  await press(inDialog("Anyone with the link"));
  await vi.waitFor(() => expect(inDialog("Copy link")?.disabled).toBe(false));
  expect(dispatch.mock.calls.map(([command]) => command.type)).toEqual(["plugins.share.grant"]);
  expect(inDialog("Anyone with the link")?.getAttribute("aria-checked")).toBe("true");
  expect(dialog()?.textContent).toContain("Live");
  expect(inDialog("Copy link")?.disabled).toBe(false);
  expect(share.hasAttribute("data-shared")).toBe(true);

  await press(inDialog("Done"));
  expect(dialog()).toBeNull();
});

it("shows no Share button for an app with no page to share", async () => {
  const { node } = await app(false);
  expect(node.querySelector("button")).toBeNull();
});
