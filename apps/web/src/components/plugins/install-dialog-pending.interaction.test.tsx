// @vitest-environment happy-dom
import { act, useState, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation, useNavigate } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MockHostClient } from "@opensteer/client/mock";
import type { HostClient } from "@opensteer/client/host";
import { PluginConnectWindow, type PluginConnectInput } from "./plugin-connect.js";
import { PluginsArea } from "./plugins-area.js";

const harness = vi.hoisted(() => ({
  client: null as unknown as HostClient,
  lastAction: null as Promise<unknown> | null,
  navigate: null as unknown as ReturnType<typeof useNavigate>,
  open: null as unknown as (input: PluginConnectInput) => void,
  pathname: "",
}));
vi.mock("../use-action.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../use-action.js")>();
  const act: typeof actual.act = (...args) => {
    const pending = actual.act(...args);
    harness.lastAction = pending;
    return pending;
  };
  return { ...actual, act };
});
vi.mock("../app-shell.js", () => {
  const useShell = () => ({
    hostClient: harness.client,
    snapshot: useSyncExternalStore(harness.client.subscribe, harness.client.getSnapshot),
    desktopBridge: null,
    openMobileNavigation: () => {},
    openPluginConnect: (input: PluginConnectInput) => harness.open(input),
  });
  return { useOptionalShell: useShell, useShell };
});

function Area() {
  const [input, setInput] = useState<PluginConnectInput | null>(null);
  harness.open = setInput;
  harness.navigate = useNavigate();
  harness.pathname = useLocation().pathname;
  return (
    <>
      <PluginsArea />
      {input ? <PluginConnectWindow input={input} onClose={() => setInput(null)} /> : null}
    </>
  );
}
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | undefined;
let client: MockHostClient | undefined;
afterEach(() => {
  vi.useRealTimers();
  act(() => root?.unmount());
  client?.dispose();
  harness.lastAction = null;
  document.body.replaceChildren();
  window.localStorage.clear();
});

async function mount(path: string) {
  client = new MockHostClient({ latencyMs: 0 });
  await client.load();
  await client.rpc["plugins.accounts.list"]({});
  harness.client = client;
  const node = document.createElement("div");
  document.body.append(node);
  root = createRoot(node);
  await act(async () =>
    root!.render(
      <MemoryRouter initialEntries={[path]}>
        <Area />
      </MemoryRouter>,
    ),
  );
  return { client, node };
}

async function until(condition: () => boolean, what: string) {
  await vi.waitFor(
    async () => {
      await act(async () => undefined);
      if (!condition()) throw new Error(`${what} never happened`);
    },
    { timeout: 4_000 },
  );
}

