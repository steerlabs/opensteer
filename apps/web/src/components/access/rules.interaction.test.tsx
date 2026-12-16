// @vitest-environment happy-dom
import { act, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import {
  accessCopy,
  accessRead,
  draftFromGrant,
  setupAccessDraft,
  previewAccessChange,
  type AccessView,
} from "@opensteer/client/access";
import { mockAccessResults } from "@opensteer/client/test-support";
import { MockHostClient, mockCoveringDevices } from "@opensteer/client/mock";
import type { OpensteerDesktopBridge } from "@opensteer/protocol/desktop";
import type { ThreadAccessMode } from "@opensteer/core";
import { commandRequestView, type RequestView } from "@opensteer/client/host";
import { CommandRequestPanel } from "../command-request-panel.js";
import { ShellContext } from "../app-shell.js";
import { AccessEditor, type Editor } from "./editor.js";
import { DeviceRules, ComputerRules, FileRules } from "./device.js";
import { AgentRules } from "./agent.js";
import { PluginRules, PluginRulesList } from "./plugins.js";
import { applySetupRules, MacSetup } from "./setup.js";
import { searchSettings } from "../settings/settings-search.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const { macBook, macMini } = mockCoveringDevices;
let root: Root;
let client: MockHostClient;
const bridge = {
  pickFolder: vi.fn(async () => ({ path: "/Users/Alex/Taxes" })),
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
async function mount(view: ReactNode) {
  const node = document.createElement("div");
  document.body.append(node);
  root = createRoot(node);
  await render(view);
}
async function render(view: ReactNode) {
  const shell = {
    hostClient: client,
    snapshot: client.getSnapshot(),
    desktopBridge: bridge,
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
it("keeps customization local on first Mac setup and confirms only the two available presets", async () => {
  start();
  const confirm = vi.fn();
  const save = vi.spyOn(client, "setAccess");
  await mount(
    <MacSetup
      bridge={bridge}
      mainId={macMini}
      mainName="Studio Mac"
      initialName="Studio Mac"
      notifications
      busy={false}
      error={null}
      progress={{ count: 2, index: 0 }}
      onConfirm={confirm}
    />,
  );
  await wait("Customize");
  expect(document.querySelectorAll('input[type="radio"]')).toHaveLength(2);
  await click("Customize");
  await click("Ask first");
  await click("Done");
  expect(confirm).not.toHaveBeenCalled();
  expect(save).not.toHaveBeenCalled();
  await click(accessCopy.setupConfirm(true, "Mac"));
  expect(confirm.mock.calls[0]?.[0].rules.devices[0].access).toBe("ask");
});
it("stops setup before enabling the device if any narrower rule fails", async () => {
  start();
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
  expect(save.mock.calls.map(([change]) => change)).toMatchObject([
    { kind: "device", access: "none", reset: true },
    { kind: "files" },
    { kind: "device", access: "ask" },
  ]);
  expect(air(await client.getAccess()).apps).toMatchObject({ rule: "ask", own: null });
});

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
