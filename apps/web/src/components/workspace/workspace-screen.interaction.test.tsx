// @vitest-environment happy-dom
import { act, useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  BrowserProfileIdSchema,
  createId,
  ThreadIdSchema,
  TriggerIdSchema,
  RequestIdSchema,
} from "@opensteer/core";
import type { HostClient } from "@opensteer/client/host";
import { mockConnectedAgents } from "@opensteer/client/mock";
import { voiceAccount, type VoiceControllerInput } from "@opensteer/client/voice";
import type { WorkspaceResult, WorkspaceTarget } from "@opensteer/protocol";
import { VoiceOpenResultSchema } from "@opensteer/protocol/voice";
import { composerText } from "../composer-editor.test-support.js";
import { useWorkspaceView } from "./workspace-view.js";
import {
  click,
  client,
  element,
  firstTaskId,
  goTo,
  history,
  mount,
  pageTab,
  resize,
  settle,
  typeInto,
  write,
} from "./workspace.interaction.test-support.js";

const runId = createId("run");
const stop = vi.fn(async () => {});
const mute = vi.fn();

// Exercise the actual controller, workspace binding and navigation, substituting the audio peer.
vi.mock("@opensteer/client/voice", async (load) => {
  const voice = await load<typeof import("@opensteer/client/voice")>();
  return {
    ...voice,
    VoiceController: class extends voice.VoiceController {
      constructor(input: VoiceControllerInput) {
        super({
          ...input,
          createProvider: () => ({
            open: async () => ({
              identity: { threadId: input.hostClient.getSnapshot().voiceThreadId!, runId },
              close: stop,
              setMuted: mute,
              say: async () => {},
              view: async () => {},
            }),
          }),
        });
      }
    },
  };
});

// The same customization an interface build can make to any page, without changing the shell.
vi.mock("../apps/apps-page.js", () => ({
  AppsPage() {
    const [details, setDetails] = useState(false);
    useWorkspaceView({
      screen: details ? "custom/details" : "custom/inbox",
      actions: {
        "custom/details": { label: "Open details", open: () => setDetails(true) },
        "custom/bad?submit": {
          label: "Invalid",
          open: () => {
            throw new Error("Unreachable");
          },
        },
      },
    });
    return <h2>{details ? "Details" : "Inbox"}</h2>;
  },
}));

beforeEach(() => {
  stop.mockClear();
  mute.mockClear();
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
});

async function start(from = "#app-sidebar") {
  await click(element(`${from} [aria-label="Talk to Opensteer"]`));
  await settle();
  expect(
    document.querySelector(".voice-island"),
    document.querySelector('.composer-notice[data-about="voice"]')?.textContent ?? "",
  ).not.toBeNull();
}

/** What an agent gets from this window, in a call or not. */
async function request(target?: WorkspaceTarget) {
  let reply!: Promise<WorkspaceResult>;
  await act(async () => {
    reply = client.askScreen(target);
  });
  await settle();
  return reply;
}

async function action(action: string) {
  const { view } = await request();
  expect(view?.actions).toContain(action);
  return request({ action, revision: view!.revision });
}

function visibleRows(rows: HTMLElement[]) {
  for (const [index, row] of rows.entries())
    vi.spyOn(row, "getBoundingClientRect").mockReturnValue(new DOMRect(0, index * 40, 100, 40));
  vi.spyOn(document, "elementFromPoint").mockImplementation(
    (_x, y) => rows[Math.floor(y / 40)] ?? null,
  );
}

