// @vitest-environment happy-dom
import { act, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import {
  accessCopy,
  accessRead,
  draftFromGrant,
  setupAccessDraft,
  previewAccessChange,
  type AccessChange,
  type AccessView,
} from "@opensteer/client/access";
import { mockAccessResults } from "@opensteer/client/test-support";
import { MockHostClient, mockCoveringDevices } from "@opensteer/client/mock";
import type { OpensteerDesktopBridge } from "@opensteer/protocol/desktop";
import {
  allTools,
  decideAccess,
  deviceThingDecision,
  type DevicePermissionsMap,
  type RuledDevice,
  type ThreadAccessMode,
} from "@opensteer/core";
import { commandRequestView, type RequestView } from "@opensteer/client/host";
import { HostTransportError } from "@opensteer/client/connections";
import { CommandRequestPanel } from "../command-request-panel.js";
import { ShellContext } from "../app-shell.js";
import { AccessEditor, type Editor } from "./editor.js";
import { DeviceRules, ComputerRules, FileRules } from "./device.js";
import { AgentRules } from "./agent.js";
import { DevicePluginRules, PluginRules, PluginRulesList } from "./plugins.js";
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
function start() {
  client = new MockHostClient({ accessRulesAvailable: true, latencyMs: 0 });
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
  start();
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
it("keeps a failed read separate from an empty list and retries", async () => {
  start();
  vi.spyOn(client, "getAccess").mockRejectedValueOnce(new Error("Offline"));
  await edit((editor) => <PluginRulesList view={editor.view} />);
  await wait("Try again");
  expect(document.body.textContent).not.toContain("No plugins yet");
  await click("Try again");
  await wait("Calendar");
});
it("keeps the main computer on, offers reset and keeps the phone's screen separate from files", async () => {
  start();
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
  expect((await client.getAccess()).devices.find((d) => d.main)?.changed).toBe(0);
});
it("shows only exceptions on Computer Use and lets the person remove one", async () => {
  start();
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
it("changes a plugin from a device’s list, beside the link that opens it", async () => {
  start();
  await edit((editor) => <DevicePluginRules editor={editor} device={air(editor.view)} />);
  await wait("Comes with this Mac");
  const choice = () => document.querySelector<HTMLSelectElement>('select[aria-label="Calendar"]')!;
  expect(choice().closest("a")).toBeNull();
  expect(choice().parentElement!.querySelector("a")!.getAttribute("href")).toContain(
    "apple-calendar?device=" + macBook,
  );
  expect(choice().classList).toContain("settings-select--quiet");
  await act(async () => {
    choice().value = "ask";
    choice().dispatchEvent(new Event("change", { bubbles: true }));
  });
  await vi.waitFor(() => expect(choice()).toMatchObject({ value: "ask", disabled: false }));
  expect(choice().classList).not.toContain("settings-select--quiet");
  const calendar = (await client.getAccess()).plugins.find((p) => p.name === "Calendar")!;
  expect(
    calendar.sources.find((s) => s.source.kind === "device" && s.source.deviceId === macBook),
  ).toMatchObject({ decision: "ask", own: "ask" });
});
it("adds local folders with the desktop picker, rejects overlap, and hides Run tasks here", async () => {
  start();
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
  start();
  await edit((editor) => (
    <PluginRules plugin={editor.view.plugins.find((p) => p.name === "Gmail")!} editor={editor} />
  ));
  await wait("Specific tools");
  await click("Specific tools");
  const gmail = (await client.getAccess()).plugins.find((p) => p.name === "Gmail")!;
  expect(gmail.sources.map((s) => s.tools.kind)).toEqual(["selected", "readOnly"]);
  await wait("Write draft");
});
it("preserves an existing Auto until the person picks a new mode", async () => {
  start();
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
  await wait("Gmail");
  await click("Ask me");
  expect(document.querySelector('[data-value="auto"]')).toBeNull();
  expect(find("Ask me").getAttribute("aria-checked")).toBe("true");
});
it("clears app choices one at a time on the computer the tasks run on, and keeps its plugins'", async () => {
  start();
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
  // Setup doesn't show its plugins' choices, so it keeps them.
  const own = (view: AccessView) =>
    view.plugins.map((plugin) => plugin.sources.map(({ own, tools }) => ({ own, tools })));
  expect(own(after)).toEqual(own(before));
  expect(mainOf(after).changed).toBe(2);
});
it("keeps a refusal the draft keeps on the computer the tasks run on at every step", async () => {
  start();
  const current = await client.getAccess();
  const draft = { devices: [mainOf(current)], plugins: [] };
  const { saved, states } = recordSaves();
  await applySetupRules(client, draft, macMini, await client.getAccess());
  expect(saved).not.toContainEqual(expect.objectContaining({ reset: true }));
  expect(states).toHaveLength(saved.length);
  for (const state of states)
    expect(state).toMatchObject({ app: { Messages: "refuse" }, plugin: { messages: "refuse" } });
});
it("clears a choice the person dropped from the draft for the computer the tasks run on", async () => {
  start();
  const current = await client.getAccess();
  const slack = mainOf(current).apps!.set.find((row) => row.app.displayName === "Slack")!.app;
  const dropped: AccessChange[] = [{ kind: "app", deviceId: macMini, app: slack, rule: null }];
  const draft = dropped.reduce<AccessView>(previewAccessChange, {
    devices: [mainOf(current)],
    plugins: [],
  });
  await applySetupRules(client, draft, macMini, await client.getAccess());
  expect(opened(await client.getAccess())).toEqual({
    device: "allow",
    app: { Slack: "allow", Messages: "refuse" },
    plugin: { calendar: "ask", messages: "refuse" },
  });
  expect(mainOf(await client.getAccess()).apps!.set.map((row) => row.app.displayName)).toEqual([
    "Messages",
  ]);
});
it("never leaves the computer the tasks run on more open than both before and as chosen, wherever setup stops", async () => {
  start();
  const before = await client.getAccess();
  const messages = mainOf(before).apps!.set.find((row) => row.app.displayName === "Messages")!.app;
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
    plugin: { calendar: "ask", messages: "refuse" },
  });
  const bound = opened(before);
  const within = (state: Opened) => {
    expect(rank[state.device]).toBeLessThanOrEqual(
      Math.max(rank[bound.device], rank[chosen.device]),
    );
    for (const kind of ["app", "plugin"] as const)
      for (const [name, decision] of Object.entries(state[kind]))
        expect(rank[decision]).toBeLessThanOrEqual(
          Math.max(rank[bound[kind][name]!], rank[chosen[kind][name]!]),
        );
  };
  for (const state of states) within(state);
  // A save that fails at any step stops there, and leaves nothing more open either.
  for (let failAt = 0; failAt < saved.length; failAt += 1) {
    client.dispose();
    start();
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
  start();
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
  start();
  const view = previewAccessChange(await client.getAccess(), {
    kind: "files",
    deviceId: macBook,
    rule: "selected",
    folders: [{ path: "/Users/Alex/Taxes", mode: "read" }],
  });
  const search = (term: string) =>
    searchSettings(
      term,
      { export: true, name: true, point: true, privacy: true, quietTasks: true, suggestions: true },
      view,
    );
  expect(search("Slack").map((r) => r.suffix)).toContain("/" + macMini + "/apps");
  expect(search("messages don't allow")[0]?.suffix).toBe("/" + macMini + "/apps");
  expect(search("full access studio")[0]?.suffix).toBe("/" + macMini);
  expect(search("specific folders read only")[0]?.suffix).toBe("/" + macBook + "/files");
  expect(search("Taxes")[0]?.suffix).toBe("/" + macBook + "/files");
  expect(search("Write draft")[0]?.label).toBe("Gmail");
  expect(search("external agents")[0]?.label).toBe("Connected agents");
  expect(search("rules").length).toBeGreaterThan(0);
});
it("reports an offline app list separately from an empty result and lets the person retry", async () => {
  start();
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
  await wait("MacBook Air is offline.");
  await click("Try again");
  await wait("No apps yet.");
  expect(localApps).toHaveBeenCalledTimes(2);
});
it("keeps a Cloud Computer's files always on with no app or preset choice", async () => {
  start();
  await edit((editor) => {
    const main = editor.view.devices.find((d) => d.main)!;
    return (
      <DeviceRules
        editor={editor}
        device={{ ...main, apps: null, plugins: [], name: "Cloud Computer" }}
      />
    );
  });
  await wait("Always on");
  expect(document.querySelector('[role="radiogroup"]')).toBeNull();
  expect(document.body.textContent).not.toContain("Computer Use");
});
it("updates Run tasks here only with all files and commands allowed", async () => {
  start();
  await edit((editor) => <FileRules editor={editor} device={air(editor.view)} local={false} />);
  await wait("Run tasks here");
  await act(async () => document.querySelector<HTMLInputElement>('[role="switch"]')!.click());
  expect(air(await client.getAccess()).files?.runTasks).toBe(true);
  await click("Specific folders");
  expect(document.querySelector('[role="switch"]')).toBeNull();
});
it("keeps the Mac off until a retried setup has replaced partially saved choices", async () => {
  start();
  await client.setAccess({ kind: "device", deviceId: macBook, access: "none" });
  await client.setAccess({ kind: "apps", deviceId: macBook, rule: "allow" });
  const save = vi.spyOn(client, "setAccess");
  const draft = previewAccessChange(
    setupAccessDraft({ deviceId: macBook, main: false, platform: "macos", name: "Mac" }),
    { kind: "device", deviceId: macBook, access: "ask" },
  );
  await applySetupRules(client, draft, macBook);
  // What turns it on comes last, after everything the earlier attempt left is replaced.
  expect(save.mock.calls.map(([change]) => change)).toMatchObject([
    { kind: "app", app: { displayName: "Keynote" }, rule: null },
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
    start();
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
  start();
  // Turned on from Devices, or by an earlier setup whose last answers were lost.
  await client.setAccess({ kind: "apps", deviceId: macBook, rule: "selected" });
  const slack = { bundleId: "com.tinyspeck.slackmacgap", displayName: "Slack", teamId: null };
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
/**
 * What agents may use on the computer the tasks run on, each decided as admission decides it: an
 * app under its device's rule for apps, and a plugin for a tool that writes, so fewer tools count.
 */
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
  const plugin = (pluginId: string) => {
    const source = view.plugins
      .find((p) => p.pluginId === pluginId)!
      .sources.find((s) => s.source.kind === "device" && s.source.deviceId === macMini)!;
    return decideAccess({
      given: allTools,
      rule: { decision: deviceThingDecision(ruled, "plugin", source.own), tools: source.tools },
      tool: { name: "write", readOnly: false },
    }).answer;
  };
  return {
    device: device.access,
    app: { Slack: app("Slack"), Messages: app("Messages") } as Record<string, keyof typeof rank>,
    plugin: {
      calendar: plugin("apple-calendar"),
      messages: plugin("apple-messages"),
    } as Record<string, keyof typeof rank>,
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
async function showAccess() {
  const host = start();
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

it.each(["Always allow", "Not now"])(
  "sends %s once, even on a double tap, and replaces the access question",
  async (label) => {
    const { host, node } = await showAccess();
    const send = vi
      .spyOn(host, "dispatch")
      .mockResolvedValue({ outcome: { status: "done" } } as never);
    expect(node.textContent).toContain("Let this task use Keynote on MacBook Air?");
    expect(node.textContent).toContain("The agent says");
    expect(node.textContent).toContain("It also covers Codex.");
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
      expect(node.textContent).toContain("Keynote on MacBook Air is now set to Allow.");
      expect(node.querySelector("a")?.getAttribute("href")).toContain("/apps");
    }
  },
);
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
  expect(node.textContent).toContain("Proposed by the agent");
  expect(node.textContent).toContain("Not now");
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
/** MacBook Air as its Home last heard it. */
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
  start();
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
  start();
  const desktop = desktopWithPermissions({});
  await mount(
    <AccessEditor client={client}>
      {(editor) => <DeviceRules editor={editor} device={air(editor.view)} />}
    </AccessEditor>,
    { desktopBridge: desktop.bridge, snapshot: airSaid(airOff) },
  );
  await wait("Computer Use");
  expect(row("Computer Use").textContent).toContain("Turn it on from MacBook Air.");
  expect(row("Files and commands").textContent).toContain("Allow them from MacBook Air.");
  expect(turnOns()).toEqual([]);
});

it("turns on what a plugin needs of this Mac, and only says what else it needs", async () => {
  start();
  vi.spyOn(here, "useHereId").mockReturnValue(macBook);
  const desktop = desktopWithPermissions({ calendars: "denied" });
  const title = "Update Opensteer on this Mac";
  const get = client.getAccess.bind(client);
  vi.spyOn(client, "getAccess").mockImplementation(async (signal) => {
    const view = await get(signal);
    return {
      ...view,
      plugins: view.plugins.map((plugin) => ({
        ...plugin,
        sources: plugin.sources.map((source) =>
          plugin.pluginId === "apple-calendar" &&
          source.source.kind === "device" &&
          source.source.deviceId === macMini
            ? { ...source, needs: { title, detail: null } }
            : source,
        ),
      })),
    };
  });
  const calendar = (deviceId: string) => (
    <AccessEditor client={client} key={deviceId}>
      {(editor) => (
        <PluginRules
          plugin={editor.view.plugins.find((p) => p.pluginId === "apple-calendar")!}
          editor={editor}
          initial={deviceId}
        />
      )}
    </AccessEditor>
  );
  await mount(calendar(macBook), { desktopBridge: desktop.bridge });
  await wait("Off in macOS");
  await click("Turn on Calendar");
  expect(desktop.turnOnPermissions).toHaveBeenCalledWith({ permissions: ["calendars"] });

  await render(calendar(macMini), { desktopBridge: desktop.bridge });
  await wait(title);
  expect(turnOns()).toEqual([]);
});

it("turns a plugin on from its own row, beside the choice it keeps", async () => {
  start();
  vi.spyOn(here, "useHereId").mockReturnValue(macBook);
  const desktop = desktopWithPermissions({ calendars: "denied" });
  await mount(
    <AccessEditor client={client}>
      {(editor) => <DevicePluginRules editor={editor} device={air(editor.view)} />}
    </AccessEditor>,
    { desktopBridge: desktop.bridge },
  );
  await wait("Calendar");
  expect(turnOns()).toEqual(["Calendar"]);
  expect(row("Calendar").textContent).toContain("Off in macOS");
  expect(row("Calendar").querySelector("select")!.value).toBe("allow");
  await click("Turn on Calendar");
  expect(desktop.turnOnPermissions).toHaveBeenCalledWith({ permissions: ["calendars"] });
  await desktop.say({ calendars: "granted" });
  expect(turnOns()).toEqual([]);
  expect(row("Calendar").textContent).not.toContain("Off in macOS");
});
