// @vitest-environment happy-dom
import { act, useSyncExternalStore } from "react";
import { MemoryRouter } from "react-router";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { DeviceIdSchema } from "@opensteer/core";
import { MockHostClient } from "@opensteer/client/mock";
import { HostClientRequestError, unwrapRpcResult, type HostClient } from "@opensteer/client/host";
import type { InstalledPluginView, PluginServerView } from "@opensteer/protocol";
import { ToastProvider } from "../toast.js";
import { PluginServer } from "./plugin-server.js";

const harness = vi.hoisted(() => ({ client: null as unknown as HostClient }));
vi.mock("../app-shell.js", () => ({
  useShell: () => ({
    hostClient: harness.client,
    snapshot: useSyncExternalStore(harness.client.subscribe, harness.client.getSnapshot),
    openMobileNavigation: () => {},
  }),
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const macMini = DeviceIdSchema.parse("rnr_11111111-1111-4111-8111-111111111111");
const macBook = DeviceIdSchema.parse("rnr_33333333-3333-4333-8333-333333333333");
const studioMac = DeviceIdSchema.parse("rnr_88888888-8888-4888-8888-888888888888");

let root: Root | undefined;
let client: MockHostClient | undefined;
afterEach(() => {
  act(() => root?.unmount());
  client?.dispose();
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

async function mountServer(
  options: {
    pluginId?: string;
    pluginInstallationsAvailable?: boolean;
    mutate?: (detail: InstalledPluginView) => InstalledPluginView;
  } = {},
) {
  const host = new MockHostClient({
    latencyMs: 0,
    ...(options.pluginInstallationsAvailable !== undefined
      ? { pluginInstallationsAvailable: options.pluginInstallationsAvailable }
      : {}),
  });
  client = host;
  await host.load();
  const pluginId = options.pluginId ?? "plg_notes_search";
  const readDetail = async () => {
    const raw = unwrapRpcResult(await host.rpc["plugins.get"]({ pluginId }));
    return options.mutate ? options.mutate(raw) : raw;
  };
  let data = await readDetail();
  const dispatch = vi.spyOn(host, "dispatch");
  harness.client = host;
  const node = document.createElement("div");
  document.body.append(node);
  root = createRoot(node);
  const render = () => {
    root!.render(
      <MemoryRouter>
        <ToastProvider>
          <PluginServer
            plugin={data.plugin}
            server={data.server!}
            reload={() => {
              void readDetail().then((fresh) => {
                data = fresh;
                act(() => render());
              });
            }}
          />
        </ToastProvider>
      </MemoryRouter>,
    );
  };
  await act(async () => render());
  const section = () => node.querySelector<HTMLElement>('[aria-label="Server"]')!;
  const buttons = (container: ParentNode = section()) => [
    ...container.querySelectorAll<HTMLButtonElement>("button"),
  ];
  const button = (label: string, container: ParentNode = section()) =>
    buttons(container).find(
      (b) => b.getAttribute("aria-label") === label || b.textContent === label,
    );
  const click = async (label: string, container: ParentNode = section()) => {
    const target = button(label, container);
    if (!target)
      throw new Error(
        `Missing button "${label}" in ${buttons(container)
          .map((b) => b.getAttribute("aria-label") ?? b.textContent)
          .join(", ")}`,
      );
    await act(async () => target.click());
  };
  const selectComputer = async (deviceId: string) => {
    const select = section().querySelector<HTMLSelectElement>("select")!;
    await act(async () => {
      select.value = deviceId;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
  };
  const typeInput = async (input: HTMLInputElement, value: string) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  return {
    host,
    pluginId,
    section,
    button,
    click,
    selectComputer,
    typeInput,
    dispatch,
    rerender: async () => {
      data = await readDetail();
      await act(async () => render());
    },
  };
}

it("renders one launch installation like before, with Add to another computer and Remove", async () => {
  const ui = await mountServer();
  const rows = [...ui.section().querySelectorAll(".card__row")];
  expect(rows[0]?.querySelector(".card__row-title")?.textContent).toBe("Running");
  const link = rows[0]?.querySelector<HTMLAnchorElement>("a");
  expect(link?.textContent).toBe("Mac mini");
  expect(link?.getAttribute("href")).toContain(macMini);
  expect(ui.button("Stop server")).toBeDefined();
  expect(ui.button("Remove")).toBeDefined();
  expect(ui.section().textContent).toContain("Add to another computer");
  expect(ui.button("Add")).toBeDefined();
  expect(ui.section().textContent).toContain("Secrets");
  expect(ui.button("Edit secrets")).toBeDefined();

  // The select offers only computers that do not already have this plugin.
  const options = [...ui.section().querySelectorAll<HTMLOptionElement>("select option")].map(
    (option) => option.value,
  );
  expect(options).toEqual(["", macBook, studioMac]);

  await ui.selectComputer(macBook);
  await ui.click("Add");
  expect(ui.dispatch).toHaveBeenCalledWith(
    expect.objectContaining({
      type: "plugins.server.install",
      pluginId: "plg_notes_search",
      deviceId: macBook,
    }),
  );
});

it("renders two installations with independent state, errors, start/stop, secrets, and remove", async () => {
  const ui = await mountServer({
    mutate: (detail) => ({
      ...detail,
      server: {
        ...detail.server!,
        installations: [
          {
            deviceId: macMini,
            state: "running",
            desiredState: "running",
            lastError: null,
            version: 1,
          },
          {
            deviceId: macBook,
            state: "failed",
            desiredState: "running",
            lastError: "API key rejected",
            version: 1,
          },
        ],
      },
    }),
  });
  const text = ui.section().textContent ?? "";
  expect(text).toContain("Mac mini");
  expect(text).toContain("Running");
  expect(text).toContain("Alex's MacBook Pro");
  expect(text).toContain("Failed · API key rejected");
  expect(text).toContain("Ask an agent to check this server");
  // Standalone Secrets row disappears when secrets are shown per computer.
  expect(text).not.toContain("declared");
  // The Add select excludes both computers that already have the plugin.
  const remaining = [...ui.section().querySelectorAll<HTMLOptionElement>("select option")].map(
    (option) => option.value,
  );
  expect(remaining).toEqual(["", studioMac]);

  await ui.click("Stop server on Mac mini");
  expect(ui.dispatch).toHaveBeenLastCalledWith(
    expect.objectContaining({
      type: "plugins.server.stop",
      pluginId: "plg_notes_search",
      deviceId: macMini,
    }),
  );

  // Also install on MacBook in the mock so start/secrets/uninstall succeed against mock state.
  await ui.host.dispatch({
    type: "plugins.server.install",
    pluginId: "plg_notes_search",
    deviceId: macBook,
    idempotencyKey: "seed-macbook",
  });
  ui.dispatch.mockClear();

  await ui.click("Start server on Alex's MacBook Pro");
  expect(ui.dispatch).toHaveBeenLastCalledWith(
    expect.objectContaining({
      type: "plugins.server.start",
      pluginId: "plg_notes_search",
      deviceId: macBook,
    }),
  );

  await ui.click("Edit secrets on Alex's MacBook Pro");
  await vi.waitFor(() =>
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      "Edit server secrets — Alex's MacBook Pro",
    ),
  );
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  await vi.waitFor(() => expect(dialog.querySelector('input[type="password"]')).not.toBeNull());
  const secretInput = dialog.querySelector<HTMLInputElement>('input[type="password"]')!;
  await ui.typeInput(secretInput, "sk-macbook-123");
  await ui.click("Save", dialog);
  expect(ui.dispatch).toHaveBeenLastCalledWith(
    expect.objectContaining({
      type: "plugins.server.secrets.set",
      pluginId: "plg_notes_search",
      deviceId: macBook,
      secrets: { NOTES_TOKEN: "sk-macbook-123" },
    }),
  );

  await ui.click("Remove from Alex's MacBook Pro");
  expect(ui.dispatch).toHaveBeenLastCalledWith(
    expect.objectContaining({
      type: "plugins.server.uninstall",
      pluginId: "plg_notes_search",
      deviceId: macBook,
    }),
  );
});

it("keeps Move wording and omits Remove for a start server", async () => {
  const ui = await mountServer({
    pluginId: "app_10000000-0000-4000-8000-000000000002",
  });
  expect(ui.section().textContent).toContain("Run on another computer");
  expect(ui.button("Move")).toBeDefined();
  expect(ui.button("Add")).toBeUndefined();
  expect(ui.button("Remove")).toBeUndefined();

  await ui.selectComputer(macBook);
  await ui.click("Move");
  expect(ui.dispatch).toHaveBeenCalledWith(
    expect.objectContaining({
      type: "plugins.server.install",
      pluginId: "app_10000000-0000-4000-8000-000000000002",
      deviceId: macBook,
    }),
  );
});

it("keeps Move wording and omits Remove for a launch server with multiple: false", async () => {
  const ui = await mountServer({
    mutate: (detail) => ({
      ...detail,
      server: {
        ...detail.server!,
        kind: "launch",
        multiple: false,
      },
    }),
  });
  expect(ui.section().textContent).toContain("Run on another computer");
  expect(ui.button("Move")).toBeDefined();
  expect(ui.button("Add")).toBeUndefined();
  expect(ui.button("Remove")).toBeUndefined();

  await ui.selectComputer(macBook);
  await ui.click("Move");
  expect(ui.dispatch).toHaveBeenCalledWith(
    expect.objectContaining({
      type: "plugins.server.place",
      pluginId: "plg_notes_search",
      targetDeviceId: macBook,
      version: 1,
    }),
  );
});

it("requests the selected computer's secrets list and shows its own stored state", async () => {
  const ui = await mountServer();
  await ui.host.dispatch({
    type: "plugins.server.install",
    pluginId: "plg_notes_search",
    deviceId: macBook,
    idempotencyKey: "install-macbook-for-secrets",
  });
  await ui.host.dispatch({
    type: "plugins.server.secrets.set",
    pluginId: "plg_notes_search",
    deviceId: macMini,
    secrets: { NOTES_TOKEN: "sk-mac-mini-only" },
    idempotencyKey: "set-mac-mini-secret",
  });
  await ui.rerender();

  const secretsList = vi.fn(ui.host.rpc["plugins.server.secrets.list"]);
  Object.defineProperty(ui.host.rpc, "plugins.server.secrets.list", {
    configurable: true,
    value: secretsList,
  });

  await ui.click("Edit secrets on Alex's MacBook Pro");
  await vi.waitFor(() =>
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      "Edit server secrets — Alex's MacBook Pro",
    ),
  );
  const macBookDialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  await vi.waitFor(() =>
    expect(macBookDialog.querySelector('input[type="password"]')).not.toBeNull(),
  );
  expect(secretsList).toHaveBeenCalledWith({
    pluginId: "plg_notes_search",
    deviceId: macBook,
  });
  expect(
    macBookDialog
      .querySelector<HTMLInputElement>('input[type="password"]')
      ?.getAttribute("placeholder"),
  ).toBeNull();
  await ui.click("Cancel", macBookDialog);

  secretsList.mockClear();
  await ui.click("Edit secrets on Mac mini");
  await vi.waitFor(() =>
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      "Edit server secrets — Mac mini",
    ),
  );
  const macMiniDialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  await vi.waitFor(() =>
    expect(macMiniDialog.querySelector('input[type="password"]')).not.toBeNull(),
  );
  expect(secretsList).toHaveBeenCalledWith({
    pluginId: "plg_notes_search",
    deviceId: macMini,
  });
  expect(
    macMiniDialog
      .querySelector<HTMLInputElement>('input[type="password"]')
      ?.getAttribute("placeholder"),
  ).toBe("Saved. Leave blank to keep it.");
});

it("falls back to single-computer plugins.server.place without deviceId on an older Home", async () => {
  const ui = await mountServer({ pluginInstallationsAvailable: false });
  const secretsList = vi.fn(ui.host.rpc["plugins.server.secrets.list"]);
  Object.defineProperty(ui.host.rpc, "plugins.server.secrets.list", {
    configurable: true,
    value: secretsList,
  });
  expect(ui.section().textContent).toContain("Run on another computer");
  expect(ui.button("Move")).toBeDefined();
  expect(ui.button("Remove")).toBeUndefined();

  await ui.click("Stop server");
  const stopCall = ui.dispatch.mock.calls.at(-1)?.[0];
  expect(stopCall).toMatchObject({
    type: "plugins.server.stop",
    pluginId: "plg_notes_search",
  });
  expect(stopCall).not.toHaveProperty("deviceId");

  await ui.selectComputer(macBook);
  await ui.click("Move");
  expect(ui.dispatch).toHaveBeenLastCalledWith(
    expect.objectContaining({
      type: "plugins.server.place",
      pluginId: "plg_notes_search",
      targetDeviceId: macBook,
      version: 1,
    }),
  );

  await ui.click("Edit secrets");
  await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).not.toBeNull());
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  await vi.waitFor(() => expect(dialog.querySelector('input[type="password"]')).not.toBeNull());
  expect(secretsList).toHaveBeenCalledWith({ pluginId: "plg_notes_search" });
  expect(secretsList.mock.calls.at(-1)?.[0]).not.toHaveProperty("deviceId");
  await ui.typeInput(
    dialog.querySelector<HTMLInputElement>('input[type="password"]')!,
    "legacy-key",
  );
  await ui.click("Save", dialog);
  const secretsCall = ui.dispatch.mock.calls.at(-1)?.[0];
  expect(secretsCall).toMatchObject({
    type: "plugins.server.secrets.set",
    pluginId: "plg_notes_search",
    secrets: { NOTES_TOKEN: "legacy-key" },
  });
  expect(secretsCall).not.toHaveProperty("deviceId");
});

it("shows Home refusals with the Home's own reason", async () => {
  const ui = await mountServer();
  const reason = "This plugin runs on linux. Choose a compatible computer.";
  ui.dispatch.mockRejectedValueOnce(
    new HostClientRequestError({
      code: "conflict",
      message: reason,
      provenance: "host",
      status: 409,
    }),
  );
  await ui.selectComputer(macBook);
  await ui.click("Add");
  await vi.waitFor(() =>
    expect(ui.section().querySelector('[role="alert"]')?.textContent).toBe(reason),
  );

  const sandboxReason = "This plugin has a sandbox. Its server runs on one computer at a time.";
  ui.dispatch.mockRejectedValueOnce(
    new HostClientRequestError({
      code: "conflict",
      message: sandboxReason,
      provenance: "host",
      status: 409,
    }),
  );
  await ui.click("Add");
  await vi.waitFor(() =>
    expect(ui.section().querySelector('[role="alert"]')?.textContent).toBe(sandboxReason),
  );

  const offlineReason =
    "That computer is offline. Retry when it is online. This start was not queued.";
  ui.dispatch.mockRejectedValueOnce(
    new HostClientRequestError({
      code: "runner_offline",
      message: offlineReason,
      provenance: "host",
      status: 503,
    }),
  );
  await ui.click("Stop server");
  await vi.waitFor(() =>
    expect(ui.section().querySelector('[role="alert"]')?.textContent).toBe(offlineReason),
  );
});

it("shows No computer chosen and lets the person add one when zero installations remain", async () => {
  const ui = await mountServer({
    mutate: (detail) => ({
      ...detail,
      server: {
        ...(detail.server as PluginServerView),
        computerId: null,
        state: "stopped",
        desiredState: "stopped",
        installations: [],
      },
    }),
  });
  expect(ui.section().textContent).toContain("No computer chosen");
  expect(ui.section().textContent).toContain("Run on a computer");
  expect(ui.button("Add")).toBeDefined();
  expect(ui.button("Edit secrets")).toBeUndefined();
});