it("reveals the drawer over a custom page, switches task lists and opens a visible task", async () => {
  await mount("/apps");
  await start();
  await resize(820);
  const page = (await request()).view!;
  expect(page.actions).toContain("custom/details");
  const drawer = await action("sidebar");
  expect(drawer).toMatchObject({
    status: "changed",
    view: { overlay: "sidebar", screen: "tasks-active" },
  });
  expect(drawer.view?.actions).not.toContain("custom/details");
  expect(await request({ action: "custom/details", revision: page.revision })).toMatchObject({
    status: "stale",
  });
  expect(await action("tasks-scheduled")).toMatchObject({
    status: "changed",
    view: { screen: "tasks-scheduled" },
  });
  const scheduled = element<HTMLElement>(".side-automation");
  visibleRows([scheduled]);
  expect((await request()).view?.visibleIds).toEqual([
    TriggerIdSchema.parse(scheduled.dataset.motionKey?.slice("automation:".length)),
  ]);
  expect((await action("tasks-done")).view?.screen).toBe("tasks-done");
  expect((await action("tasks-active")).view?.screen).toBe("tasks-active");
  expect((await action("back")).view?.actions).toContain("custom/details");
  await action("sidebar");
  const taskId = ThreadIdSchema.parse(firstTaskId());
  visibleRows([element(".side-task[data-thread-id]")]);
  expect((await request()).view?.visibleIds).toEqual([taskId]);
  expect(await request({ taskId })).toMatchObject({
    status: "changed",
    view: { screen: "task", taskId },
  });
  expect(element<HTMLElement>("#app-sidebar").inert).toBe(true);
});

it("opens Search from a collapsed sidebar and shows only actual results, without sharing the query", async () => {
  await mount("/");
  await start();
  const taskId = ThreadIdSchema.parse(firstTaskId());
  const title = client.getSnapshot().threads.find((thread) => thread.id === taskId)!.title!;
  expect((await action("hide-sidebar")).view?.actions).toContain("sidebar");
  expect(element<HTMLElement>("#app-sidebar").hidden).toBe(true);
  expect(await action("search")).toMatchObject({
    status: "changed",
    view: { screen: "search", overlay: "sidebar" },
  });
  const input = element<HTMLInputElement>("#sidebar-search");
  expect(document.activeElement).toBe(input);
  await typeInto(input, title);
  const result = element<HTMLElement>(".side-results .side-task");
  visibleRows([
    result,
    element(`.sidebar__lists .side-task[data-thread-id]:not([data-thread-id="${taskId}"])`),
  ]);
  const { view } = await request();
  expect(view?.visibleIds).toEqual([taskId]);
  expect(JSON.stringify(view)).not.toContain(title);
  expect(await request({ taskId })).toMatchObject({
    status: "changed",
    view: { screen: "task", taskId },
  });
  expect(document.querySelector("#sidebar-search")).toBeNull();
  await action("search");
  expect(element<HTMLInputElement>("#sidebar-search").value).toBe("");
  const tab = pageTab();
  await typeInto(element("#sidebar-search"), tab.title);
  visibleRows([element(`.side-results [data-voice-row="tab:${tab.key}"]`)]);
  expect((await request()).view?.visibleIds).toEqual([tab.key]);
  expect((await action("back")).view?.screen).toBe("task");
  expect(document.querySelector("#sidebar-search")).toBeNull();
});

it("starts in place, keeps a private draft across Settings and exposes call controls inside the dialog", async () => {
  await mount("/");
  const field = element<HTMLElement>("[data-composer-input]");
  await write(field, "Unsent words stay here");
  const before = history.at(-1);
  await start();
  expect(history.at(-1)).toEqual(before);
  const result = await request();
  expect(result).toMatchObject({ status: "observed", view: { screen: "home", draft: true } });
  expect(JSON.stringify(result)).not.toContain("Unsent words");
  expect(await action("settings/devices")).toMatchObject({
    status: "changed",
    view: { screen: "settings/devices", overlay: "settings" },
  });
  const controls = element<HTMLElement>(".dialog--large .voice-island");
  await click(controls.querySelector<HTMLButtonElement>('[aria-label="Mute microphone"]')!);
  expect(mute).toHaveBeenLastCalledWith(true);
  expect(await action("settings/general")).toMatchObject({
    status: "changed",
    view: { screen: "settings/general" },
  });
  expect(await action("close-settings")).toMatchObject({
    status: "changed",
    view: { screen: "home", draft: true },
  });
  expect(composerText(field)).toBe("Unsent words stay here");
  await click(element('.voice-island [aria-label="End"]'));
  expect(stop).toHaveBeenCalledOnce();
  expect(document.querySelector(".voice-island")).toBeNull();
});

