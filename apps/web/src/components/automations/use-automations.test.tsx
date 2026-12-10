// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { MockHostClient } from "@opensteer/client/mock";
import type { HostClient } from "@opensteer/client/host";
import { useAutomations, type AutomationsRead } from "./use-automations.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const mounted: Root[] = [];
const clients: MockHostClient[] = [];
afterEach(() => {
  for (const root of mounted.splice(0)) act(() => root.unmount());
  for (const client of clients.splice(0)) client.dispose();
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

async function home(): Promise<MockHostClient> {
  const client = new MockHostClient({ latencyMs: 0 });
  await client.load();
  clients.push(client);
  return client;
}

it("never shows one Home's automations under another, not even for the render of the switch", async () => {
  const first = await home();
  const second = await home();
  // The second Home has not answered yet when it is switched to.
  const rpc = second.rpc;
  Object.defineProperty(second, "rpc", {
    value: new Proxy(rpc, {
      get: (target, name, receiver) =>
        name === "triggers.list"
          ? () => new Promise(() => undefined)
          : Reflect.get(target, name, receiver),
    }),
  });
  const renders: { client: HostClient; read: AutomationsRead }[] = [];
  const Probe = ({ client }: { readonly client: HostClient }) => {
    renders.push({ client, read: useAutomations(client) });
    return null;
  };
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  mounted.push(root);
  await act(async () => root.render(createElement(Probe, { client: first })));
  await vi.waitFor(() => expect(renders.at(-1)!.read.summaries?.length).toBeGreaterThan(0));

  await act(async () => root.render(createElement(Probe, { client: second })));
  const underSecond = renders.filter((render) => render.client === second);
  expect(underSecond.length).toBeGreaterThan(0);
  for (const render of underSecond) {
    expect(render.read.summaries).toBeNull();
    expect(render.read.error).toBeNull();
  }
});
