// @vitest-environment happy-dom
import { act, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { MockHostClient } from "@opensteer/client/mock";
import { unwrapRpcResult, type HostClient } from "@opensteer/client/host";
import { SettingsLayerContext } from "../workspace/navigation.js";
import { AutomationDetailPage } from "./automation-detail.js";

const harness = vi.hoisted(() => ({ client: null as unknown as HostClient, done: vi.fn() }));
vi.mock("../app-shell.js", () => ({
  useShell: () => ({
    hostClient: harness.client,
    snapshot: useSyncExternalStore(harness.client.subscribe, harness.client.getSnapshot),
    openMobileNavigation: () => {},
  }),
}));
vi.mock(import("../workspace/workspace-context.js"), async (original) => ({
  ...(await original()),
  useWorkspace: () => ({ nav: { openConversation: vi.fn() } }) as never,
}));
vi.mock("../start-task.js", () => ({ useStartTask: () => vi.fn() }));
vi.mock("../pop-up.js", () => ({ usePopUps: () => ({ done: harness.done, failed: vi.fn() }) }));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | undefined;
let client: MockHostClient | undefined;
afterEach(() => {
  act(() => root?.unmount());
  client?.dispose();
  root = undefined;
  client = undefined;
  harness.done.mockClear();
  document.body.replaceChildren();
});

it("dispatches Run now without injecting a web-only payload", async () => {
  client = new MockHostClient({ latencyMs: 0 });
  await client.load();
  harness.client = client;
  const trigger = unwrapRpcResult(await client.rpc["triggers.list"]({})).triggers.find(
    (item) =>
      item.source.kind === "schedule" &&
      item.source.schedule.kind === "cron" &&
      item.nextFireAt !== null,
  )!;
  const dispatch = vi.spyOn(client, "dispatch");

  const node = document.createElement("div");
  document.body.append(node);
  root = createRoot(node);
  await act(async () =>
    root!.render(
      <MemoryRouter initialEntries={[`/automations/${trigger.id}`]}>
        <SettingsLayerContext value={{ open: false } as never}>
          <Routes>
            <Route path="/automations/:triggerId" element={<AutomationDetailPage />} />
          </Routes>
        </SettingsLayerContext>
      </MemoryRouter>,
    ),
  );
  await vi.waitFor(() => expect(node.textContent).toContain(trigger.name), { timeout: 2000 });

  const runNow = [...node.querySelectorAll("button")].find(
    (button) => button.textContent?.trim() === "Run now",
  )!;
  await act(async () => runNow.click());
  await vi.waitFor(() => expect(harness.done).toHaveBeenCalledWith("Queued"));

  const command = dispatch.mock.calls.find(([sent]) => sent.type === "trigger.run")?.[0];
  expect(command).toBeDefined();
  expect(command).toMatchObject({ type: "trigger.run", triggerId: trigger.id });
  expect("payload" in command!).toBe(false);
});