it("starts from within Settings and ends there without changing what is open", async () => {
  await mount("/settings/general");
  const before = history.at(-1);
  await start(".dialog--large");
  expect(await request()).toMatchObject({
    status: "observed",
    view: { screen: "settings/general", overlay: "settings" },
  });
  await click(element('.dialog--large .voice-island [aria-label="End"]'));
  expect(history.at(-1)).toEqual(before);
  expect(stop).toHaveBeenCalledOnce();
});

it("offers the drivers that can carry audio on this computer in the call history picker", async () => {
  await mount((host) => {
    const snapshot = host.getSnapshot();
    vi.spyOn(host, "getSnapshot").mockReturnValue({
      ...snapshot,
      voiceThreadId: snapshot.threads.find((thread) => thread.purpose === "task")!.id,
      environments: snapshot.environments.map((env) => ({
        ...env,
        harnessDrivers: env.harnessDrivers.map((driver) => ({
          ...driver,
          voiceCalls: driver.driverKind === "claude",
        })),
      })),
    });
    return "/voice";
  });
  await click(element(".voice-start .exec-pill"));
  const tabs = [...document.querySelectorAll(".execution-menu__engine")];
  expect(tabs.map((tab) => tab.getAttribute("aria-label"))).toEqual(["Claude Code"]);
});

it("offers an explicit fresh start on the named account and keeps previous calls read-only", async () => {
  let previous!: string;
  let current!: string;
  let task!: string;
  let account!: NonNullable<ReturnType<typeof voiceAccount>>;
  await mount((host) => {
    const snapshot = host.getSnapshot();
    account = voiceAccount(snapshot)!;
    const [before, after, untouched] = snapshot.threads
      .filter((thread) => thread.purpose === "task")
      .slice(3);
    const old = {
      id: ThreadIdSchema.parse(before!.id),
      createdAt: before!.createdAt,
      removed: true,
    };
    const next = {
      id: ThreadIdSchema.parse(after!.id),
      createdAt: after!.createdAt,
      removed: false,
    };
    previous = old.id;
    current = next.id;
    task = untouched!.id;
    const initial: typeof snapshot = {
      ...snapshot,
      voiceThreadId: previous,
      personalSettings: {
        ...snapshot.personalSettings!,
        voiceThreadId: old.id,
        voiceHistories: [old],
      },
      threads: snapshot.threads.map((thread) =>
        thread.id === previous
          ? {
              ...thread,
              title: "Old calls",
              purpose: "voice",
              listed: false,
              environmentId: createId("environment"),
              accessMode: "full-access",
            }
          : thread.id === current
            ? { ...thread, title: "Current calls", purpose: "voice", listed: false }
            : thread,
      ),
    };
    const read = vi.spyOn(host, "getSnapshot").mockReturnValue(initial);
    const open = vi.fn<HostClient["rpc"]["voice.open"]>(async () => {
      read.mockReturnValue({
        ...initial,
        voiceThreadId: current,
        personalSettings: {
          ...initial.personalSettings!,
          voiceThreadId: next.id,
          voiceHistories: [next, old],
        },
      });
      // Deliver the Host notification that picks up the updated settings.
      host.setEnvironmentConnected(account.environmentId, true);
      return { ok: true, data: VoiceOpenResultSchema.parse({ threadId: next.id, ...account }) };
    });
    Object.defineProperty(host, "rpc", {
      value: new Proxy(host.rpc, {
        get: (rpc, key) => (key === "voice.open" ? open : Reflect.get(rpc, key)),
      }),
    });
    return "/apps";
  });
  const open = client.rpc["voice.open"];
  const { environments, harnesses } = client.getSnapshot();
  await click(element('#app-sidebar [aria-label="Talk to Opensteer"]'));
  expect(element(".pop-up--failed").textContent).toContain("removed");
  expect(history.at(-1)?.path).toBe("/apps");
  await click(element(".pop-up--failed .pop-up__action"));
  expect(history.at(-1)?.path).toBe("/voice");
  expect(document.querySelector(".pop-up--failed")).toBeNull();
  const recovery = element(".voice-recovery");
  expect(recovery.textContent).toContain(
    environments.find(({ id }) => id === account.environmentId)!.name,
  );
  expect(recovery.textContent).toContain(
    harnesses.find(({ id }) => id === account.harnessInstanceId)!.name,
  );
  expect(recovery.textContent).toContain("ask before commands");
  expect(document.querySelector(".voice-slot .exec-pill, [data-composer-input]")).toBeNull();
  expect(open).not.toHaveBeenCalled();
  await click(element(".voice-recovery button"));
  expect(open).toHaveBeenCalledExactlyOnceWith({
    ...account,
    accessMode: "approval-required",
    replaceThreadId: previous,
  });
  const picker = () => element<HTMLSelectElement>('[aria-label="Choose Voice history"]');
  expect(picker().value).toBe(current);
  const view = (await request()).view!;
  const [earlier, label] = Object.entries(view.actionLabels!)[0]!;
  expect(label).toBe(picker().options[1]!.textContent);
  expect(await action(earlier)).toMatchObject({
    status: "changed",
    view: { screen: "voice-history", taskId: null },
  });
  expect(picker().value).toBe(previous);
  expect((await request()).view?.actions).not.toContain(earlier);
  expect((await action("voice-history")).status).toBe("changed");
  expect(picker().value).toBe(current);
  await click(element('.voice-island [aria-label="End"]'));
  const choose = async (id: string) => {
    await act(async () => {
      picker().value = id;
      picker().dispatchEvent(new Event("change", { bubbles: true }));
    });
    await settle();
  };
  await choose(previous);
  expect(history.at(-1)).toMatchObject({ path: "/voice", search: `?history=${previous}` });
  expect(element(".conv-header").textContent).toContain("Old calls");
  // The bar has its own Find and calls are no task: a name that opens nothing is no button.
  expect(document.querySelector(".conv-header .conv-header__menu")).toBeNull();
  expect(element(".voice-history").textContent).toContain("Read only");
  expect(document.querySelector(".voice-start, [data-composer-input], .exec-pill")).toBeNull();
  await choose(current);
  expect(history.at(-1)).toMatchObject({ path: "/voice", search: "" });
  expect(element(".voice-start .exec-pill")).toBeDefined();
  await act(async () => goTo!(`/voice?history=${task}`));
  expect(picker().value).toBe(current);
  await act(async () => goTo!(`/tasks/${previous}`));
  expect(element(".voice-history").textContent).toContain("Read only");
  expect(document.querySelector(".voice-start, [data-composer-input], .exec-pill")).toBeNull();
  expect(open).toHaveBeenCalledOnce();
});

