// @vitest-environment happy-dom
import { act, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { controlledClientSession } from "@opensteer/client/test-support";
import { MockHostClient } from "@opensteer/client/mock";
import type { ConnectionController } from "@opensteer/client/connections";
import type { HostClient } from "@opensteer/client/host";
import { createId, RequestSchema } from "@opensteer/core";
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
 * - the Host lists plugins by name, so one that needs the person sits wherever
 *   its name falls unless the screen itself puts it first.
 */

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
});

async function host() {
  client = new MockHostClient({ latencyMs: 0 });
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
        <PluginsArea />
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
  expect(text()).not.toContain("Written by an agent");
  expect(text()).toContain("Google Calendar");
  expect(text()).toContain("Review event");
  expect(button("Always for this tool")).toBeDefined();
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

it("limits one user account and can restore access for future accounts", async () => {
  const client = await host();
  const plugin = client.enginePlugins.find("plg_linear")!;
  plugin.requirements = plugin.requirements.map((r) => ({
    ...r,
    scope: "user",
    cardinality: "many",
  }));
  plugin.links.push({ requirement: "linear", account: "acc_linear_home" });
  await mount("/settings/plugins/installed/plg_linear", client);
  const dispatch = vi.spyOn(client, "dispatch");
  const select = () =>
    document.querySelector<HTMLSelectElement>(
      'select[aria-label="Agent access to Work workspace"]',
    );
  await until(() => !!select(), "the user account choices loaded");
  await act(async () => {
    const input = select()!;
    input.value = "read";
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await until(() => select()?.value === "read", "the selection persisted");
  expect(plugin.accountAccess).toEqual(
    expect.arrayContaining([
      { accountId: "acc_linear_work", access: "read" },
      { accountId: "acc_linear_home", access: "read-write" },
    ]),
  );
  expect(dispatch).toHaveBeenCalledWith(
    expect.objectContaining({ type: "plugins.access.set", expectedAccountAccess: null }),
  );
  const selected = plugin.accountAccess;
  await press("Allow all current and future accounts");
  expect(dispatch).toHaveBeenCalledWith(
    expect.objectContaining({
      type: "plugins.access.set",
      accountAccess: null,
      expectedAccountAccess: selected,
    }),
  );
  await until(() => select()?.value === "read-write", "the selection was cleared");
  expect(plugin.accountAccess).toBeUndefined();
});

it("keeps account removal usable without offering edits on an older Home", async () => {
  const client = await host();
  vi.spyOn(client, "pluginAccountAccessAvailable").mockReturnValue(false);
  await mount("/settings/plugins/accounts", client);
  await until(() => text().includes("Live account"), "accounts loaded");
  expect(document.querySelector('[aria-label="Edit Live account"]')).toBeNull();
  expect(button("Remove Live account").disabled).toBe(false);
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

it("puts the plugins that need the person first, whatever order the Host lists them in", async () => {
  const { client } = await mount("/settings/plugins");
  const read = await client.rpc["plugins.installed.list"]({});
  if (!read.ok || !read.data.plugins) throw new Error("installed read failed");
  const listed = read.data.plugins;
  const needs = listed.filter(({ status }) => status !== "ready").map(({ name }) => name);
  const ready = listed.filter(({ status }) => status === "ready").map(({ name }) => name);
  // The Host's order is by name: a ready plugin comes before one that needs the person.
  expect(needs.length).toBeGreaterThan(0);
  expect(listed.findIndex(({ status }) => status === "ready")).toBeLessThan(
    listed.findLastIndex(({ status }) => status !== "ready"),
  );
  await until(() => text().includes(needs[0]!), "the installed list loaded");
  const groups = [...document.querySelectorAll('ul[role="list"].plugins-installed-list')].map(
    (list) => ({
      title: list.getAttribute("aria-label"),
      names: [...list.querySelectorAll(".card__row-title")].map((row) => row.textContent),
    }),
  );
  expect(groups).toEqual([
    { title: "Needs attention", names: needs },
    { title: "Installed", names: ready },
  ]);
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
