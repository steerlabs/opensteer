// @vitest-environment happy-dom
import { act, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import {
  accessCopy,
  accessRead,
  draftFromGrant,
  grantFromDraft,
  type AgentGrantDraft,
  setupAccessDraft,
  previewAccessChange,
  type AccessChange,
  type AccessView,
} from "@opensteer/client/access";
import { mockAccessResults } from "@opensteer/client/test-support";
import {
  MockHostClient,
  mockAgentPhoneAccessRequest,
  mockCoveringDevices,
} from "@opensteer/client/mock";
import { controlWords } from "@opensteer/protocol";
import type { OpensteerDesktopBridge } from "@opensteer/protocol/desktop";
import {
  deviceThingDecision,
  type DevicePermissionsMap,
  type RuledDevice,
  type ThreadAccessMode,
} from "@opensteer/core";
import {
  commandRequestView,
  HostClientRequestError,
  type RequestView,
} from "@opensteer/client/host";
import { HostTransportError } from "@opensteer/client/connections";
import { CommandRequestPanel } from "../command-request-panel.js";
import { ShellContext } from "../app-shell.js";
import { AccessEditor, type Editor } from "./editor.js";
import { DeviceRules, ComputerRules, FileRules } from "./device.js";
import { AgentRules } from "./agent.js";
import { PluginRules } from "./plugins.js";
import { AlreadyOn, applySetupRules } from "./setup.js";
import * as here from "../computers/here.js";
import { desktopWithPermissions } from "../devices/device-permissions.test-support.js";
import { searchSettings } from "../settings/settings-search.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const { macBook, macMini } = mockCoveringDevices;
let root: Root;
let client: MockHostClient;
const bridge = {
  pickFolder: vi.fn(async () => ({ path: "/Users/Alex/Taxes" })),
  ...desktopWithPermissions({}).bridge,
} as unknown as OpensteerDesktopBridge;
afterEach(() => {
  act(() => root?.unmount());
  document.body.replaceChildren();
  client?.dispose();
  vi.restoreAllMocks();
  vi.useRealTimers();
});
const slack = { bundleId: "com.example.slack", displayName: "Slack", teamId: null };
const messages = { bundleId: "com.example.messages", displayName: "Messages", teamId: null };
/** The Mac mini the tasks run on, with two apps set apart, and a MacBook with none of its own. */
async function start(laptop: "allow" | "ask" = "allow") {
  client = new MockHostClient({ accessAsks: "seeded", latencyMs: 0 });
  for (const [deviceId, access] of [
    [macMini, "allow"],
    [macBook, laptop],
  ] as const)
    await client.setAccess({ kind: "device", deviceId, access, reset: true });
  await client.setAccess({ kind: "files", deviceId: macBook, rule: null, folders: [] });
  await client.setAccess({ kind: "app", deviceId: macMini, app: slack, rule: "ask" });
  await client.setAccess({ kind: "app", deviceId: macMini, app: messages, rule: "refuse" });
  return client;
}
async function mount(view: ReactNode, shown?: ShownIn) {
  const node = document.createElement("div");
  document.body.append(node);
  root = createRoot(node);
  await render(view, shown);
}
/** What differs from this file's own window. */
interface ShownIn {
  readonly desktopBridge?: object;
  readonly snapshot?: ReturnType<MockHostClient["getSnapshot"]>;
}
async function render(view: ReactNode, shown: ShownIn = {}) {
  const shell = {
    hostClient: client,
    snapshot: client.getSnapshot(),
    ...shown,
    desktopBridge: { ...bridge, ...shown.desktopBridge },
  } as unknown as ShellContext;
  await act(async () =>
    root.render(
      <MemoryRouter>
        <ShellContext value={shell}>{view}</ShellContext>
      </MemoryRouter>,
    ),
  );
}
function find(text: string) {
  const el = [...document.querySelectorAll<HTMLElement>("button,label,.option-row__title")].find(
    (e) => e.textContent === text || e.getAttribute("aria-label") === text,
  );
  if (!el) throw new Error("Missing " + text + " in " + document.body.textContent);
  return el;
}
async function click(text: string) {
  await act(async () => find(text).click());
}
async function wait(text: string) {
  await act(async () => {
    await vi.waitFor(() => expect(document.body.textContent).toContain(text), { interval: 10 });
  });
}
function air(view: AccessView) {
  return view.devices.find((d) => d.deviceId === macBook)!;
}
async function edit(content: (editor: Editor) => ReactNode) {
  await mount(<AccessEditor client={client}>{content}</AccessEditor>);
}
it("previews a preset immediately, then restores the server answer on conflict", async () => {
  await start();
  const answer = Promise.withResolvers<Awaited<ReturnType<MockHostClient["setAccess"]>>>();
  const save = vi.spyOn(client, "setAccess").mockReturnValueOnce(answer.promise);
  await edit((editor) => <DeviceRules editor={editor} device={air(editor.view)} />);
  await wait("Full access");
  await click("Ask first");
  expect(find("Ask first").getAttribute("aria-checked")).toBe("true");
  expect(save).toHaveBeenCalledWith(
    { kind: "device", deviceId: macBook, access: "ask" },
    expect.any(String),
  );
  await act(async () =>
    answer.resolve({
      type: "access.set",
      outcome: "conflict",
      revision: null,
      decision: null,
      message: accessCopy.conflict,
    }),
  );
  await wait(accessCopy.conflict);
  expect(find("Full access").getAttribute("aria-checked")).toBe("true");
});
it("keeps a failed read separate from what it reads and retries", async () => {
  await start();
  vi.spyOn(client, "getAccess").mockRejectedValueOnce(new Error("Offline"));
  await edit((editor) => <DeviceRules editor={editor} device={air(editor.view)} />);
  await wait("Try again");
  expect(document.body.textContent).not.toContain("Computer Use");
  await click("Try again");
  await wait("Computer Use");
});
it("keeps the main computer on, offers reset, and gives a phone no files", async () => {
  await start();
  await edit((editor) => (
    <>
      <DeviceRules editor={editor} device={editor.view.devices.find((d) => d.main)!} />
      <DeviceRules
        editor={editor}
        device={editor.view.devices.find((d) => d.platform === "ios")!}
      />
    </>
  ));
  await wait("Reset");
  expect(document.querySelectorAll('[data-value="none"]')).toHaveLength(1);
  expect(document.querySelectorAll('a[href$="/files"]')).toHaveLength(0);
  await act(async () =>
    [...document.querySelectorAll("button")]
      .find((b) => b.textContent?.startsWith("Reset"))!
      .click(),
  );
  await click("Reset");
  expect((await client.getAccess()).devices.find((d) => d.main)?.changed).toBe(0);
});
it("shows only exceptions on Computer Use and lets the person remove one", async () => {
  await start();
  await edit((editor) => (
    <ComputerRules editor={editor} device={editor.view.devices.find((d) => d.main)!} />
  ));
  await wait("Slack");
  expect(document.body.textContent).not.toContain("Figma");
  await click("Remove Slack");
  expect(
    (await client.getAccess()).devices.find((d) => d.main)?.apps?.set.map((a) => a.app.displayName),
  ).not.toContain("Slack");
});
it("chooses what an iPhone has of its own in place, with only some of its tools", async () => {
  await start();
  const phone = async () =>
    (await client.getAccess()).devices.find((d) => d.features.some((f) => f.kind === "calendar"))!;
  const { deviceId } = await phone();
  await edit((editor) => (
    <DeviceRules
      editor={editor}
      device={editor.view.devices.find((d) => d.deviceId === deviceId)!}
    />
  ));
  await wait("Reminders");
  for (const title of ["Photos", "Location", "Calendar", "Contacts", "Reminders"])
    expect(row(title)).toBeDefined();
  // A computer's own rows are not a phone's.
  expect(document.body.textContent).not.toContain("Plugins on");
  const choice = row("Calendar").querySelector("select")!;
  await act(async () => {
    choice.value = "ask";
    choice.dispatchEvent(new Event("change", { bubbles: true }));
  });
  const calendar = async () => (await phone()).features.find(({ kind }) => kind === "calendar");
  await vi.waitFor(async () => expect(await calendar()).toMatchObject({ decision: "ask" }));
  await click("Tools for Calendar");
  await click("Read-only tools");
  await vi.waitFor(async () =>
    expect(await calendar()).toMatchObject({ own: "ask", tools: { kind: "readOnly" } }),
  );
});
it("leads from a computer to the plugins on it", async () => {
  await start();
  await edit((editor) => <DeviceRules editor={editor} device={air(editor.view)} />);
  await wait("Plugins on this Mac");
  expect(document.querySelector('a[href^="/settings/plugins"]')?.getAttribute("href")).toBe(
    `/settings/plugins?device=${macBook}`,
  );
});
it("adds local folders with the desktop picker, rejects overlap, and hides Run tasks here", async () => {
  await start();
  await edit((editor) => <FileRules editor={editor} device={air(editor.view)} local />);
  await wait("Specific folders");
  await click("Specific folders");
  const add = () =>
    act(async () =>
      [...document.querySelectorAll("button")]
        .find((b) => b.textContent?.startsWith("Add a folder"))!
        .click(),
    );
  await add();
  await wait("Taxes");
  await add();
  expect(air(await client.getAccess()).files?.folders).toHaveLength(1);
  expect(document.body.textContent).not.toContain("Run tasks here");
  expect(document.body.querySelector('[role="alert"]')).toBeTruthy();
});
it("keeps the other account's tool scope when one account changes", async () => {
  await start();
  await edit((editor) => (
    <PluginRules plugin={editor.view.plugins.find((p) => p.name === "Gmail")!} editor={editor} />
  ));
  await wait("alex@example.com");
  await act(async () => row("alex@example.com").click());
  await click("Specific tools");
  const gmail = (await client.getAccess()).plugins.find((p) => p.name === "Gmail")!;
  expect(gmail.sources.map((s) => s.tools.kind)).toEqual(["selected", "readOnly"]);
  await wait("Write draft");
});
it("saves no list with nothing in it, only the first tool picked after Clear all", async () => {
  await start();
  await edit((editor) => (
    <PluginRules plugin={editor.view.plugins.find((p) => p.name === "Gmail")!} editor={editor} />
  ));
  await wait("alex@example.com");
  await act(async () => row("alex@example.com").click());
  await click("Specific tools");
  const save = vi.spyOn(client, "setAccess");
  await click("Clear all");
  await wait("Pick at least one tool. Nothing changes until you do.");
  const boxes = () => [...document.querySelectorAll<HTMLInputElement>(".rule-check input")];
  expect(boxes().some(({ checked }) => checked)).toBe(false);
  expect(save).not.toHaveBeenCalled();
  await act(async () => boxes()[0]!.click());
  expect(save).toHaveBeenCalledOnce();
  expect(save.mock.calls[0]![0]).toMatchObject({
    kind: "plugin",
    tools: { kind: "selected", names: ["read_mail"] },
  });
  expect(document.body.textContent).not.toContain("Nothing changes until you do.");
});
it("sets a plugin on every computer, looser or stricter", async () => {
  await start("ask");
  await edit((editor) => (
    <PluginRules plugin={editor.view.plugins.find((p) => p.name === "Messages")!} editor={editor} />
  ));
  await wait("Every computer");
  await act(async () => row("Every computer").click());
  // They differ, so nothing is chosen for them all, and the keyboard can still get in.
  const radios = () => [...document.querySelectorAll<HTMLElement>('.segmented [role="radio"]')];
  expect(radios().filter((r) => r.getAttribute("aria-checked") === "true")).toHaveLength(1);
  expect(find("Allow").tabIndex).toBe(0);
  const decisions = async () =>
    (await client.getAccess()).plugins
      .find((p) => p.name === "Messages")!
      .sources.map((s) => s.decision);
  find("Allow").focus();
  await click("Allow");
  expect(await decisions()).toEqual(["allow", "allow"]);
  expect(document.activeElement).toBe(find("Allow"));
  await click("Don’t allow");
  expect(await decisions()).toEqual(["refuse", "refuse"]);
});
it("leads from one computer to the tools every computer is limited to", async () => {
  await start();
  await edit((editor) => (
    <PluginRules plugin={editor.view.plugins.find((p) => p.name === "Messages")!} editor={editor} />
  ));
  await wait("Every computer");
  await act(async () => row("Every computer").click());
  await click("Read-only tools");
  const messages = async () =>
    (await client.getAccess()).plugins.find((p) => p.name === "Messages")!;
  expect((await messages()).limit).toEqual({ kind: "readOnly" });
  await act(async () => row("Mac mini").click());
  await wait("Every computer is limited to read-only tools.");
  expect(document.querySelector('[data-value="all"]')).toBeNull();
  await click("Specific tools");
  await act(async () => {
    await vi.waitFor(() =>
      expect(
        [...document.querySelectorAll(".rule-check > span")].map((tool) => tool.textContent),
      ).toEqual(["Export attachments", "Search messages"]),
    );
  });
  await click("Change it for every computer");
  expect(document.activeElement).toBe(row("Every computer"));
  expect(row("Every computer").getAttribute("aria-expanded")).toBe("true");
  await click("All tools");
  expect(await messages()).toMatchObject({
    limit: { kind: "all" },
    sources: [{ tools: { kind: "all" } }, { tools: { kind: "all" } }],
  });
});
it("asks before a reset, naming what it puts back, and keeps the keyboard there", async () => {
  await start();
  const messages = (await client.getAccess()).plugins.find((p) => p.name === "Messages")!;
  const source = { kind: "device", deviceId: macBook } as const;
  await client.setAccess({ kind: "plugin", pluginId: messages.pluginId, source, rule: "refuse" });
  await edit((editor) => <DeviceRules editor={editor} device={air(editor.view)} />);
  await wait("Reset 1 setting");
  await click("Reset 1 setting");
  await wait("Plugins: Messages");
  const own = async () =>
    (await client.getAccess()).plugins
      .find((p) => p.name === "Messages")!
      .sources.map((s) => s.own);
  expect(await own()).toEqual([null, "refuse"]);
  await click("Reset");
  expect(await own()).toEqual([null, null]);
  await vi.waitFor(() => expect(document.activeElement).toBe(find("Full access")));
});
/** Opens the row that stands for all of them that nothing is chosen of ("15 plugins"). */
async function unfold(what: "plugins" | "devices") {
  const folded = () =>
    [...document.querySelectorAll<HTMLButtonElement>("button")].find((button) =>
      new RegExp(`\\d+ (?:more )?${what}`, "u").test(button.textContent ?? ""),
    );
  await vi.waitFor(() => expect(folded()).toBeDefined());
  await act(async () => folded()!.click());
}

it("keeps the offline label in an agent's permissions editor", async () => {
  await start();
  const snapshot = client.getSnapshot();
  const main = snapshot.machines.find((row) => row.kind === "home")!;
  vi.spyOn(client, "getSnapshot").mockReturnValue({
    ...snapshot,
    machines: [{ ...main, status: "offline", asleepSince: new Date().toISOString() }],
  });
  await mount(
    <AgentRules
      client={client}
      appearance="consent"
      browser={{ homes: null, defaultHome: null, profiles: [] }}
      draft={draftFromGrant({ scope: "selected", tasks: false, resources: [] })}
      onChange={vi.fn()}
      disabled={false}
      mode="full-access"
      onMode={vi.fn()}
    />,
  );
  const row = () => document.querySelector(`[data-device-id="${main.id}"]`);
  await vi.waitFor(() =>
    expect(row()?.querySelector(".device-tree__offline")?.textContent).toContain("Offline"),
  );
  expect(row()?.querySelector(".devices-row__status")).toBeNull();
});

it("preserves an existing Auto until the person picks a new mode", async () => {
  await start();
  function Connected() {
    const [draft, setDraft] = useState(() => draftFromGrant({ scope: "everything" }));
    const [mode, setMode] = useState<ThreadAccessMode>("auto");
    return (
      <AgentRules
        client={client}
        browser={{ homes: null, defaultHome: null, profiles: [] }}
        draft={draft}
        onChange={setDraft}
        disabled={false}
        mode={mode}
        onMode={setMode}
      />
    );
  }
  await mount(<Connected />);
  await wait("Selected access");
  expect(document.querySelector('[data-value="auto"]')?.getAttribute("aria-checked")).toBe("true");
  await click("Selected access");
  await unfold("plugins");
  await wait("Gmail");
  await act(async () => row("Mac mini").click());
  expect(document.body.textContent).not.toContain(controlWords.apps);
  await act(async () =>
    document.querySelector<HTMLInputElement>('input[aria-label="Computer Use"]')!.click(),
  );
  await act(async () => row("Mac mini").click());
  await wait(controlWords.apps);
  await click("Ask me");
  expect(document.querySelector('[data-value="auto"]')).toBeNull();
  expect(find("Ask me").getAttribute("aria-checked")).toBe("true");
});
it("saves read-only for an agent where the person's own limit already leaves no more", async () => {
  await start();
  const chosen: AgentGrantDraft[] = [];
  function Connected() {
    const [draft, setDraft] = useState(() =>
      draftFromGrant({ scope: "selected", tasks: false, resources: [] }),
    );
    return (
      <AgentRules
        client={client}
        browser={{ homes: null, defaultHome: null, profiles: [] }}
        draft={draft}
        onChange={(next) => {
          chosen.push(next);
          setDraft(next);
        }}
        disabled={false}
        mode="full-access"
        onMode={() => undefined}
      />
    );
  }
  await mount(<Connected />);
  await unfold("plugins");
  await wait("Gmail");
  await act(async () => row("Gmail").click());
  const account = (name: string) =>
    [...document.querySelectorAll<HTMLElement>(".rule-check")]
      .find(({ textContent }) => textContent?.startsWith(name))!
      .querySelector("input")!;
  // Which of its accounts is meant, a switch could not say: none is ticked, and each is by itself.
  await wait("Choose which accounts it can use.");
  expect(document.querySelector('input[role="switch"][aria-label="Use Gmail"]')).toBeNull();
  expect(account("alex@example.com").checked || account("alex@work.example").checked).toBe(false);
  const listed = () =>
    [...document.querySelectorAll('[role="group"] .rule-check > span')].map((e) => e.textContent);
  const accounts = listed();
  await act(async () => account("alex@work.example").click());
  // Ticking one moves nothing: the same words and boxes, still without a switch.
  expect(account("alex@example.com").checked).toBe(false);
  expect(listed()).toEqual(accounts);
  await wait("Choose which accounts it can use.");
  expect(document.querySelector('input[role="switch"][aria-label="Use Gmail"]')).toBeNull();
  // The row says what holds; the choice is the agent's own, and still every tool.
  expect(row("Gmail").textContent).toContain("Read-only tools");
  expect(find("All tools you allow").getAttribute("aria-checked")).toBe("true");
  await wait("You allow only read-only tools for alex@work.example.");
  await click("Read-only tools");
  expect(find("Read-only tools").getAttribute("aria-checked")).toBe("true");
  const given = grantFromDraft(chosen.at(-1)!);
  expect(given).toMatchObject({
    resources: [{ accounts: [{ accountId: "acc_gmail_work", access: "read" }] }],
  });
  // Off and on again is the whole grant as it was.
  await click("Turn off Gmail");
  expect(grantFromDraft(chosen.at(-1)!)).toMatchObject({ resources: [] });
  expect(listed()).toEqual(accounts);
  await click("Bring back Gmail");
  expect(grantFromDraft(chosen.at(-1)!)).toEqual(given);
});
it("clears app choices one at a time on the computer the tasks run on, and keeps its plugins'", async () => {
  await start();
  await client.setAccess({ kind: "device", deviceId: macMini, access: "ask" });
  await client.setAccess({ kind: "apps", deviceId: macMini, rule: "selected" });
  const save = vi.spyOn(client, "setAccess");
  const draft = setupAccessDraft({ deviceId: macMini, main: true, platform: "macos", name: "Mac" });
  const before = await client.getAccess();
  await applySetupRules(client, draft, macMini, before);
  // Never reset: that computer is on, and a reset would open everything under it at once. Each
  // choice is cleared on its own, and what opens the computer up comes last, from the bottom.
  expect(save.mock.calls.map(([change]) => change)).toMatchObject([
    { kind: "app", app: { displayName: "Slack" }, rule: null },
    { kind: "app", app: { displayName: "Messages" }, rule: null },
    { kind: "apps", rule: null },
    { kind: "device", access: "allow" },
  ]);
  const after = await client.getAccess();
  expect(mainOf(after)).toMatchObject({ access: "allow", apps: { own: null, set: [] } });
  // A plugin's choices are its own, so setup leaves them.
  const own = (view: AccessView) =>
    view.plugins.map((plugin) => plugin.sources.map(({ own, tools }) => ({ own, tools })));
  expect(own(after)).toEqual(own(before));
  expect(mainOf(after).changed).toBe(0);
});
it("keeps a refusal the draft keeps on the computer the tasks run on at every step", async () => {
  await start();
  const current = await client.getAccess();
  const draft = { devices: [mainOf(current)], plugins: [] };
  const { saved, states } = recordSaves();
  await applySetupRules(client, draft, macMini, await client.getAccess());
  expect(saved).not.toContainEqual(expect.objectContaining({ reset: true }));
  expect(states).toHaveLength(saved.length);
  for (const state of states) expect(state).toMatchObject({ app: { Messages: "refuse" } });
});
it("clears a choice the person dropped from the draft for the computer the tasks run on", async () => {
  await start();
  const current = await client.getAccess();
  const dropped: AccessChange[] = [{ kind: "app", deviceId: macMini, app: slack, rule: null }];
  const draft = dropped.reduce<AccessView>(previewAccessChange, {
    devices: [mainOf(current)],
    plugins: [],
  });
  await applySetupRules(client, draft, macMini, await client.getAccess());
  expect(opened(await client.getAccess())).toEqual({
    device: "allow",
    app: { Slack: "allow", Messages: "refuse" },
  });
  expect(mainOf(await client.getAccess()).apps!.set.map((row) => row.app.displayName)).toEqual([
    "Messages",
  ]);
});
it("never leaves the computer the tasks run on more open than both before and as chosen, wherever setup stops", async () => {
  await start();
  const before = await client.getAccess();
  // Narrower now: Ask first, with its Messages app's refusal dropped to follow that.
  const narrower: AccessChange[] = [
    { kind: "device", deviceId: macMini, access: "ask" },
    { kind: "app", deviceId: macMini, app: messages, rule: null },
  ];
  const draft = narrower.reduce<AccessView>(previewAccessChange, {
    devices: [mainOf(before)],
    plugins: [],
  });
  const { saved, states } = recordSaves();
  await applySetupRules(client, draft, macMini, await client.getAccess());
  const chosen = opened(await client.getAccess());
  expect(chosen).toEqual({
    device: "ask",
    app: { Slack: "ask", Messages: "ask" },
  });
  const bound = opened(before);
  const within = (state: Opened) => {
    expect(rank[state.device]).toBeLessThanOrEqual(
      Math.max(rank[bound.device], rank[chosen.device]),
    );
    for (const [name, decision] of Object.entries(state.app))
      expect(rank[decision]).toBeLessThanOrEqual(
        Math.max(rank[bound.app[name]!], rank[chosen.app[name]!]),
      );
  };
  for (const state of states) within(state);
  // A save that fails at any step stops there, and leaves nothing more open either.
  for (let failAt = 0; failAt < saved.length; failAt += 1) {
    client.dispose();
    await start();
    const save = client.setAccess;
    let calls = 0;
    vi.spyOn(client, "setAccess").mockImplementation(async (change, revision) => {
      if (calls++ === failAt) throw new Error("Offline");
      return save(change, revision);
    });
    await expect(
      applySetupRules(client, draft, macMini, await client.getAccess()),
    ).rejects.toThrow();
    expect(calls).toBe(failAt + 1);
    within(opened(await client.getAccess()));
  }
});
it("stops setup before enabling the device if any narrower rule fails", async () => {
  await start();
  await client.setAccess({ kind: "device", deviceId: macBook, access: "none", reset: true });
  const draft = previewAccessChange(
    setupAccessDraft({ deviceId: macBook, main: false, platform: "macos", name: "Mac" }),
    { kind: "apps", deviceId: macBook, rule: "selected" },
  );
  const save = vi.spyOn(client, "setAccess").mockRejectedValueOnce(new Error("Offline"));
  await expect(applySetupRules(client, draft, macBook)).rejects.toThrow(
    "The action was not confirmed.",
  );
  expect(save.mock.calls.map(([c]) => c.kind)).toEqual(["apps"]);
});
it("finds an app, folder, tool, legacy name, and access rules from Settings", async () => {
  await start();
  const view = previewAccessChange(await client.getAccess(), {
    kind: "files",
    deviceId: macBook,
    rule: "selected",
    folders: [{ path: "/Users/Alex/Taxes", mode: "read" }],
  });
  const search = (term: string) =>
    searchSettings(
      term,
      {
        export: true,
        manager: true,
        name: true,
        point: true,
        privacy: true,
        quietTasks: true,
      },
      view,
    );
  expect(search("Slack").map((r) => r.suffix)).toContain("/" + macMini + "/apps");
  expect(search("messages don't allow")[0]?.suffix).toBe("/" + macMini + "/apps");
  expect(search("full access mac mini")[0]?.suffix).toBe("/" + macMini);
  expect(search("photos")[0]?.suffix).toMatch(/#photos$/u);
  expect(search("specific folders read only")[0]?.suffix).toBe("/" + macBook + "/files");
  expect(search("Taxes")[0]?.suffix).toBe("/" + macBook + "/files");
  expect(search("Write draft")[0]?.label).toBe("Gmail");
  expect(search("imessage").map((r) => r.label)).toContain("Messages");
  expect(search("external agents")[0]?.label).toBe("Agents");
  expect(search("rules").length).toBeGreaterThan(0);
});
it("reports an offline app list separately from an empty result and lets the person retry", async () => {
  await start();
  const localApps = vi
    .fn()
    .mockResolvedValueOnce({ apps: [], total: 0, unavailableReason: "offline" })
    .mockResolvedValueOnce({ apps: [], total: 0 });
  await edit((editor) => (
    <ComputerRules editor={editor} device={air(editor.view)} localApps={localApps} />
  ));
  await wait("Choose apps");
  await act(async () =>
    [...document.querySelectorAll("button")]
      .find((b) => b.textContent?.startsWith("Choose apps"))!
      .click(),
  );
  await wait("Alex's MacBook Pro is offline.");
  await click("Try again");
  await wait("No apps yet.");
  expect(localApps).toHaveBeenCalledTimes(2);
});
it("keeps a Cloud Computer's files always on with no app or preset choice", async () => {
  await start();
  await edit((editor) => {
    const main = editor.view.devices.find((d) => d.main)!;
    return <DeviceRules editor={editor} device={{ ...main, apps: null, name: "Cloud Computer" }} />;
  });
  await wait("Always on");
  expect(document.querySelector('[role="radiogroup"]')).toBeNull();
  expect(document.body.textContent).not.toContain("Computer Use");
});
it("updates Run tasks here only with all files and commands allowed", async () => {
  await start();
  await edit((editor) => <FileRules editor={editor} device={air(editor.view)} local={false} />);
  await wait("Run tasks here");
  await act(async () => document.querySelector<HTMLInputElement>('[role="switch"]')!.click());
  expect(air(await client.getAccess()).files?.runTasks).toBe(false);
  await click("Specific folders");
  expect(document.querySelector('[role="switch"]')).toBeNull();
});
it("keeps the Mac off until a retried setup has replaced partially saved choices", async () => {
  await start();
  await client.setAccess({ kind: "device", deviceId: macBook, access: "none" });
  await client.setAccess({ kind: "app", deviceId: macBook, app: slack, rule: "refuse" });
  await client.setAccess({ kind: "apps", deviceId: macBook, rule: "allow" });
  const save = vi.spyOn(client, "setAccess");
  const draft = previewAccessChange(
    setupAccessDraft({ deviceId: macBook, main: false, platform: "macos", name: "Mac" }),
    { kind: "device", deviceId: macBook, access: "ask" },
  );
  await applySetupRules(client, draft, macBook);
  // What turns it on comes last, after everything the earlier attempt left is replaced.
  expect(save.mock.calls.map(([change]) => change)).toMatchObject([
    { kind: "app", app: { displayName: "Slack" }, rule: null },
    { kind: "apps", rule: null },
    { kind: "device", access: "ask" },
  ]);
  expect(air(await client.getAccess()).apps).toMatchObject({ rule: "ask", own: null, set: [] });
});

it("finishes setup when the reply to turning the Mac on is lost but it was turned on", async () => {
  // Only a lost reply to the last save, the Mac's own access, can be settled by reading it back.
  // One that narrows the Mac is saved first, so its lost reply stops setup there.
  for (const { from, lands, finishes } of [
    { from: "none", lands: true, finishes: true },
    { from: "none", lands: false, finishes: false },
    { from: "allow", lands: true, finishes: false },
  ] as const) {
    client?.dispose();
    await start();
    await client.setAccess({ kind: "app", deviceId: macBook, app: slack, rule: "refuse" });
    await client.setAccess({ kind: "device", deviceId: macBook, access: from });
    // One that narrows the Mac is set up over the access the person saw, as Home setup is.
    const seen = from === "allow" ? await client.getAccess() : undefined;
    const save = client.setAccess;
    const saves = vi.spyOn(client, "setAccess").mockImplementation(async (change, revision) => {
      if (change.kind !== "device" || change.access !== "ask") return save(change, revision);
      if (lands) await save(change, revision);
      throw new HostTransportError("unreachable", { outcomeUnknown: true });
    });
    const draft = previewAccessChange(
      setupAccessDraft({ deviceId: macBook, main: false, platform: "macos", name: "Mac" }),
      { kind: "device", deviceId: macBook, access: "ask" },
    );
    const setup = applySetupRules(client, draft, macBook, seen);
    if (finishes) await expect(setup).resolves.toBeUndefined();
    else await expect(setup).rejects.toThrow();
    expect(air(await client.getAccess()).access).toBe(lands ? "ask" : "none");
    if (from === "allow") expect(saves).toHaveBeenCalledTimes(1);
  }
});

it("changes nothing on a Mac it finds already on, and says so", async () => {
  await start();
  // Turned on from Devices, or by an earlier setup whose last answers were lost.
  await client.setAccess({ kind: "apps", deviceId: macBook, rule: "selected" });
  await client.setAccess({ kind: "app", deviceId: macBook, app: slack, rule: "refuse" });
  await client.setAccess({ kind: "device", deviceId: macBook, access: "allow" });
  const before = air(await client.getAccess());
  const save = vi.spyOn(client, "setAccess");
  const draft = previewAccessChange(
    setupAccessDraft({ deviceId: macBook, main: false, platform: "macos", name: "Mac" }),
    { kind: "device", deviceId: macBook, access: "ask" },
  );
  await expect(applySetupRules(client, draft, macBook)).rejects.toBeInstanceOf(AlreadyOn);
  expect(save).not.toHaveBeenCalled();
  expect(air(await client.getAccess())).toEqual(before);
});

const rank = { refuse: 0, none: 0, ask: 1, allow: 2 } as const;
type Opened = ReturnType<typeof opened>;
function mainOf(view: AccessView) {
  return view.devices.find((d) => d.deviceId === macMini)!;
}
/** What agents may use on the computer the tasks run on, each app decided as admission decides it. */
function opened(view: AccessView) {
  const device = mainOf(view);
  const ruled: RuledDevice = {
    off: device.access === "none",
    rules: {
      preset: device.access === "allow" ? "allow" : "ask",
      ...(device.apps?.own ? { apps: device.apps.own } : {}),
    },
  };
  const app = (name: string) =>
    deviceThingDecision(
      ruled,
      "app",
      device.apps!.set.find((row) => row.app.displayName === name)?.rule ?? null,
    );
  return {
    device: device.access,
    app: { Slack: app("Slack"), Messages: app("Messages") } as Record<string, keyof typeof rank>,
  };
}
/** Saves through the mock Home, keeping what agents may use there after each saved change. */
function recordSaves() {
  const save = client.setAccess;
  const saved: AccessChange[] = [];
  const states: Opened[] = [];
  vi.spyOn(client, "setAccess").mockImplementation(async (change, revision) => {
    const result = await save(change, revision);
    saved.push(change);
    states.push(opened(await client.getAccess()));
    return result;
  });
  return { saved, states };
}

function review(ask: RequestView) {
  return <CommandRequestPanel request={ask} view={commandRequestView(ask)!} disabled={false} />;
}
async function showAccess(asks: "seeded" | "files" | "plugin" = "seeded") {
  const host =
    asks === "seeded"
      ? await start("ask")
      : (client = new MockHostClient({ accessAsks: asks, latencyMs: 0 }));
  await host.load();
  await accessRead(host).refresh();
  const ask = host
    .getSnapshot()
    .waitingRequests.find(
      ({ request }) => request.command?.type === "access.set" && request.originatingThreadId,
    )!.request;
  vi.useFakeTimers();
  await mount(review(ask));
  await act(async () => {
    vi.advanceTimersByTime(1000);
  });
  return { host, ask, node: document.body };
}

it("puts the screen warning before the answers", async () => {
  const host = await start();
  await host.load();
  await accessRead(host).refresh();
  await mount(review(mockAgentPhoneAccessRequest));
  const panel = document.querySelector(".access-request")!;
  const words = panel.querySelector(".command-request__words")!;
  expect(words.textContent).toBe("It sees the whole screen and taps as you, in every app.");
  expect(words.nextElementSibling?.textContent).toBe("Not nowAlways allow");
});

it.each(["Always allow", "Not now"])(
  "sends %s once, even on a double tap, and replaces the access question",
  async (label) => {
    const { host, node } = await showAccess();
    const send = vi
      .spyOn(host, "dispatch")
      .mockResolvedValue({ outcome: { status: "done" } } as never);
    expect(node.textContent).toContain(
      "Let this task use “Keynote” (com.example.keynote, no team ID) on “Alex's MacBook Pro”?",
    );
    expect(node.textContent).toContain("The agent says");
    expect(node.textContent).toContain("It also covers “Codex”.");
    // As on every card that asks: no first, and what allows it last.
    expect([...node.querySelectorAll(".access-request button")].map((b) => b.textContent)).toEqual([
      "Not now",
      "Always allow",
    ]);
    const action = find(label);
    await act(async () => {
      action.click();
      action.click();
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]?.[0].type).toBe(
      label === "Always allow" ? "request.command.approve" : "request.respond",
    );
    expect(node.textContent).not.toContain("Always allow");
    if (label === "Not now") expect(node.textContent).toContain(accessCopy.declined);
    else {
      expect(node.textContent).toContain("Keynote on Alex's MacBook Pro is now set to Allow.");
      expect(node.querySelector("a")?.getAttribute("href")).toContain("/apps");
    }
  },
);
it("shows what else would change between the question and its answers, each thing once", async () => {
  const { node } = await showAccess("files");
  const card = node.querySelector(".access-request")!;
  const text = card.textContent!;
  const parts = [
    "Let this task use files and commands on “Alex's MacBook Pro”?",
    "I need the slides in your Documents folder.",
    "This would change too",
    "• Running tasks on “Alex's MacBook Pro” would be allowed without asking",
    "Not now",
    "Always allow",
    "It also covers “Codex”.",
  ];
  expect(parts.map((part) => text.indexOf(part))).toEqual(
    parts.map((part) => text.indexOf(part)).toSorted((a, b) => a - b),
  );
  for (const part of parts) expect(text, part).toContain(part);
  for (const part of [...parts.slice(0, 4), parts.at(-1)!])
    expect(text.split(part), part).toHaveLength(2);
  expect(
    [...card.querySelectorAll<HTMLElement>(".command-request__gives")].map(
      ({ dataset }) => dataset.look,
    ),
  ).toEqual(["heading", "item"]);
  expect(find("Always allow").hasAttribute("disabled")).toBe(false);
});
it("asks for a whole plugin that has accounts as for any other thing", async () => {
  const { host, node } = await showAccess("plugin");
  const card = node.querySelector(".access-request")!;
  expect(card.querySelector(".action-panel__title")?.textContent).toBe(
    "Let this task use “Gmail”?",
  );
  expect([...card.querySelectorAll("button")].map((b) => b.textContent)).toEqual([
    "Not now",
    "Always allow",
  ]);
  vi.spyOn(host, "dispatch").mockResolvedValue({ outcome: { status: "done" } } as never);
  await click("Always allow");
  expect(node.textContent).toContain("Gmail is now set to Allow.");
});
const requestChanged = new HostClientRequestError({
  code: "conflict",
  reason: "request-changed",
  status: 409,
  message: "This changed since you read it.",
});
it("says on the card written anew why the last yes was refused, until the next press", async () => {
  const { host, ask, node } = await showAccess();
  const why = "This changed since you read it. Look at it again before allowing.";
  const send = vi.spyOn(host, "dispatch").mockRejectedValueOnce(requestChanged);
  await click("Always allow");
  expect(node.textContent).toContain(why);
  // The same words under another revision: without the reason the press seems to have done nothing.
  const anew = { ...ask, reviewedRevision: "anew" } as RequestView;
  await render(review(anew));
  expect(node.textContent!.split(why)).toHaveLength(2);
  expect(find("Always allow").hasAttribute("disabled")).toBe(false);
  await click("Always allow");
  expect(send).toHaveBeenCalledOnce();
  await act(async () => {
    vi.advanceTimersByTime(1000);
  });
  expect(node.textContent).toContain(why);
  // A question of its own never says it.
  await render(review({ ...anew, id: "req_00000000-0000-4000-8000-0000000000aa" } as RequestView));
  expect(node.textContent).not.toContain(why);
  await render(review(anew));
  await act(async () => {
    vi.advanceTimersByTime(1000);
  });
  const answer = Promise.withResolvers<never>();
  send.mockReturnValueOnce(answer.promise);
  await click("Always allow");
  expect(node.textContent).not.toContain(why);
  await act(async () => answer.resolve({ outcome: { status: "done" } } as never));
  expect(node.textContent).toContain("Keynote on Alex's MacBook Pro is now set to Allow.");
});
it("keeps an answer that got lost to the revision it was for", async () => {
  const { host, ask, node } = await showAccess();
  vi.spyOn(host, "dispatch").mockRejectedValueOnce(
    new HostTransportError("unreachable", { outcomeUnknown: true }),
  );
  await click("Always allow");
  expect(node.textContent).toContain("Couldn't confirm");
  await render(review({ ...ask, reviewedRevision: "anew" } as RequestView));
  expect(node.textContent).not.toMatch(/Couldn't confirm|changed since/u);
});
it("keeps Always allow back until the end of a long question was seen", async () => {
  // Both are the browser's own; here others stand in for them, and they are put back after it.
  const sizes = { scrollHeight: 1_000, clientHeight: 100 };
  const own = Object.keys(sizes).map(
    (key) => [key, Object.getOwnPropertyDescriptor(HTMLElement.prototype, key)] as const,
  );
  for (const [key, value] of Object.entries(sizes))
    Object.defineProperty(HTMLElement.prototype, key, { configurable: true, get: () => value });
  try {
    const { node } = await showAccess("files");
    expect(find("Always allow").hasAttribute("disabled")).toBe(true);
    expect(node.textContent).toContain(accessCopy.requestMore);
    const scroller = node.querySelector<HTMLElement>(".command-request__scroll")!;
    await act(async () => {
      scroller.scrollTop = 900;
      scroller.dispatchEvent(new Event("scroll"));
    });
    expect(find("Always allow").hasAttribute("disabled")).toBe(false);
  } finally {
    for (const [key, descriptor] of own)
      if (descriptor) Object.defineProperty(HTMLElement.prototype, key, descriptor);
      else Reflect.deleteProperty(HTMLElement.prototype, key);
  }
});
it("drops the answers when settled elsewhere and keeps a broader command in full review", async () => {
  const { ask, node } = await showAccess();
  const results = mockAccessResults(ask);
  for (const key of Object.keys(results) as (keyof typeof results)[]) {
    const settled = results[key];
    await render(review(settled));
    expect(node.textContent).toContain(key === "saved" ? accessCopy.seeSetting : accessCopy[key]);
    expect(node.textContent).not.toContain("Always allow");
  }
  const updated = { ...ask, command: { ...ask.command!, secretPaths: ["/secret"] } } as RequestView;
  await render(review(updated));
  expect(node.textContent).toContain("Asked by the agent");
  expect([...node.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Not now"]);
  expect(node.textContent).toContain("/secret");
});
it("keeps the access request visible offline and never sends an approval", async () => {
  const { host, node } = await showAccess();
  const send = vi.spyOn(host, "dispatch");
  vi.spyOn(host.connection, "getSnapshot").mockReturnValue({
    ...host.connection.getSnapshot(),
    network: "offline",
  });
  const label = "Always allow";
  await act(async () => {
    find(label).click();
  });
  expect(send).not.toHaveBeenCalled();
  expect(node.textContent).toMatch(/offline/i);
  expect(node.textContent).toContain("Not now");
});

it("follows a running approval to a failed save without showing Allow again", async () => {
  const { host, ask, node } = await showAccess();
  const results = mockAccessResults(ask);
  const read = vi
    .spyOn(host, "readRequest")
    .mockResolvedValueOnce(results.saving)
    .mockResolvedValue(results.saveFailed);
  await render(review(results.saving));
  expect(node.textContent).toContain(accessCopy.saving);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2100);
  });
  expect(node.textContent).toContain(accessCopy.saveFailed);
  expect(node.textContent).not.toContain("Always allow");
  expect(read).toHaveBeenCalledTimes(2);
});

/** Each Turn on shown, by the thing it turns on. */
const turnOns = () =>
  [...document.querySelectorAll<HTMLButtonElement>('button[aria-label^="Turn on "]')].map((el) =>
    el.getAttribute("aria-label")!.slice("Turn on ".length),
  );
const row = (title: string) =>
  [...document.querySelectorAll<HTMLElement>(".rule-row")].find(
    (el) => el.querySelector(".card__row-title")?.textContent === title,
  )!;
/** The MacBook as its Home last heard it. */
function airSaid(permissions: DevicePermissionsMap) {
  const snapshot = client.getSnapshot();
  return {
    ...snapshot,
    machines: snapshot.machines.map((machine) =>
      machine.id === macBook ? { ...machine, facts: { ...machine.facts, permissions } } : machine,
    ),
  } as typeof snapshot;
}
const airOff = {
  accessibility: "denied",
  "full-disk-access": "denied",
  "screen-recording": "granted",
} satisfies DevicePermissionsMap;

it("turns on what macOS keeps off from this Mac's own rows, which still open their rules", async () => {
  await start();
  vi.spyOn(here, "useHereId").mockReturnValue(macBook);
  const desktop = desktopWithPermissions(airOff);
  const at = vi.fn();
  function At() {
    at(useLocation().pathname);
    return null;
  }
  await mount(
    <AccessEditor client={client}>
      {(editor) => (
        <>
          <DeviceRules editor={editor} device={air(editor.view)} />
          <At />
        </>
      )}
    </AccessEditor>,
    { desktopBridge: desktop.bridge },
  );
  await wait("Computer Use");
  expect(turnOns()).toEqual(["Computer Use", "Files and commands"]);
  await click("Turn on Computer Use");
  expect(desktop.turnOnPermissions.mock.calls).toEqual([[{ permissions: ["accessibility"] }]]);
  expect(at).toHaveBeenLastCalledWith("/");

  await desktop.say({ ...airOff, accessibility: "granted" });
  expect(turnOns()).toEqual(["Files and commands"]);
  await act(async () => row("Files and commands").querySelector("a")!.click());
  expect(at).toHaveBeenLastCalledWith(expect.stringMatching(/\/files$/));
  await desktop.say({ ...airOff, accessibility: "granted", "full-disk-access": "granted" });
  expect(turnOns()).toEqual([]);
});

it("says where to turn it on from any other computer, and offers no button for it", async () => {
  await start();
  const desktop = desktopWithPermissions({});
  await mount(
    <AccessEditor client={client}>
      {(editor) => <DeviceRules editor={editor} device={air(editor.view)} />}
    </AccessEditor>,
    { desktopBridge: desktop.bridge, snapshot: airSaid(airOff) },
  );
  await wait("Computer Use");
  expect(row("Computer Use").textContent).toContain("Turn it on from Alex's MacBook Pro.");
  expect(row("Files and commands").textContent).toContain("Allow them from Alex's MacBook Pro.");
  expect(turnOns()).toEqual([]);
});