it.each(["offline", "removed", "linux"])(
  "explains the current Voice computer without substituting another one (%s)",
  async (state) => {
    const removed = state === "removed";
    await mount((host) => {
      const snapshot = host.getSnapshot();
      const thread = snapshot.threads.find((thread) => thread.purpose === "task")!;
      const id = ThreadIdSchema.parse(thread.id);
      vi.spyOn(host, "getSnapshot").mockReturnValue({
        ...snapshot,
        voiceThreadId: id,
        environments: snapshot.environments.map((env) => ({
          ...env,
          connected: false,
          status: "disconnected",
          ...(state === "linux" && env.id === thread.environmentId
            ? { kind: "local" as const, managedWorkspace: true as const }
            : {}),
        })),
        personalSettings: {
          ...snapshot.personalSettings!,
          voiceThreadId: id,
          voiceHistories: [{ id, createdAt: thread.createdAt, removed }],
        },
      });
      return "/voice";
    });
    expect(document.querySelector(".voice-recovery button, [data-composer-input]")).toBeNull();
    expect(element(".voice-slot").textContent?.includes("Start Linux")).toBe(state === "linux");
    if (removed) {
      expect(element(".voice-recovery").textContent).toContain("Connect a computer");
      expect(document.querySelector(".voice-start .exec-pill")).toBeNull();
    } else {
      expect(document.querySelector(".voice-recovery")).toBeNull();
      expect(element<HTMLButtonElement>(".voice-start__talk").disabled).toBe(true);
    }
  },
);

