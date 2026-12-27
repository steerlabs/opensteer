// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { MockHostClient } from "@opensteer/client/mock";
import { unwrapRpcResult, type HostClient } from "@opensteer/client/host";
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

it("shares one read and the same wait reason between Scheduled and All automations", async () => {
  const client = await home();
  const state = client.getSnapshot();
  const env = state.environments[0]!;
  const computer = {
    ...env,
    name: "Studio",
    connected: true,
    can: { ...env.can, executeTasks: false },
    harnessDrivers: [],
  };
  vi.spyOn(client, "getSnapshot").mockReturnValue({ ...state, environments: [computer] });
  const seed = unwrapRpcResult(await client.rpc["triggers.list"]({})).triggers.find(
    (item) => item.name === "Morning email summary",
  )!;
  const latestOccurrence = {
    ...seed.latestOccurrence,
    environmentId: env.id,
    status: "pending",
    sent: false,
  };
  const list = vi.fn(async () => ({
    ok: true,
    data: { triggers: [{ ...seed, latestOccurrence }] },
  }));
  Object.defineProperty(client.rpc, "triggers.list", { value: list });
  function Probe() {
    const { summaries } = useAutomations(client);
    return <span>{summaries?.[0]?.waitingReason ?? summaries?.[0]?.name}</span>;
  }
  const container = document.createElement("div");
  const root = createRoot(container);
  mounted.push(root);
  await act(async () =>
    root.render(
      <>
        <Probe />
        <Probe />
      </>,
    ),
  );
  await vi.waitFor(() => expect(container.querySelector("span")?.textContent).toBeTruthy());
  expect.soft(list).toHaveBeenCalledTimes(1);
  const why = "Waiting: tasks are turned off on Studio. Turn them on for it in Devices.";
  expect([...container.children].map((child) => child.textContent)).toEqual([why, why]);
});

it.each(["loaded", "loading"])(
  "never shows another Home's automations when switching while the first list is %s",
  async (state) => {
    const first = await home();
    const second = await home();
    const answer = await first.rpc["triggers.list"]({});
    expect(unwrapRpcResult(answer).triggers.length).toBeGreaterThan(0);
    const pending = Promise.withResolvers<typeof answer>();
    const list = vi.fn(() => pending.promise);
    Object.defineProperty(first.rpc, "triggers.list", { value: list });
    // Leave the new Home unanswered, including when the old reply arrives late.
    Object.defineProperty(second.rpc, "triggers.list", {
      value: () => new Promise(() => undefined),
    });
    const renders: { client: HostClient; read: AutomationsRead }[] = [];
    const Probe = ({ client }: { readonly client: HostClient }) => {
      renders.push({ client, read: useAutomations(client) });
      return null;
    };
    const root = createRoot(document.createElement("div"));
    mounted.push(root);
    await act(async () => root.render(createElement(Probe, { client: first })));
    await vi.waitFor(() => expect(list).toHaveBeenCalled());
    if (state === "loaded") {
      await act(async () => pending.resolve(answer));
      await vi.waitFor(() => expect(renders.at(-1)!.read.summaries?.length).toBeGreaterThan(0));
    }

    await act(async () => root.render(createElement(Probe, { client: second })));
    if (state === "loading") await act(async () => pending.resolve(answer));
    const underSecond = renders.filter((render) => render.client === second);
    expect(underSecond.length).toBeGreaterThan(0);
    for (const render of underSecond) {
      expect(render.read.summaries).toBeNull();
      expect(render.read.error).toBeNull();
    }
  },
);
