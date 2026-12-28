// @vitest-environment happy-dom
import { act, useState, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { controlledClientSession } from "@opensteer/client/test-support";
import { MockHostClient, mockCompanyState, mockMacBookDeviceId } from "@opensteer/client/mock";
import type { ConnectionController } from "@opensteer/client/connections";
import { shareApp, stopSharingApp, type HostClient } from "@opensteer/client/host";
import { createId, RequestSchema } from "@opensteer/core";
import { PluginConnectWindow, type PluginConnectInput } from "./plugin-connect.js";
import { PluginsArea } from "./plugins-area.js";
import { ThreadPluginAction } from "./plugin-request-action.js";

/*
 * The Plugins area's background controls a person must be able to reach, over
 * the mock Host: endpoints existed for these while no screen offered them.
 *
 * What can go wrong:
 * - a manual webhook setup shows its instructions but has nothing to finish
 *   it with, or a setup that asks for nothing has no "Done";
 * - a saved account outlives every plugin that used it with nowhere to remove it;
 * - a live workflow run that isn't among the first rows has no Stop;
 * - background work the Host publishes leaves an open plugin showing what was;
 * - a row says a plugin works while it waits for the person, or a page asks for something with no
 *   button that does it;
 * - removing Messages doesn't say that texting Opensteer stops;
 * - an update stops a plugin until a sign-in the person is left to find;
 * - a plugin that runs on a Mac is offered with nowhere to put it.
 */

const harness = vi.hoisted(() => ({
  client: null as unknown as HostClient,
  open: null as unknown as (input: PluginConnectInput) => void,
}));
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
/** The shell's part: the window that connects an account, over the page that asked for it. */
function Area() {
  const [input, setInput] = useState<PluginConnectInput | null>(null);
  harness.open = setInput;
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
  document.body.replaceChildren();
  window.localStorage.clear();
});

async function host(options: ConstructorParameters<typeof MockHostClient>[0] = {}) {
  client = new MockHostClient({ latencyMs: 0, ...options });
  await client.load();
  // The mock engine takes a moment to start on its first read, as the real one does.
  await client.rpc["plugins.accounts.list"]({});
  harness.client = client;
  return client;
}