it("observes a real automation detail and uses the same workspace to open a task with a tab", async () => {
  await mount("/automations");
  await start();
  const automation = element<HTMLAnchorElement>("[data-automation-id]");
  const automationId = TriggerIdSchema.parse(automation.dataset.automationId);
  const resolve = vi.spyOn(client.references, "resolve").mockResolvedValueOnce({
    status: "available",
    kind: "automation",
    id: automationId,
    title: "My automation",
  });
  expect(await request({ referenceId: automationId })).toMatchObject({
    status: "changed",
    view: { screen: "automation", focusedId: automation.dataset.automationId },
  });
  expect(resolve).toHaveBeenCalledWith(automationId, { refresh: true });
  const task = client.getSnapshot().threads.find((thread) => thread.purpose === "task")!;
  expect(await request({ taskId: ThreadIdSchema.parse(task.id) })).toMatchObject({
    status: "changed",
    view: { screen: "task", taskId: task.id },
  });
  const tab = pageTab();
  expect(await request({ tabId: tab.destination.tabId })).toMatchObject({
    status: "changed",
    view: { taskId: task.id, tabId: tab.key },
  });
  expect(await action("settings/general")).toMatchObject({
    status: "changed",
    view: { taskId: task.id, tabId: tab.key, screen: "settings/general" },
  });
  expect(await action("close-settings")).toMatchObject({
    status: "changed",
    view: { taskId: task.id, tabId: tab.key },
  });
});

it("shows a connected agent through the same agent view the sidebar opens", async () => {
  const { connections } = mockConnectedAgents("seeded");
  const agent = connections![0]!;
  await mount("/", { mock: { connections } });
  await start();
  expect(await request({ referenceId: agent.id })).toMatchObject({
    status: "changed",
    view: { screen: "agent", focusedId: agent.id },
  });
  expect(history.at(-1)?.path).toBe(`/agents/${agent.id}`);
  expect(document.querySelector(".agent-view")).not.toBeNull();
});

it("offers a custom page's local navigation only while that exact page is in front", async () => {
  await mount("/apps");
  await start();
  const first = (await request()).view!;
  expect(first.screen).toBe("custom/inbox");
  expect(first.actionLabels).toEqual({ "custom/details": "Open details" });
  expect(await action("custom/details")).toMatchObject({
    status: "changed",
    view: { screen: "custom/details" },
  });
  expect(document.body.textContent).toContain("Details");
  await action("settings");
  expect((await request()).view!.actions).not.toContain("custom/details");
  expect(await request({ action: "custom/details", revision: first.revision })).toMatchObject({
    status: "stale",
  });
  await action("close-settings");
  expect((await request()).view!.screen).toBe("custom/details");
  await act(async () => goTo!("/"));
  expect((await request()).view!.actions).not.toContain("custom/details");
});

it("refuses unavailable or forged actions, and acts in a window behind another", async () => {
  await mount("/automations");
  await start();
  const { revision } = (await request()).view!;
  expect(await request({ action: "custom/approve", revision })).toMatchObject({
    status: "unavailable",
  });
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  document.dispatchEvent(new Event("visibilitychange"));
  expect(await request({ action: "home", revision })).toMatchObject({
    status: "changed",
    view: { screen: "home" },
  });
  expect(history.at(-1)?.path).toBe("/");
});