async function type(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set?.call(
      input,
      value,
    );
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function field(label: string): HTMLInputElement {
  const prompt = [...document.querySelectorAll("label > span")].find((node) =>
    node.textContent?.startsWith(label),
  );
  const input = prompt?.closest("label")?.querySelector("input");
  if (!(input instanceof HTMLInputElement)) throw new Error(`No field ${label}`);
  return input;
}

const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');

async function tryEveryClose() {
  await act(async () => {
    dialog()!.querySelector<HTMLButtonElement>('[aria-label="Close"]')!.click();
  });
  expect(dialog()).not.toBeNull();

  await act(async () => {
    document.querySelector<HTMLButtonElement>('[aria-label="Close dialog"]')?.click();
  });
  expect(dialog()).not.toBeNull();

  await act(async () => {
    dialog()!.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
  });
  expect(dialog()).not.toBeNull();
}

describe("Plugin install dialog while installing", () => {
  it("stays open while a catalog install is pending, shows a failure, and closes afterwards", async () => {
    const { client: host } = await mount("/settings/plugins/catalog");
    await until(
      () => document.querySelector('[aria-label="Install Google Calendar"]') !== null,
      "Google Calendar appeared in the catalog",
    );

    type DispatchResult = Awaited<ReturnType<HostClient["dispatch"]>>;
    let finishInstall: ((result: DispatchResult) => void) | undefined;
    const originalDispatch = host.dispatch.bind(host);
    vi.spyOn(host, "dispatch").mockImplementation((command) => {
      if (command.type === "plugins.install") {
        return new Promise<DispatchResult>((resolve) => {
          finishInstall = resolve;
        });
      }
      return originalDispatch(command);
    });

    await act(async () => {
      document.querySelector<HTMLButtonElement>('[aria-label="Install Google Calendar"]')!.click();
    });
    expect(dialog()?.textContent).toContain("Install Google Calendar?");

    await act(async () => {
      dialog()!.querySelector<HTMLButtonElement>(".btn--primary")!.click();
    });
    await until(() => finishInstall !== undefined, "install request sent");
    expect(dialog()?.textContent).toContain("Installing…");

    await tryEveryClose();

    await act(async () => {
      finishInstall!({
        type: "plugins.install",
        result: { status: "build-error", message: "Could not build Google Calendar." },
      });
    });
    await until(
      () => dialog()?.textContent?.includes("Could not build Google Calendar.") === true,
      "the build error appeared in the dialog",
    );

    await act(async () => {
      dialog()!.querySelector<HTMLButtonElement>('[aria-label="Close"]')!.click();
    });
    expect(dialog()).toBeNull();
  });

  it("stays open while an add-by-address install is pending, shows a failure, and closes afterwards", async () => {
    const { client: host } = await mount("/settings/plugins/catalog");
    const addByAddress = () =>
      [...document.querySelectorAll("button")].find((node) =>
        node.textContent?.includes("Add by address"),
      );
    await until(() => addByAddress() !== undefined, "Add by address appeared");

    type DispatchResult = Awaited<ReturnType<HostClient["dispatch"]>>;
    let finishInstall: ((result: DispatchResult) => void) | undefined;
    const originalDispatch = host.dispatch.bind(host);
    vi.spyOn(host, "dispatch").mockImplementation((command) => {
      if (command.type === "plugins.install") {
        return new Promise<DispatchResult>((resolve) => {
          finishInstall = resolve;
        });
      }
      return originalDispatch(command);
    });

    await act(async () => {
      addByAddress()!.click();
    });
    expect(dialog()?.textContent).toContain("Add by address");

    await type(field("Address"), "https://mcp.example.com/mcp");
    await type(field("Name"), "Example");
    await act(async () => {
      dialog()!.querySelector<HTMLButtonElement>(".btn--primary")!.click();
    });
    await until(() => finishInstall !== undefined, "address install request sent");
    expect(dialog()?.textContent).toContain("Installing…");
    expect(field("Address").disabled).toBe(true);
    expect(field("Name").disabled).toBe(true);

    await tryEveryClose();

    await act(async () => {
      finishInstall!({
        type: "plugins.install",
        result: { status: "build-error", message: "Could not reach server." },
      });
    });
    await until(
      () => dialog()?.textContent?.includes("It didn't build: Could not reach server.") === true,
      "the address build error appeared in the dialog",
    );

    await act(async () => {
      dialog()!.querySelector<HTMLButtonElement>('[aria-label="Close"]')!.click();
    });
    expect(dialog()).toBeNull();
  });

  it("does not navigate away if the dialog unmounts before an install completes", async () => {
    const { client: host } = await mount("/settings/plugins/catalog");
    await until(
      () => document.querySelector('[aria-label="Install Google Calendar"]') !== null,
      "Google Calendar appeared in the catalog",
    );

    type DispatchResult = Awaited<ReturnType<HostClient["dispatch"]>>;
    let finishInstall: ((result: DispatchResult) => void) | undefined;
    const originalDispatch = host.dispatch.bind(host);
    vi.spyOn(host, "dispatch").mockImplementation((command) => {
      if (command.type === "plugins.install") {
        return new Promise<DispatchResult>((resolve) => {
          finishInstall = resolve;
        });
      }
      return originalDispatch(command);
    });

    await act(async () => {
      document.querySelector<HTMLButtonElement>('[aria-label="Install Google Calendar"]')!.click();
    });
    await act(async () => {
      dialog()!.querySelector<HTMLButtonElement>(".btn--primary")!.click();
    });
    await until(() => finishInstall !== undefined, "install request sent");
    const pendingInstall = harness.lastAction;
    if (!pendingInstall) throw new Error("install action never started");

    await act(async () => {
      void harness.navigate("/settings/plugins");
    });
    expect(harness.pathname).toBe("/settings/plugins");
    expect(dialog()).toBeNull();

    await act(async () => {
      finishInstall!({
        type: "plugins.install",
        result: { status: "installed", pluginId: "plg_google_calendar" },
      });
    });
    await act(() => pendingInstall.then(() => undefined));
    expect(harness.pathname).toBe("/settings/plugins");
  });
});
