// @vitest-environment happy-dom
import { act, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MockHostClient } from "@opensteer/client/mock";
import type { HostClient } from "@opensteer/client/host";
import { PluginConnectWindow } from "./plugin-connect.js";

const harness = vi.hoisted(() => ({
  client: null as unknown as HostClient,
}));
vi.mock("../app-shell.js", () => ({
  useOptionalShell: () => null,
  useShell: () => ({
    desktopBridge: null,
    hostClient: harness.client,
    openMobileNavigation: () => {},
    openPluginConnect: () => {},
    snapshot: useSyncExternalStore(harness.client.subscribe, harness.client.getSnapshot),
  }),
}));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | undefined;
let client: MockHostClient;
beforeEach(() => {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
  });
});
afterEach(() => {
  act(() => root?.unmount());
  client.dispose();
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.body.replaceChildren();
  window.history.replaceState(null, "", "/");
});

const connect = () => document.querySelector<HTMLElement>(".dialog--question");
const words = () => connect()?.textContent ?? "";
const primary = () => connect()?.querySelector<HTMLElement>(".connect-window__primary") ?? null;

async function until<T>(check: () => T): Promise<T> {
  for (let turn = 0; ; turn += 1)
    try {
      return check();
    } catch (error) {
      if (turn === 200) throw error;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(50);
      });
    }
}
function control(label: string) {
  const found = [...document.querySelectorAll<HTMLElement>("button, a, summary")].find((entry) => {
    const name = entry.getAttribute("aria-label") ?? entry.textContent?.trim() ?? "";
    return name === label;
  });
  if (!found) throw new Error(`No control ${label}`);
  return found;
}
async function press(label: string) {
  const target = control(label);
  await act(async () => target.click());
}
async function go(label: string) {
  await until(() => {
    expect(primary()?.textContent).toBe(label);
    expect(primary()?.getAttribute("aria-disabled")).toBeNull();
  });
  await act(async () => primary()!.click());
}
function field(label: string) {
  const found = [...connect()!.querySelectorAll("label")].find((entry) =>
    entry.textContent?.startsWith(label),
  );
  return found!.querySelector<HTMLInputElement | HTMLSelectElement>("input, select")!;
}
async function type(label: string, value: string) {
  const input = field(label);
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it("notifies the opener after saving a custom sign-in app even when closed with Escape", async () => {
  window.history.replaceState(null, "", "/?mock-plugins=connect");
  client = new MockHostClient({ latencyMs: 0 });
  const ready = client.load().then(() => client.rpc["plugins.accounts.list"]({}));
  await vi.advanceTimersByTimeAsync(2_000);
  await ready;
  harness.client = client;

  const onChanged = vi.fn();
  const onClose = vi.fn();
  const node = document.createElement("div");
  document.body.append(node);
  root = createRoot(node);
  await act(async () =>
    root!.render(
      <MemoryRouter>
        <PluginConnectWindow
          input={{
            purpose: "own-app",
            target: { pluginId: "plg_spotify", requirement: "spotify", scope: "user" },
            onChanged,
            onClosed: () => {},
          }}
          onClose={onClose}
        />
      </MemoryRouter>,
    ),
  );

  await until(() => expect(words()).toContain("Create an app at Spotify"));
  await press("I've created it");
  await type("Client ID", "first");
  await type("Client secret", "secret");
  await go("Save");
  await until(() => expect(words()).toContain("Next time you connect Spotify, it uses your app."));

  await act(async () => {
    connect()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });

  expect(onClose).toHaveBeenCalledOnce();
  expect(onChanged).toHaveBeenCalledOnce();
});