describe("what an agent shows, with no call", () => {
  const tasks = () =>
    client.getSnapshot().threads.filter((thread) => thread.purpose === "task" && thread.listed);
  const openTask = (index = 0) => ThreadIdSchema.parse(tasks()[index]!.id);

  it("opens a tab beside whatever task is there and leaves the message being typed alone", async () => {
    await mount(
      (host) => `/tasks/${host.getSnapshot().threads.find((t) => t.purpose === "task")!.id}`,
    );
    const path = history.at(-1)!.path;
    const composer = element<HTMLElement>("[data-composer-input]");
    await write(composer, "half a thought");
    composer.focus();
    const tab = pageTab();
    expect(await request({ tabId: tab.destination.tabId })).toMatchObject({
      status: "changed",
      view: { taskId: path.split("/").at(-1), tabId: tab.key },
    });
    expect(history.at(-1)!.path).toBe(path);
    expect(new URLSearchParams(history.at(-1)!.search).get("tab")).toBe(tab.key);
    expect(document.activeElement).toBe(composer);
    expect(composerText(composer)).toBe("half a thought");
    // An agent is told that something is being written, never what.
    await vi.waitFor(async () => expect((await request()).view).toMatchObject({ draft: true }));
    expect(JSON.stringify(await request())).not.toContain("half a thought");
    expect(await request({ tabId: tab.destination.tabId })).toMatchObject({
      status: "already-visible",
    });
  });

  it.each(["window", "phone", "plugin"] as const)("opens a %s tab", async (kind) => {
    await mount("/");
    const tab = [...client.getSnapshot().tabs.rows.values()].find(
      (row) => row.kind === kind && row.state !== "unavailable",
    )!;
    expect(await request({ tabId: tab.tabId })).toMatchObject({
      status: "changed",
      view: { tabId: tab.tabId },
    });
  });

  it("takes the place of another tab, an empty new tab, and Settings over the workspace", async () => {
    await mount("/");
    const [first, second] = [...client.getSnapshot().tabs.rows.values()].filter(
      (row) => row.kind === "page" && row.state !== "unavailable",
    );
    await request({ tabId: first!.tabId });
    expect(await request({ tabId: second!.tabId })).toMatchObject({
      status: "changed",
      view: { tabId: second!.tabId },
    });
    expect(client.getSnapshot().tabs.get(first!.tabId)).toBeDefined();
    await action("new-tab");
    element<HTMLInputElement>(".browser-stage input, [role=combobox]").focus();
    expect(await request({ tabId: first!.tabId })).toMatchObject({ status: "changed" });
    await act(async () => goTo!("/settings/general"));
    expect(await request({ tabId: second!.tabId })).toMatchObject({
      status: "changed",
      view: { tabId: second!.tabId },
    });
    expect((await request()).view?.overlay).toBeUndefined();
  });

  it("never takes an address the person is typing, and says something is being written", async () => {
    await mount("/");
    await action("new-tab");
    const address = element<HTMLInputElement>(".browser-stage input, [role=combobox]");
    address.focus();
    await typeInto(address, "exam");
    const before = history.length;
    const tabId = pageTab().destination.tabId;
    for (const target of [{ tabId }, { taskId: openTask() }])
      expect(await request(target)).toMatchObject({
        status: "unavailable",
        view: { screen: "new-tab", draft: true, tabId: null },
      });
    expect(history).toHaveLength(before);
    expect(address.isConnected).toBe(true);
    expect(address.value).toBe("exam");
    expect(document.activeElement).toBe(address);
    for (const name of ["hide-tab", "home"]) {
      const { revision } = (await request()).view!;
      expect(await request({ action: name, revision })).toMatchObject({ status: "unavailable" });
    }
    expect(address.value).toBe("exam");
    // Once they are done with it, the same show lands.
    address.blur();
    expect(await request({ tabId })).toMatchObject({ status: "changed", view: { tabId } });
  });

  it("opens a task and keeps the tab beside it, even one no list here holds", async () => {
    await mount(
      (host) => `/tasks/${host.getSnapshot().threads.find((t) => t.purpose === "task")!.id}`,
    );
    const tab = pageTab();
    await request({ tabId: tab.destination.tabId });
    const taskId = openTask(1);
    expect(await request({ taskId })).toMatchObject({
      status: "changed",
      view: { taskId, tabId: tab.key },
    });
    expect(await request({ taskId })).toMatchObject({ status: "already-visible" });
    // On its way there is not there yet: nothing is claimed until the task is drawn.
    const unlisted = ThreadIdSchema.parse(createId("thread"));
    const reply = client.askScreen({ taskId: unlisted });
    await vi.waitFor(() => expect(history.at(-1)!.path).toBe(`/tasks/${unlisted}`));
    expect((await reply).status).toBe("sent-unconfirmed");
  });

  it("goes where a call is told to, with a message left in the composer", async () => {
    await mount(
      (host) => `/tasks/${host.getSnapshot().threads.find((t) => t.purpose === "task")!.id}`,
    );
    await start();
    const composer = element<HTMLElement>("[data-composer-input]");
    await write(composer, "half a thought");
    composer.focus();
    expect(await request({ taskId: openTask(1) })).toMatchObject({ status: "changed" });
    expect(await action("home")).toMatchObject({ status: "changed", view: { screen: "home" } });
  });

  it("leaves the keyboard alone for a blank page, which takes it when the person goes there", async () => {
    await mount("/");
    const blank = await act(async () =>
      client.openTab({
        kind: "page",
        url: "about:blank",
        profileId: BrowserProfileIdSchema.parse(client.getSnapshot().browserProfiles[0]!.id),
      }),
    );
    const other = pageTab().destination.tabId;
    await request({ tabId: other });
    const composer = element<HTMLElement>("[data-composer-input]");
    composer.focus();
    expect(await request({ tabId: blank.tabId })).toMatchObject({ status: "changed" });
    await settle();
    expect(document.activeElement).toBe(composer);
    await request({ tabId: other });
    // The same tab, from the person's own list, with the keyboard still in the composer.
    composer.focus();
    await click(element(`[data-place-key="${blank.tabId}"] .side-tab__main`));
    await vi.waitFor(() =>
      expect(document.activeElement?.getAttribute("aria-label")).toBe("Search or enter address"),
    );
  });

  it("is not held off by an address only clicked into, or by a switch", async () => {
    await mount("/");
    const [first, second] = [...client.getSnapshot().tabs.rows.values()].filter(
      (row) => row.kind === "page" && row.state !== "unavailable",
    );
    await request({ tabId: first!.tabId });
    const address = element<HTMLInputElement>('.browser-address input:not([type="checkbox"])');
    address.focus();
    expect(document.activeElement).toBe(address);
    expect(address.value).not.toBe("");
    expect(await request({ tabId: second!.tabId })).toMatchObject({ status: "changed" });
    const toggle = document.createElement("input");
    toggle.type = "checkbox";
    document.body.append(toggle);
    toggle.focus();
    expect(toggle.value).toBe("on");
    expect(await request({ tabId: first!.tabId })).toMatchObject({ status: "changed" });
    toggle.remove();
  });

  it("never swaps the task under a message being typed, whose rest would go to another", async () => {
    await mount(
      (host) => `/tasks/${host.getSnapshot().threads.find((t) => t.purpose === "task")!.id}`,
    );
    const path = history.at(-1)!.path;
    const composer = element<HTMLElement>("[data-composer-input]");
    await write(composer, "half a thought");
    composer.focus();
    expect(await request({ taskId: openTask(1) })).toMatchObject({ status: "unavailable" });
    for (const name of ["home", "automations", "settings", "new-tab"]) {
      const { view } = await request();
      expect(view!.actions).toContain(name);
      expect(await request({ action: name, revision: view!.revision })).toMatchObject({
        status: "unavailable",
      });
    }
    expect(history.at(-1)!.path).toBe(path);
    expect(document.activeElement).toBe(composer);
    // A tab opens beside it, but over it where there is no room for two.
    const { tabId } = pageTab().destination;
    await resize(600);
    composer.focus();
    expect(await request({ tabId })).toMatchObject({ status: "unavailable" });
    await resize(1280);
    composer.focus();
    expect(await request({ tabId })).toMatchObject({ status: "changed" });
    // Looked away from, the message is a draft like any other.
    composer.blur();
    expect(await request({ taskId: openTask(1) })).toMatchObject({ status: "changed" });
  });

  it("works in a window the person cannot see, and says a dialog is in the way", async () => {
    await mount("/");
    const tab = pageTab();
    const dialog = document.createElement("div");
    dialog.setAttribute("aria-modal", "true");
    document.body.append(dialog);
    const before = history.length;
    expect(await request({ tabId: tab.destination.tabId })).toMatchObject({
      status: "unavailable",
      view: { overlay: "dialog", tabId: null },
    });
    expect(history).toHaveLength(before);
    dialog.remove();
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    expect(await request({ tabId: tab.destination.tabId })).toMatchObject({
      status: "changed",
      view: { tabId: tab.key },
    });
  });

  it("shows nothing for a tab that is gone or unavailable", async () => {
    await mount("/");
    const before = history.length;
    const unavailable = [...client.getSnapshot().tabs.rows.values()].find(
      (row) => row.state === "unavailable",
    )!;
    for (const tabId of [unavailable.tabId, createId("tab")])
      expect(await request({ tabId })).toMatchObject({ status: "unavailable" });
    expect(history).toHaveLength(before);
  });
});