async function mount(path: string, existing?: MockHostClient) {
  const client = existing ?? (await host());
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
const text = () => document.body.textContent ?? "";
function button(label: string): HTMLButtonElement {
  const found = [...document.querySelectorAll<HTMLButtonElement>("button, a")].find(
    (candidate) =>
      candidate.getAttribute("aria-label") === label ||
      candidate.textContent?.trim() === label ||
      candidate.querySelector(".card__row-title")?.textContent === label,
  );
  if (!found) throw new Error(`No control ${label}`);
  return found as HTMLButtonElement;
}
async function press(label: string) {
  await act(async () => button(label).click());
}

it.each([
  ["Keep blocked", { action: "accept", content: { approval_choice: "DENY_ONCE" } }],
  ["Cancel", { action: "cancel" }],
] as const)("sends the exact MCP response for %s", async (label, value) => {
  const client = await host();
  const dispatch = vi.spyOn(client, "dispatch").mockResolvedValue({ type: "request.respond" });
  const request = RequestSchema.parse({
    id: createId("request"),
    callId: "workspace-form",
    kind: "plugin.input",
    mode: "durable",
    originatingRunId: createId("run"),
    originatingOccurrenceId: null,
    originatingThreadId: createId("thread"),
    requestedBy: createId("user"),
    requiredActor: "owner",
    createdAt: new Date().toISOString(),
    cancellationReason: null,
    resolvedAt: null,
    resolvedBy: null,
    response: null,
    status: "pending",
    payload: { kind: "plugin.input", executionId: "exe_calendar", interactionId: "int_calendar" },
    presentation: {
      kind: "external",
      title: "Google Calendar: delete_event",
      detail: [
        "**Opensteer review demo (🔒 Private)**",
        "Thu, Dec 10",
        "",
        "- *Primary calendar*",
        "- `delete_event`",
        "",
        '<img src="https://example.test/raw" onerror="alert(1)">',
        "",
        "![tracking](https://example.test/pixel) [unsafe](javascript:alert%281%29) [data](data:text/html,evil)",
      ].join("\n"),
      subject: { kind: "plugin.input", id: "exe_calendar" },
      plugin: {
        plugin: { id: "calendar", name: "Google Calendar", author: "catalog" },
        decision: {
          kind: "input",
          tool: "delete_event",
          executionId: "exe_calendar",
          arguments: { summary: "Review event" },
          schema: {
            type: "object",
            required: ["approval_choice"],
            properties: {
              approval_choice: {
                type: "string",
                enum: ["ALLOW_ONCE", "ALLOW_TOOL_ALWAYS", "DENY_ONCE"],
                enumNames: ["Yes this time", "Always for this tool", "Keep blocked"],
              },
            },
          },
        },
      },
    },
  });
  vi.useFakeTimers({ toFake: ["performance", "setInterval", "clearInterval"] });
  const node = document.createElement("div");
  document.body.append(node);
  root = createRoot(node);
  const reviewed = { ...request, reviewedRevision: "1" };
  await act(async () => root!.render(<ThreadPluginAction disabled={false} request={reviewed} />));
  expect(node.querySelector("strong")?.textContent).toBe("Opensteer review demo (🔒 Private)");
  expect(node.querySelector("p")?.textContent).toBe(
    "Opensteer review demo (🔒 Private)\nThu, Dec 10",
  );
  expect(node.querySelector("li em")?.textContent).toBe("Primary calendar");
  expect(node.querySelector("li code")?.textContent).toBe("delete_event");
  expect(node.querySelector("img, a, [onerror]")).toBeNull();
  expect(text()).not.toContain("**Opensteer");
  expect(text()).not.toContain("Made by an agent");
  expect(text()).toContain("Google Calendar");
  expect(text()).toContain("Review event");
  expect(button("Always for this tool")).toBeDefined();
  vi.advanceTimersByTime(1_000);
  await press(label);
  expect(dispatch).toHaveBeenCalledWith(
    expect.objectContaining({
      type: "request.respond",
      response: { kind: "external", value },
    }),
  );
});
async function type(field: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set?.call(
      field,
      value,
    );
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
function field(label: string): HTMLInputElement {
  const prompt = [...document.querySelectorAll("label > span, .action-form__prompt")].find((node) =>
    node.textContent?.startsWith(label),
  );
  const input =
    prompt?.closest("label")?.querySelector("input") ??
    (prompt?.id ? document.querySelector(`input[aria-labelledby="${prompt.id}"]`) : null);
  if (!(input instanceof HTMLInputElement)) throw new Error(`No field ${label}`);
  return input;
}
async function webhookStep(host: MockHostClient, pluginId: string, webhookId: string) {
  const setup = await host.rpc["plugins.webhook.setup.get"]({ pluginId, webhookId });
  if (!setup.ok) throw new Error("setup read failed");
  return setup.data.step;
}

it("enables and disables schedules with one switch per schedule", async () => {
  const { client } = await mount("/settings/plugins/installed/plg_linear");
  const dispatch = vi.spyOn(client, "dispatch");
  await until(() => text().includes("Close stale issues"), "the schedules loaded");
  expect(text()).not.toContain("Run on its own");
  expect(text()).not.toContain("Ask me each time");
  const schedule = document.querySelector<HTMLInputElement>(
    '[role="switch"][aria-label="Run Close stale issues"]',
  );
  expect(schedule?.checked).toBe(true);
  await act(async () => schedule!.click());
  expect(dispatch).toHaveBeenCalledWith({
    enabled: false,
    idempotencyKey: expect.any(String),
    pluginId: "plg_linear",
    schedule: "Close stale issues",
    type: "plugins.schedule.configure",
  });
});

it("finishes a manual webhook setup with the secret and field the service gave", async () => {
  const { client } = await mount("/settings/plugins/installed/plg_linear");
  await until(() => text().includes("Project updates"), "the Linear plugin loaded");
  await press("Finish setting up Project updates");
  await until(() => text().includes("Workspace ID"), "the setup form opened");
  expect(text()).toContain("https://hooks.opensteer.example/hooks/v1/plugins/plg_linear/");
  expect(button("Done").disabled).toBe(true);
  await type(field("Signing secret from the service"), "whsec_from_linear");
  await type(field("Workspace ID"), "acme");
  expect(button("Done").disabled).toBe(false);
  await press("Done");
  await until(() => !text().includes("Finish setting up Project updates"), "the row updated");
  expect(await webhookStep(client, "plg_linear", "whk_linear_projects")).toBe("done");
});

it("finishes a manual webhook setup that asks for nothing with Done", async () => {
  const { client } = await mount("/settings/plugins/installed/plg_stripe");
  await until(() => text().includes("Payment events"), "the Stripe plugin loaded");
  await press("Finish setting up Payment events");
  await until(() => text().includes("Signing secret to give the service"), "the setup opened");
  // The secret Opensteer made is shown to copy; nothing is asked, so Done finishes it.
  expect(text()).toContain("whsec_mock_");
  expect(button("Done").disabled).toBe(false);
  await press("Done");
  await until(() => !text().includes("Finish setting up Payment events"), "the row updated");
  expect(await webhookStep(client, "plg_stripe", "whk_stripe_payments")).toBe("done");
});

const rowOf = (name: string) =>
  [...document.querySelectorAll<HTMLElement>(".plugins-row")].find(
    (row) => row.querySelector(".card__row-title")?.textContent === name,
  );
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');

it("says at the end of each row whether it works or the first thing it needs", async () => {
  await mount("/settings/plugins");
  await until(() => rowOf("Linear") !== undefined, "the installed list loaded");
  const said = (name: string) => rowOf(name)!.querySelector(".plugins-status")?.textContent;
  expect(said("Linear")).toBe("Working");
  expect(said("GitHub")).toBe("Connect an account");
  expect(said("Calendar")).toBe("Off in macOS");
  expect(said("Resend")).toBe("Update available");
  expect(said("Weather notes")).toBe("Off");
  expect(said("Invoice parser")).toBe("Not working");
  expect(document.querySelectorAll("ul.plugins-installed-list")).toHaveLength(1);
});

it("lists only the plugins on the computer whose page led here, and goes back to it", async () => {
  await mount(`/settings/plugins?device=${mockMacBookDeviceId}`);
  await until(() => rowOf("Messages") !== undefined, "the MacBook's plugins loaded");
  expect(text()).toContain("Plugins on Alex's MacBook Pro");
  expect(rowOf("Linear")).toBeUndefined();
  expect(document.querySelector(".plugins-back")?.getAttribute("href")).toContain(
    mockMacBookDeviceId,
  );
  expect(rowOf("Messages")!.getAttribute("href")).toContain(`?device=${mockMacBookDeviceId}`);
});

it("says the same of every plugin on a computer set to No access, and leads to that", async () => {
  const client = await host();
  await client.setAccess({ kind: "device", deviceId: mockMacBookDeviceId, access: "none" });
  await mount(`/settings/plugins?device=${mockMacBookDeviceId}`, client);
  const said = (name: string) => rowOf(name)?.querySelector(".plugins-status")?.textContent;
  await until(() => said("Messages") === "No access", "the list said so");
  expect(said("Calendar")).toBe("No access");
  const open = [...document.querySelectorAll("a")].find(
    ({ textContent }) => textContent === "Open Alex's MacBook Pro",
  );
  expect(open?.getAttribute("href")).toContain(mockMacBookDeviceId);
});

it("says once that each Mac plugin is its own app now, until it is dismissed", async () => {
  const note = () => document.querySelector(".mac-apps-note");
  const { node } = await mount("/settings/plugins");
  await until(() => note() !== null, "the note showed");
  expect(note()?.textContent).toContain("Calendar is a small app of its own");
  expect(note()?.textContent).toContain("On Alex's MacBook Pro, open Opensteer");
  await press("Dismiss");
  expect(note()).toBeNull();
  act(() => root?.unmount());
  node.remove();
  await mount("/settings/plugins", client);
  await until(() => rowOf("Linear") !== undefined, "the list came back");
  expect(note()).toBeNull();
});

it("says in one line that an update could not be installed, and what still works", async () => {
  const existing = await host();
  existing.enginePlugins.plugins.find(({ id }) => id === "plg_linear")!.update = "failed";
  await mount("/settings/plugins/installed/plg_linear", existing);
  await until(() => text().includes("couldn’t be installed"), "the page said so");
  expect(text()).toMatch(/The newest version couldn’t be installed\. Version \d+ keeps working\./u);
  expect(document.querySelector('[role="alert"], .plugins-status--error')).toBeNull();
});

it.each([
  { shared: true, persistentData: false },
  { shared: true, persistentData: true },
  { shared: false, persistentData: false },
])(
  "explains who sees a rollback and what stays (shared $shared, persistent storage $persistentData)",
  async ({ shared, persistentData }) => {
    const client = await host();
    const pluginId = client.enginePlugins.plugins.find(({ name }) => name === "Ferry tracker")!.id;
    if (persistentData)
      await client.dispatch({
        type: "plugins.hosted.deploy",
        pluginId,
        persistentData,
        idempotencyKey: "save-data",
      });
    await shareApp(client, pluginId);
    // Making the page private keeps the cloud copy, but its links no longer follow the version.
    if (!shared) await stopSharingApp(client, pluginId);
    await mount(`/settings/plugins/installed/${pluginId}`, client);
    await until(() => text().includes("Use this version"), "the versions loaded");
    expect
      .soft(text().includes("An update can clear files saved on this cloud server."))
      .toBe(!persistentData);
    expect.soft(text()).not.toContain("Stored data stays available when you switch versions.");
    await press("Use this version");
    const message = dialog()!.textContent!;
    expect(message).toContain("version 1");
    expect.soft(message).toMatch(/local data|data (?:here|at home|on your computer)/iu);
    // Only the current version is known to have a page.
    expect.soft(/anyone with the link/iu.test(message)).toBe(shared);
    expect.soft(message.includes("automatically publish shareable pages")).toBe(shared);
    expect.soft(message.includes("may keep showing the previous page")).toBe(shared);
    expect.soft(message.includes("./data")).toBe(shared && persistentData);
    expect.soft(message.includes("detach the disk")).toBe(shared && persistentData);
    expect.soft(/clear|deleted/iu.test(message)).toBe(shared && !persistentData);
  },
);

it("warns when a shared rollback can detach the current cloud disk", async () => {
  const client = await host();
  const plugin = client.enginePlugins.plugins.find(({ name }) => name === "Ferry tracker")!;
  await shareApp(client, plugin.id);
  const release = (version: number, persistentData: boolean) => ({
    id: `hdp_${crypto.randomUUID()}`,
    sourceVersion: version,
    kind: "server" as const,
    sourceSha256: "a".repeat(64),
    persistentData,
  });
  plugin.hosted = {
    ...plugin.hosted!,
    persistentData: true,
    releases: { current: release(2, true), previous: release(1, false), hasVolume: true },
  };
  await mount(`/settings/plugins/installed/${plugin.id}`, client);
  await until(() => text().includes("Use this version"), "the versions loaded");
  await press("Use this version");
  const message = dialog()!.textContent!;
  expect(message).toContain("without persistent storage");
  expect(message).toContain("detach the disk");
  expect(message).toMatch(/Only files .*\.\/data.*persistent storage/iu);
  expect(message).not.toMatch(/clear|delete/iu);
});

it("updates an open rollback warning when someone shares the page elsewhere", async () => {
  const client = await host();
  const plugin = client.enginePlugins.plugins.find(({ name }) => name === "Ferry tracker")!;
  await mount(`/settings/plugins/installed/${plugin.id}`, client);
  await until(() => text().includes("Use this version"), "the versions loaded");
  await press("Use this version");
  expect(dialog()!.textContent).not.toMatch(/anyone with the link/iu);
  expect(button("Copy link").disabled).toBe(true);
  await act(async () => {
    await shareApp(client, plugin.id);
  });
  await until(() => !button("Copy link").disabled, "sharing reached the open page");
  expect(dialog()!.textContent).toMatch(/anyone with the link/iu);
  expect(dialog()!.textContent).toContain("can clear files");
});

it("says the selected version is already live while another update could still fail", async () => {
  const client = await host();
  const plugin = client.enginePlugins.plugins.find(({ name }) => name === "Ferry tracker")!;
  await shareApp(client, plugin.id);
  const hosted = plugin.hosted!;
  plugin.hosted = {
    ...hosted,
    live: { sourceVersion: 1, deployedAt: hosted.updatedAt },
    operation: { sourceVersion: 2, stage: "checking", startedAt: hosted.updatedAt },
  };
  await mount(`/settings/plugins/installed/${plugin.id}`, client);
  await until(() => text().includes("Use this version"), "the versions loaded");
  await press("Use this version");
  const message = dialog()!.textContent!;
  expect.soft(message).toContain("already sees this version");
  // The Home sends the same operation for a private preview and a publish.
  expect.soft(message).toContain("preview or update is in progress");
  expect.soft(message).toContain("can clear files");
  expect(message).not.toMatch(/will see|this clears/iu);
});

it.each(["live", "failed"])(
  "explains why a %s version won't publish again on its own",
  async (state) => {
    const client = await host();
    const plugin = client.enginePlugins.plugins.find(({ name }) => name === "Ferry tracker")!;
    await shareApp(client, plugin.id);
    const hosted = plugin.hosted!;
    // The link kept serving the previous version when the other one failed to publish.
    plugin.hosted = {
      ...hosted,
      live: { sourceVersion: state === "live" ? 1 : 2, deployedAt: hosted.updatedAt },
      failure: {
        sourceVersion: state === "failed" ? 1 : 2,
        stage: "checking",
        at: hosted.updatedAt,
        message: "The server did not start.",
      },
    };
    await mount(`/settings/plugins/installed/${plugin.id}`, client);
    await until(() => text().includes("Use this version"), "the versions loaded");
    await press("Use this version");
    const message = dialog()!.textContent!;
    expect(message).toContain(state === "live" ? "already sees this version" : "Try again");
    expect(message).not.toMatch(/clear|deleted/iu);
  },
);

describe("the versions of a plugin on a Mac", () => {
  const version = (number: number) =>
    [...document.querySelectorAll(".card__row")].find(
      (row) => row.querySelector(".card__row-title")?.textContent === `Version ${number}`,
    );
  /** What its row offers to do, or null where there is nothing to choose. */
  const offers = (number: number) => version(number)?.querySelector("button")?.textContent ?? null;
  const inUse = (number: number) => version(number)?.textContent?.includes("In use");
  async function choose(number: number) {
    await act(async () => version(number)!.querySelector("button")!.click());
    await act(async () => dialog()!.querySelector<HTMLButtonElement>(".btn--primary")!.click());
  }
  const waiting = "Waiting for Alex's MacBook Pro";
  /** Calendar with two versions, back at the first while the one Mac it is on is away. */
  async function goBackWhileAway() {
    const client = await host();
    const calendar = client.enginePlugins.plugins.find(({ id }) => id === "plg_apple_calendar")!;
    calendar.activeVersion = "ver_calendar_2";
    calendar.versions.push({
      id: calendar.activeVersion,
      createdAt: "2026-12-01T08:00:00.000Z",
      author: "catalog",
    });
    client.enginePlugins.allowApp("com.opensteer.plugin.apple-calendar", mockMacBookDeviceId);
    client.setMachineStatus(mockMacBookDeviceId, "offline");
    await mount("/settings/plugins/installed/plg_apple_calendar", client);
    await until(() => inUse(2) === true, "the versions loaded");
    expect([offers(2), offers(1)]).toEqual([null, "Use this version"]);
    await choose(1);
    await until(() => version(1)?.textContent?.includes(waiting) === true, "the choice was said");
    // What works there is still what is in use, and chosen again it undoes the choice.
    expect(inUse(2)).toBe(true);
    expect([offers(2), offers(1)]).toEqual(["Keep this version", null]);
    return client;
  }

  it("says which one works and that a Mac refused the newest, instead of offering it", async () => {
    await mount(
      "/settings/plugins/installed/plg_apple_calendar",
      await host({ plugins: "update-failed" }),
    );
    await until(() => version(2) !== undefined, "the versions loaded");
    expect(text()).toContain(
      "Version 2 couldn’t be installed on Alex's MacBook Pro. Version 1 keeps working.",
    );
    // Why is said where that Mac is listed.
    expect(text()).toMatch(/Still on version 1: .+ did not open on this Mac\./u);
    expect(inUse(1)).toBe(true);
    expect(version(2)?.textContent).toContain("Couldn’t be installed on Alex's MacBook Pro");
    expect([offers(2), offers(1)]).toEqual(["Try again", "Keep this version"]);
    // One press tries it there again, with nothing to confirm.
    await act(async () => version(2)!.querySelector("button")!.click());
    expect(dialog()).toBeNull();
    await until(() => inUse(2) === true, "the Mac took it");
    expect([offers(2), offers(1)]).toEqual([null, "Use this version"]);
  });

  it("says an earlier one chosen while the Mac is away waits for it, and is in use once it connects", async () => {
    const client = await goBackWhileAway();
    await act(async () => client.setMachineStatus(mockMacBookDeviceId, "online"));
    await until(() => inUse(1) === true, "the Mac took it over");
    expect(text()).not.toContain(waiting);
    expect([offers(2), offers(1)]).toEqual(["Use this version", null]);
  });

  it("undoes that choice with the version in use, and nothing changes once the Mac connects", async () => {
    const client = await goBackWhileAway();
    await choose(2);
    await until(() => offers(2) === null, "the choice was undone");
    // Both buttons that chose are gone from their rows; the keyboard is where the versions start.
    await until(() => document.activeElement?.textContent === "Versions", "the list took focus");
    expect(offers(1)).toBe("Use this version");
    expect(text()).not.toContain(waiting);
    expect(text()).toContain("Computer offline");
    await act(async () => client.setMachineStatus(mockMacBookDeviceId, "online"));
    await until(() => !text().includes("Computer offline"), "the Mac was there again");
    expect([inUse(2), inUse(1)]).toEqual([true, false]);
  });
});

describe("an update that needs a new sign-in", () => {
  const state = () => document.querySelector(".plugin-page__facts .plugins-status")?.textContent;
  async function update() {
    const { client } = await mount("/settings/plugins/installed/plg_stripe");
    const dispatch = vi.spyOn(client, "dispatch");
    await until(
      () => text().includes("The new version asks for something new"),
      "the update was offered",
    );
    expect(state()).toBe("Working");
    expect(text()).toContain("Once updated, Stripe doesn’t work until you’ve allowed it.");
    await press("Update");
    // Nothing to find in between: the sign-in is there as soon as the version is.
    await until(
      () => dialog()?.textContent?.includes("Use Live account") === true,
      "the sign-in opened",
    );
    expect(dispatch.mock.calls[0]?.[0].type).toBe("plugins.update");
  }

  it("opens it right after the update, and works once it is done", async () => {
    await update();
    // It starts on that account, with one button for it.
    expect(dialog()?.querySelector("h2")?.textContent).toBe("Allow Stripe again");
    await press("Use Live account");
    await until(
      () => dialog()?.textContent?.includes("Your agents can use Stripe now.") === true,
      "it said that it worked",
    );
    await press("Done");
    await until(() => dialog() === null && state() === "Working", "it worked again");
    expect(document.querySelector(".plugin-page__needs")).toBeNull();
    // What was pressed is gone, so the keyboard is on the line that says that it works.
    await until(
      () => document.activeElement?.classList.contains("plugin-page__facts") === true,
      "the page took focus",
    );
  });

  it("closed half way, asks for the same on the page, and Versions goes back", async () => {
    await update();
    await press("Close");
    await until(() => dialog() === null, "the sign-in closed");
    expect(state()).toBe("Not set up");
    expect(text()).toContain("Allow Stripe again");
    // Why is said once; what else stopped is said beside it.
    expect(text().match(/asks for something new|changed what it asks for/gu)).toHaveLength(1);
    expect(text()).toContain("Until you allow its account again, its schedules");
    // The keyboard is on what takes the update's place.
    await until(() => document.activeElement === button("Allow"), "the page took focus");
    await press("Allow");
    await until(
      () => dialog()?.textContent?.includes("Use Live account") === true,
      "the same sign-in opened",
    );
    // Another account, by a key here, is one press away.
    const another = [...dialog()!.querySelectorAll("label")].find(
      ({ textContent }) => textContent === "Another account",
    );
    await act(async () => another!.querySelector("input")!.click());
    await until(() => dialog()?.textContent?.includes("API key") === true, "a key was asked for");
    await press("Close");
    await press("Use this version");
    await act(async () => dialog()!.querySelector<HTMLButtonElement>(".btn--primary")!.click());
    await until(() => state() === "Working", "the version before worked again");
    // The newest still asks for what the account was never linked for.
    expect(button("Update")).toBeTruthy();
  });
});

it("waits for a Mac that is away, instead of saying it is off in macOS there", async () => {
  const { client } = await mount("/settings/plugins/catalog");
  const away = client.getSnapshot().machines.find(({ name }) => name === "Studio iMac")!;
  await type(document.querySelector<HTMLInputElement>('input[type="search"]')!, "reminders");
  await until(() => document.querySelector('[aria-label="Install Reminders"]') !== null, "found");
  await press("Install Reminders");
  const mac = dialog()!.querySelector<HTMLInputElement>(`input[value="${away.id}"]`)!;
  await act(async () => mac.click());
  await act(async () => dialog()!.querySelector<HTMLButtonElement>(".btn--primary")!.click());
  await until(() => text().includes("Waiting for Studio iMac"), "its page opened");
  expect(text()).not.toContain("Off in macOS");
});

it("clears the search with Escape before Escape leaves the page", async () => {
  await mount("/settings/plugins/catalog");
  const search = document.querySelector<HTMLInputElement>('input[type="search"]')!;
  await type(search, "reminders");
  const escape = () => {
    const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    act(() => void search.dispatchEvent(event));
    return event.defaultPrevented;
  };
  expect(escape()).toBe(true);
  expect(search.value).toBe("");
  // With nothing left to clear it is Settings' own.
  expect(escape()).toBe(false);
});

it("changes what agents can do on the plugin's own page, and updates an edited plugin", async () => {
  const { client } = await mount("/settings/plugins/installed/plg_resend");
  const dispatch = vi.spyOn(client, "dispatch");
  await until(() => text().includes("What agents can do"), "the Resend plugin loaded");
  await press("Ask first");
  expect(dispatch).toHaveBeenCalledWith(
    expect.objectContaining({
      type: "access.set",
      change: { kind: "plugin", pluginId: "plg_resend", source: { kind: "plugin" }, rule: "ask" },
    }),
  );
  await until(
    () => button("Ask first").getAttribute("aria-checked") === "true",
    "the rule was saved",
  );
  expect(text()).toContain("Updating replaces the changes.");
  await press("Update");
  expect(dispatch).toHaveBeenCalledWith(
    expect.objectContaining({ type: "plugins.update", pluginId: "plg_resend" }),
  );
  await until(() => !text().includes("Update available"), "the update landed");
});

it.each(["Remove Notes search", "Remove from Alex's MacBook Pro"])(
  "warns which stopped copy may keep its files after reconnection on %s",
  async (label) => {
    const client = await host();
    const pluginId = "plg_notes_search";
    await client.dispatch({
      type: "plugins.server.install",
      pluginId,
      deviceId: mockMacBookDeviceId,
      idempotencyKey: "second-copy",
    });
    await client.dispatch({
      type: "plugins.server.stop",
      pluginId,
      deviceId: mockMacBookDeviceId,
      idempotencyKey: "stop-second",
    });
    await mount(`/settings/plugins/installed/${pluginId}`, client);
    await until(() => text().includes("Stopped"), "the stopped copy loaded");
    // The Home still reports a stopped installation as stopped when the computer goes away.
    await act(async () => client.setMachineStatus(mockMacBookDeviceId, "offline"));
    await press(label);
    const message = dialog()!.textContent!;
    expect.soft(message.includes("from every computer?")).toBe(label === "Remove Notes search");
    expect.soft(message).toContain("Opensteer tries to delete the plugin data it manages.");
    expect(message).toContain("Files on Alex's MacBook Pro may remain even after it reconnects.");
    expect(message).not.toContain("Files on Mac mini");
  },
);

it("says first that texting Opensteer stops when Messages is removed", async () => {
  const { client } = await mount("/settings/plugins/installed/plg_apple_messages");
  const dispatch = vi.spyOn(client, "dispatch");
  await until(() => text().includes("What agents can do"), "the Messages plugin loaded");
  await press("Remove Messages");
  expect(dialog()?.querySelector("p")?.textContent).toBe(
    "Texting Opensteer through iMessage stops.",
  );
  expect(dispatch).not.toHaveBeenCalled();
  await act(async () => dialog()!.querySelector<HTMLButtonElement>(".btn--danger")!.click());
  expect(dispatch).toHaveBeenCalledWith(
    expect.objectContaining({ type: "plugins.remove", pluginId: "plg_apple_messages" }),
  );
  await until(() => rowOf("Linear") !== undefined, "the list came back");
  expect(rowOf("Messages")).toBeUndefined();
});

it("puts a plugin that needs a Mac on the Mac the person picks, and then says what it needs", async () => {
  const { client } = await mount("/settings/plugins/catalog");
  const dispatch = vi.spyOn(client, "dispatch");
  await type(document.querySelector<HTMLInputElement>('input[type="search"]')!, "reminders");
  await until(() => document.querySelector('[aria-label="Install Reminders"]') !== null, "found");
  expect(text()).toContain("Needs a Mac");
  await press("Install Reminders");
  expect(dialog()?.textContent).toContain("Runs on the Mac you choose. 12 MB to download.");
  expect(dialog()?.textContent).toContain("Needs your OK in macOS for Reminders.");
  const mac = dialog()!.querySelector<HTMLInputElement>(`input[value="${mockMacBookDeviceId}"]`)!;
  await act(async () => mac.click());
  await act(async () => dialog()!.querySelector<HTMLButtonElement>(".btn--primary")!.click());
  expect(dispatch).toHaveBeenCalledWith(
    expect.objectContaining({
      type: "plugins.install",
      source: { kind: "catalog", catalogId: "apple-reminders" },
      deviceId: mockMacBookDeviceId,
    }),
  );
  await until(() => text().includes("Off in macOS on Alex's MacBook Pro"), "its page opened");
});

it("renames a saved account and keeps its existing links", async () => {
  const { client } = await mount("/settings/plugins/accounts");
  await until(() => text().includes("Live account"), "accounts loaded");
  const before = await client.rpc["plugins.accounts.list"]({});
  if (!before.ok) throw new Error("No accounts");
  await press("Edit Live account");
  await type(field("Name"), "   ");
  expect(button("Save").disabled).toBe(true);
  await type(field("Name"), "Work");
  await type(field("Description"), "Team calendar");
  await press("Save");
  await until(() => text().includes("Team calendar"), "new description appeared");
  const after = await client.rpc["plugins.accounts.list"]({});
  if (!after.ok) throw new Error("No accounts");
  expect(after.data.accounts.find((a) => a.id === "acc_stripe_live")).toEqual({
    ...before.data.accounts.find((a) => a.id === "acc_stripe_live"),
    label: "Work",
    description: "Team calendar",
  });
});

it("removes a saved account after every plugin is gone, from the Plugins area", async () => {
  const client = await host();
  // As on the Host, live runs and webhooks are cleaned up before a plugin can go.
  await client.enginePlugins.removeEverything();
  await mount("/settings/plugins", client);
  await until(() => text().includes("No plugins yet"), "the empty Plugins list loaded");
  await press("Connected accounts");
  await until(() => text().includes("Live account"), "the saved accounts loaded");
  await press("Remove Live account");
  await until(() => text().includes("Remove Live account?"), "the confirmation opened");
  expect(text()).toContain("No plugin uses it.");
  await press("Remove account");
  await until(() => !text().includes("Live account"), "the account left the list");
  const accounts = await client.rpc["plugins.accounts.list"]({});
  if (!accounts.ok) throw new Error("accounts read failed");
  expect(accounts.data.accounts.some(({ id }) => id === "acc_stripe_live")).toBe(false);
});

it("stops a live workflow run among finished ones", async () => {
  const { client } = await mount("/settings/plugins/installed/plg_linear");
  await until(() => text().includes("Import backlog"), "the workflow runs loaded");
  const stop = [...document.querySelectorAll<HTMLButtonElement>("button")].filter((candidate) =>
    candidate.getAttribute("aria-label")?.startsWith("Stop Import backlog run"),
  );
  expect(stop).toHaveLength(1);
  await act(async () => stop[0]!.click());
  await until(
    () => !document.querySelector('button[aria-label^="Stop Import backlog run"]'),
    "the run stopped",
  );
  const runs = await client.rpc["plugins.workflow.runs"]({ pluginId: "plg_linear" });
  if (!runs.ok) throw new Error("runs read failed");
  expect(runs.data.runs.find(({ id }) => id === "wfr_6a8")?.status).toBe("terminated");
});

it("shows background work the Host publishes on the open plugin, without navigating", async () => {
  const { client } = await mount("/settings/plugins/installed/plg_linear");
  const finish = () =>
    document.querySelector('button[aria-label="Finish setting up Project updates"]');
  await until(() => finish() !== null, "the Linear plugin loaded");
  client.enginePlugins.confirmWebhookInBackground("plg_linear", "whk_linear_projects");
  await until(() => finish() === null, "the page reread after the Host's change notice");
  expect(text()).toContain("Project updates");
});

it("reaches every installed plugin past the first page", async () => {
  window.history.replaceState(null, "", "/?mock-plugins=many");
  try {
    await mount("/settings/plugins");
    await until(() => text().includes("Helper 001"), "the first page loaded");
    expect(text()).not.toContain("Helper 120");
    while (!text().includes("Helper 120")) {
      await press("Show more plugins");
      await until(() => !text().includes("Loading…"), "the next page loaded");
    }
    expect(document.querySelectorAll('a[href*="plg_helper_"]')).toHaveLength(120);
    expect(text()).not.toContain("Show more plugins");
  } finally {
    window.history.replaceState(null, "", "/");
  }
});

it("keeps saved accounts visible through an outage and says beside Remove that it was not sent", async () => {
  const client = await host();
  const session = controlledClientSession();
  vi.spyOn(client, "connection", "get").mockReturnValue({
    ...session.connection,
    dispose: client.connection.dispose,
  } as ConnectionController);
  const remove = vi.spyOn(client, "dispatch");
  await mount("/settings/plugins/accounts", client);
  await until(() => text().includes("Live account"), "the saved accounts loaded");
  await press("Remove Live account");
  await act(async () => session.change({ phase: "recovering", network: "offline", epoch: 2 }));
  expect(text()).toContain("Remove Live account?");
  await press("Remove account");
  expect(text()).toContain("Not removed. You're offline.");
  expect(remove).not.toHaveBeenCalled();
  await act(async () =>
    session.change({ phase: "ready", network: "online", epoch: 3, readyRevision: 2 }),
  );
  await press("Remove account");
  await until(() => !text().includes("Live account"), "the confirmed removal updated the list");
  expect(remove).toHaveBeenCalledTimes(1);
});

it("installs nothing from an address while the company takes no plugin of the person's own", async () => {
  const { client } = await mount("/settings/plugins/catalog");
  const address = () => button("Add by address");
  expect(address().disabled).toBe(false);
  await act(async () => client.mockCompany("limited"));
  expect(address().disabled).toBe(true);
  expect(document.getElementById(address().getAttribute("aria-describedby")!)?.textContent).toBe(
    "Not allowed by Acme.",
  );
});

it("says that the company doesn't allow a plugin, and offers only what the Home still does with it", async () => {
  const client = await host();
  const { provides } = mockCompanyState("limited")!;
  client.mockCompany("limited", { provides: { ...provides, plugins: [] } });
  await mount("/settings/plugins/installed/plg_linear", client);
  await until(() => text().includes("Close stale issues"), "the Linear plugin loaded");
  expect(document.querySelector(".plugins-status")?.textContent).toBe("Not allowed by Acme.");
  // The state says it for the whole page, so no notice above the page says it again.
  expect(document.querySelector(".notice")).toBeNull();
  expect(document.querySelector('[aria-label="What it needs"]')).toBeNull();
  const labels = [...document.querySelectorAll("button")].map(
    (entry) => entry.getAttribute("aria-label") ?? entry.textContent,
  );
  for (const refused of ["Change Work workspace", "Start", "Use this version"])
    expect(labels).not.toContain(refused);
  expect(labels).not.toContain("Finish setting up Project updates");
  for (const kept of ["Unlink Work workspace", "Remove Linear"]) expect(labels).toContain(kept);
  // A schedule can be turned off, and not on again.
  const schedule = () =>
    document.querySelector<HTMLInputElement>('[aria-label="Run Close stale issues"]')!;
  expect(schedule().disabled).toBe(false);
  await act(async () => schedule().click());
  await until(() => !schedule().checked, "the schedule turned off");
  await until(() => schedule().disabled, "it stayed off");
});

it.each([
  ["requires", true, "Acme set this up, so it can’t be changed or removed here."],
  ["offers", false, "Acme set this up, so it can’t be changed here."],
])(
  "says of a plugin that the company %s whose it is, and offers no rename or version",
  async (_, required, kept) => {
    const client = await host();
    const { provides } = mockCompanyState("joined")!;
    const plugins = [{ ...provides.plugins[0]!, required }];
    client.mockCompany("joined", { provides: { ...provides, plugins } });
    await mount("/settings/plugins/installed/plg_linear", client);
    await until(() => text().includes("Close stale issues"), "the Linear plugin loaded");
    expect(text()).toContain("From Acme");
    expect(text()).toContain(kept);
    const labels = [...document.querySelectorAll("button")].map(
      (entry) => entry.getAttribute("aria-label") ?? entry.textContent,
    );
    for (const own of ["Rename Linear", "Use this version"]) expect(labels).not.toContain(own);
    // Only one it requires stays whatever the person does.
    expect(labels.includes("Remove Linear")).toBe(!required);
  },
);

it("offers what the company gives while the catalog can't be reached, and says so once", async () => {
  const client = await host();
  const read = client.rpc["plugins.catalog.list"].bind(client.rpc);
  const found = await read({ limit: 30, search: "reminders" });
  if (!found.ok) throw new Error("catalog read failed");
  const [own] = found.data.items;
  let company: { required: boolean } | undefined = { required: false };
  const list = vi.fn(async () => ({
    ...found,
    data: {
      items: [{ ...own!, ...(company ? { company } : {}) }],
      cursor: null,
      catalog: "unavailable" as const,
    },
  }));
  Object.defineProperty(client.rpc, "plugins.catalog.list", { value: list });
  await mount("/settings/plugins/catalog", client);
  const line = "The plugin catalog can't be reached right now.";
  await until(() => text().includes(line), "the catalog said it can't be reached");
  expect(text().split(line)).toHaveLength(2);
  expect(document.querySelector('[aria-label="Install Reminders"]')).not.toBeNull();
  expect(text()).not.toContain("Start the list again");
  await press("Try again");
  await until(() => list.mock.calls.length === 2 && text().includes(line), "it was read again");
  await press("Install Reminders");
  await until(() => !!document.querySelector('[role="dialog"]'), "the install opened");
  // Whoever has no company sees what they always did, also with entries the Home still has.
  company = undefined;
  act(() => root!.unmount());
  document.body.replaceChildren();
  await mount("/settings/plugins/catalog", client);
  await until(() => text().includes(line), "the catalog said it can't be reached");
  expect(text()).not.toContain("Reminders");
});