it("carries the actual ordering of visible rows without their titles", async () => {
  await mount("/automations");
  await start();
  const rows = [...document.querySelectorAll<HTMLElement>("[data-automation-id]")];
  expect(rows.length).toBeGreaterThan(1);
  visibleRows(rows);
  rows[0]!.setAttribute("inert", "");
  const { view } = await request();
  expect(view!.visibleIds).toEqual(
    rows
      .slice(1)
      .filter((row) => row.getBoundingClientRect().top < window.innerHeight)
      .slice(0, 32)
      .map((row) => row.dataset.automationId),
  );
  expect(JSON.stringify(view)).not.toContain(rows[1]!.textContent!.slice(0, 12));
});
it("can still see the reordered sidebar beside an open task, but not through a settings dialog", async () => {
  await mount("/");
  await start();
  const current = client.getSnapshot().threads.find((thread) => thread.purpose === "task")!;
  expect(await request({ taskId: ThreadIdSchema.parse(current.id) })).toMatchObject({
    status: "changed",
    view: { screen: "task", taskId: current.id },
  });
  const rows = [...document.querySelectorAll<HTMLElement>("#app-sidebar [data-thread-id]")]
    .slice(0, 2)
    .reverse();
  expect(rows).toHaveLength(2);
  visibleRows(rows);
  const ids = rows.map((row) => row.dataset.threadId);
  expect((await request()).view?.visibleIds).toEqual(ids);
  const settings = await action("settings/general");
  expect(settings.view?.visibleIds).toEqual([]);
  expect((await action("close-settings")).view?.visibleIds).toEqual(ids);
});

function pendingChoice() {
  return client
    .getSnapshot()
    .waitingRequests.find(
      ({ request }) =>
        request.presentation.kind === "choice" && request.originatingThreadId !== null,
    )!.request;
}

it("navigates to a pending request without answering it or running other controls", async () => {
  await mount("/automations");
  await start();
  const ask = pendingChoice();
  const target = { referenceId: RequestIdSchema.parse(ask.id) };
  const reply = await request(target);
  expect(reply).toMatchObject({
    status: "changed",
    view: { screen: "request", focusedId: ask.id },
  });
  const panel = element(`.request-card fieldset[data-request-id="${ask.id}"]`);
  expect(document.activeElement === panel).toBe(true);
  expect((await request(target)).status).toBe("already-visible");
  expect(client.getSnapshot().waitingRequests.some(({ request }) => request.id === ask.id)).toBe(
    true,
  );
});

it("does not confirm the task as the request when the question is gone on arrival", async () => {
  await mount("/automations");
  const ask = pendingChoice();
  vi.spyOn(client, "readRequest").mockResolvedValueOnce(null);
  const reply = await request({ referenceId: RequestIdSchema.parse(ask.id) });
  expect(reply).toMatchObject({
    status: "sent-unconfirmed",
    view: { screen: "dialog", taskId: ask.originatingThreadId },
  });
  expect(document.querySelector(".ref-unavailable")).not.toBeNull();
});

it("respects a newer keyboard choice while reading a linked request", async () => {
  await mount("/automations");
  const ask = pendingChoice();
  const tab = element<HTMLElement>(".side-tab__main");
  const read = client.readRequest.bind(client);
  vi.spyOn(client, "readRequest").mockImplementationOnce(async (...args) => {
    tab.focus();
    return read(...args);
  });
  const reply = await request({ referenceId: RequestIdSchema.parse(ask.id) });
  expect(document.activeElement === tab).toBe(true);
  expect(reply.status).toBe("sent-unconfirmed");
});

it("Back stays inside the app, with no navigation out from the first history entry", async () => {
  await mount("/automations");
  await start();
  const before = window.history.state;
  expect((await request()).view!.actions).not.toContain("back");
  try {
    await action("apps");
    window.history.replaceState({ idx: 1 }, "");
    expect(await action("back")).toMatchObject({
      status: "changed",
      view: { screen: "automations" },
    });
  } finally {
    window.history.replaceState(before, "");
  }
});
