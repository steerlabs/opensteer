// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  previewAccessChange,
  setupAccessDraft,
  type AccessChange,
  type AccessView,
  type InstalledAppPage,
} from "@opensteer/client/access";
import { mockCoveringDevices } from "@opensteer/client/mock";
import type { DevicePlatform } from "@opensteer/core";
import { localSession } from "../use-action.js";
import { AccessPanel, type AppSource } from "./access-panel.js";
import {
  accessSummary,
  appChoice,
  fileChoices,
  otherApps,
  presetChoices,
} from "./access-panel-model.js";
import { useAccessDraft } from "./setup.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const { macBook } = mockCoveringDevices;
let root: Root | null = null;

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.replaceChildren();
});

function draft(platform: DevicePlatform = "macos", main = false) {
  return setupAccessDraft({ deviceId: macBook, main, platform, name: "Studio" });
}
function device(view: AccessView) {
  return view.devices[0]!;
}
function applied(view: AccessView, ...changes: AccessChange[]) {
  return changes.reduce(previewAccessChange, view);
}
const keynote = {
  platform: "macos",
  bundleId: "com.apple.iWork.Keynote",
  displayName: "Keynote",
  teamId: null,
} as const;

describe("what the panel offers, read from the real rules", () => {
  it("turns Other apps Off into selected, never refused, and follows the preset where it can", () => {
    const other = otherApps(device(draft()))!;
    expect(other.options).toEqual(["allow", "ask", "refuse"]);
    expect(other.changes("refuse")).toMatchObject([{ kind: "apps", rule: "selected" }]);
    expect(other.changes("allow")).toMatchObject([{ kind: "apps", rule: null }]);
    expect(other.changes("ask")).toMatchObject([{ kind: "apps", rule: "ask" }]);
  });

  it("never offers to allow every app where apps share the person's pointer", () => {
    for (const platform of ["windows", "linux"] as const) {
      const target = device(draft(platform));
      const other = otherApps(target)!;
      expect(other.options).toEqual(["ask", "refuse"]);
      expect(other.value).toBe("ask");
      expect(other.changes("ask")).toMatchObject([{ rule: null }]);
      expect(presetChoices(target)[0]?.note).toBe("Asks only before using an app");
    }
  });

  it("opens a refused rule to selected before letting one app in", () => {
    const refused = applied(draft(), { kind: "apps", deviceId: macBook, rule: "refuse" });
    const changes = appChoice(device(refused), keynote).changes("allow");
    expect(changes).toMatchObject([
      { kind: "apps", rule: "selected" },
      { kind: "app", rule: "allow" },
    ]);
    const after = device(applied(refused, ...changes));
    expect(appChoice(after, keynote).value).toBe("allow");
    expect(otherApps(after)?.value).toBe("refuse");
  });

  it("keeps other apps Off when letting one in under a refused rule, whatever they had before", () => {
    const slack = { ...keynote, bundleId: "com.tinyspeck.slackmacgap", displayName: "Slack" };
    const notes = { ...keynote, bundleId: "com.apple.Notes", displayName: "Notes" };
    // Slack was allowed and Notes asked before every app was turned Off.
    const refused = applied(
      draft(),
      { kind: "app", deviceId: macBook, app: slack, rule: "allow" },
      { kind: "app", deviceId: macBook, app: notes, rule: "ask" },
      { kind: "apps", deviceId: macBook, rule: "refuse" },
    );
    expect(appChoice(device(refused), slack).value).toBe("refuse");
    const changes = appChoice(device(refused), keynote).changes("allow");
    expect(changes).toMatchObject([
      { kind: "apps", rule: "selected" },
      { kind: "app", app: { displayName: "Slack" }, rule: null },
      { kind: "app", app: { displayName: "Notes" }, rule: null },
      { kind: "app", app: { displayName: "Keynote" }, rule: "allow" },
    ]);
    const after = device(applied(refused, ...changes));
    expect(appChoice(after, keynote).value).toBe("allow");
    expect(appChoice(after, slack).value).toBe("refuse");
    expect(appChoice(after, notes).value).toBe("refuse");
  });

  it("keeps apps Off that a refused rule overruled when Other apps opens again", () => {
    const slack = { ...keynote, bundleId: "com.tinyspeck.slackmacgap", displayName: "Slack" };
    // Slack was allowed before every app was turned Off.
    const refused = applied(
      draft(),
      { kind: "app", deviceId: macBook, app: slack, rule: "allow" },
      { kind: "apps", deviceId: macBook, rule: "refuse" },
    );
    for (const next of ["ask", "allow"] as const) {
      const changes = otherApps(device(refused))!.changes(next);
      expect(changes).toMatchObject([
        { kind: "apps" },
        { kind: "app", app: { displayName: "Slack" }, rule: null },
      ]);
      const after = device(applied(refused, ...changes));
      expect(otherApps(after)?.value).toBe(next);
      // Slack follows Other apps now, as every app without a choice of its own does.
      expect(appChoice(after, slack).value).toBe(next);
      expect(appChoice(after, keynote).value).toBe(next);
    }
  });

  it("shows Custom only once something differs, and a preset resets it", () => {
    const start = device(draft());
    expect(presetChoices(start).map((c) => c.value)).toEqual(["allow", "ask", "none"]);
    expect(presetChoices(start).find((c) => c.checked)?.value).toBe("allow");
    const changed = applied(draft(), ...otherApps(start)!.changes("refuse"));
    expect(accessSummary(device(changed))).toBe("Custom");
    const choices = presetChoices(device(changed));
    expect(choices.at(-1)).toMatchObject({ value: "custom", checked: true, change: null });
    const ask = choices.find((c) => c.value === "ask")!;
    expect(ask.change).toMatchObject({ kind: "device", access: "ask", reset: true });
    const reset = device(applied(changed, ask.change!));
    expect(reset).toMatchObject({ access: "ask", changed: 0 });
    expect(accessSummary(reset)).toBe("Ask first");
  });

  it("keeps files always on where tasks run, and No access off the list there", () => {
    const main = device(draft("macos", true));
    expect(presetChoices(main).map((c) => c.value)).toEqual(["allow", "ask"]);
    expect(fileChoices(main)).toBeNull();
  });

  it("offers files as four rules, with commands only beside all files", () => {
    const files = fileChoices(device(draft()))!;
    expect(files.options.map((o) => o.label)).toEqual([
      "All files and commands",
      "Ask first",
      "Only these folders",
      "No access",
    ]);
    expect(files.options.find((o) => o.value === "selected")?.note).toBe("Commands stay off");
  });
});

function Harness({
  apps,
  initial,
  pickFolder,
}: {
  readonly apps: AppSource | null;
  readonly initial: AccessView;
  readonly pickFolder: () => Promise<string | null>;
}) {
  const [view, change] = useAccessDraft(initial);
  const target = device(view);
  return (
    <>
      <output data-testid="summary">{accessSummary(target)}</output>
      <AccessPanel apps={apps} device={target} onChange={change} pickFolder={pickFolder} />
    </>
  );
}

function appsOf(count: number): InstalledAppPage["apps"] {
  return Array.from({ length: count }, (_, i) => ({
    identity: {
      platform: "macos" as const,
      bundleId: `com.example.app${i}`,
      displayName: `App ${String(i + 1).padStart(3, "0")}`,
      teamId: null,
    },
    running: false,
  }));
}

function source(all = appsOf(150)): AppSource & { read: ReturnType<typeof vi.fn> } {
  return {
    session: localSession,
    read: vi.fn(async (query: string, offset: number): Promise<InstalledAppPage> => {
      const found = all.filter((app) =>
        app.identity.displayName.toLowerCase().includes(query.toLowerCase()),
      );
      return { apps: found.slice(offset, offset + 100), total: found.length };
    }),
  };
}

async function mount(
  initial: AccessView,
  apps: AppSource | null = source(),
  pickFolder = vi.fn(async () => "/Users/Alex/Taxes" as string | null),
) {
  const node = document.createElement("div");
  document.body.append(node);
  root = createRoot(node);
  await act(async () =>
    root!.render(<Harness apps={apps} initial={initial} pickFolder={pickFolder} />),
  );
  return { apps, pickFolder };
}
function text() {
  return document.body.textContent ?? "";
}
async function wait(expected: string) {
  await act(async () => {
    await vi.waitFor(() => expect(text()).toContain(expected), { interval: 10 });
  });
}
function radio(label: string, scope: ParentNode = document) {
  const input = [...scope.querySelectorAll<HTMLInputElement>('input[type="radio"]')].find((el) =>
    el.closest("label")?.textContent?.startsWith(label),
  );
  if (!input) throw new Error(`Missing radio ${label} in ${text()}`);
  return input;
}
function button(label: string) {
  const found = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
    (el) => el.textContent === label || el.getAttribute("aria-label") === label,
  );
  if (!found) throw new Error(`Missing button ${label} in ${text()}`);
  return found;
}
function select(label: string) {
  const found = document.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`);
  if (!found) throw new Error(`Missing select ${label} in ${text()}`);
  return found;
}
async function choose(label: string, value: string) {
  const el = select(label);
  await act(async () => {
    el.value = value;
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
}
function summary() {
  return document.querySelector('[data-testid="summary"]')?.textContent;
}

describe("the panel", () => {
  it("picks a preset with a native radio, and shows Custom once an app is set", async () => {
    await mount(draft());
    await wait("App 001");
    expect(radio("Full access").checked).toBe(true);
    expect(text()).toContain("Recommended");
    expect(text()).not.toContain("Custom");
    await act(async () => radio("Ask first").click());
    expect(summary()).toBe("Ask first");
    expect(radio("Ask first").checked).toBe(true);
    await choose("App 001", "refuse");
    expect(summary()).toBe("Custom");
    expect(radio("Custom").checked).toBe(true);
    expect(select("App 001").value).toBe("refuse");
    expect(document.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toContain(
      "changed",
    );
    await act(async () => radio("Full access").click());
    expect(summary()).toBe("Full access");
    expect(text()).not.toContain("Custom");
    expect(select("App 001").value).toBe("allow");
  });

  it("moves between Apps and Files with the arrow keys, as tabs do", async () => {
    await mount(draft());
    const apps = document.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')!;
    expect(apps.textContent).toBe("Apps");
    await act(async () => {
      apps.focus();
      apps.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    const files = document.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')!;
    expect(files.textContent).not.toBe("Apps");
    expect(document.activeElement).toBe(files);
    expect(files.getAttribute("tabindex")).toBe("0");
    expect(apps.getAttribute("tabindex")).toBe("-1");
    const pane = document.getElementById(files.getAttribute("aria-controls")!)!;
    expect(pane.hidden).toBe(false);
    expect(pane.textContent).toContain("All files and commands");
  });

  it("searches and pages through apps as the listing returns them", async () => {
    const { apps } = await mount(draft());
    await wait("1–100 of 150");
    await act(async () => button("Next").click());
    await wait("101–150 of 150");
    expect(apps!.read).toHaveBeenLastCalledWith("", 100, expect.anything());
    expect(button("Next").disabled).toBe(true);
    const search = document.querySelector<HTMLInputElement>('input[type="search"]')!;
    // The search waits for typing to settle before it asks.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      // React reads a controlled input's value through its tracker; set it the way typing does.
      await act(async () => {
        const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
        set.call(search, "App 149");
        search.dispatchEvent(new Event("input", { bubbles: true }));
      });
      expect(apps!.read).not.toHaveBeenCalledWith("App 149", 0, expect.anything());
      await act(async () => vi.advanceTimersByTime(300));
    } finally {
      vi.useRealTimers();
    }
    await wait("App 149");
    expect(document.querySelectorAll(".access-rows li")).toHaveLength(1);
    expect(apps!.read).toHaveBeenLastCalledWith("App 149", 0, expect.anything());
    expect(text()).not.toContain("of 150");
  });

  it("shows every app set on its own before a preset replaces it, listed or not", async () => {
    const messages = { ...keynote, bundleId: "com.apple.MobileSMS", displayName: "Messages" };
    const blocked = applied(draft(), {
      kind: "app",
      deviceId: macBook,
      app: messages,
      rule: "refuse",
    });
    // Not installed: the listing has other apps only.
    const { apps } = await mount(blocked);
    await wait("App 001");
    const rows = () =>
      [...document.querySelectorAll(".access-row__name")].map((name) => name.textContent);
    expect(rows().slice(0, 2)).toEqual(["Messages", "App 001"]);
    expect(text()).toContain("1–100 of 150");
    expect(select("Messages").value).toBe("refuse");
    // One the listing has on a later page shows here too, once it is set.
    await act(async () => button("Next").click());
    await wait("App 150");
    expect(rows()).not.toContain("Messages");
    await choose("App 150", "ask");
    await act(async () => button("Previous").click());
    await wait("App 001");
    expect(rows().slice(0, 3)).toEqual(["App 150", "Messages", "App 001"]);
    // The preset shows what became of them.
    await act(async () => radio("Full access").click());
    expect(select("Messages").value).toBe("allow");
    expect(select("App 150").value).toBe("allow");
    act(() => root?.unmount());
    document.body.replaceChildren();

    // One set here keeps its place; set when the panel opened, it comes first.
    await mount(draft(), apps);
    await wait("App 003");
    await choose("App 003", "refuse");
    expect(rows().slice(0, 3)).toEqual(["App 001", "App 002", "App 003"]);
    act(() => root?.unmount());
    document.body.replaceChildren();
    const [, , third] = appsOf(3);
    await mount(
      applied(draft(), {
        kind: "app",
        deviceId: macBook,
        app: third!.identity,
        rule: "refuse",
      }),
      apps,
    );
    await wait("App 002");
    expect(rows().slice(0, 4)).toEqual(["App 003", "App 001", "App 002", "App 004"]);
    act(() => root?.unmount());
    document.body.replaceChildren();

    // Nor does it matter when the apps can't be listed.
    const read = vi.fn(async () => {
      throw new Error("No answer");
    });
    await mount(blocked, { session: localSession, read });
    await wait("Couldn't load apps.");
    expect(select("Messages").value).toBe("refuse");
    await act(async () => radio("Full access").click());
    expect(select("Messages").value).toBe("allow");
  });

  it("shows a blocked app another developer has since signed with no access, once and first", async () => {
    const [app1, app2, app3] = appsOf(3);
    const saved = { ...app3!.identity, teamId: "ABCDE12345" };
    const resigned = { ...app3!, identity: { ...app3!.identity, teamId: "VWXYZ67890" } };
    await mount(
      applied(draft(), { kind: "app", deviceId: macBook, app: saved, rule: "refuse" }),
      source([app1!, app2!, resigned]),
    );
    await wait("App 001");
    expect(
      [...document.querySelectorAll(".access-row__name")].map((name) => name.textContent),
    ).toEqual(["App 003", "App 001", "App 002", "Other apps"]);
    expect(select("App 003").value).toBe("refuse");
    expect(select("App 003").selectedOptions[0]?.textContent).toBe("No access");
  });

  it("lets tasks run here only beside all files and commands, and keeps that choice", async () => {
    await mount(draft());
    await act(async () => button("Files and commands").click());
    const tasks = () => document.querySelector<HTMLInputElement>('input[role="switch"]');
    expect(tasks()?.closest("label")?.textContent).toBe("Run tasks here");
    expect(tasks()?.checked).toBe(true);
    await act(async () => tasks()!.click());
    expect(tasks()?.checked).toBe(false);
    for (const rule of ["Only these folders", "No access"]) {
      await act(async () => radio(rule, document.querySelector(".access-files")!).click());
      expect(tasks()).toBeNull();
    }
    await act(async () => radio("All files and commands").click());
    expect(tasks()?.checked).toBe(false);
  });

  it("adds a folder read only with the picker, lets it change, and refuses one inside it", async () => {
    const pickFolder = vi.fn(async () => "/Users/Alex/Taxes" as string | null);
    await mount(draft(), null, pickFolder);
    await act(async () => button("Files and commands").click());
    await act(async () => radio("Only these folders").click());
    expect(text()).toContain("Commands stay off");
    await act(async () => button("Add a folder").click());
    await wait("/Users/Alex/Taxes");
    expect(select("Taxes").value).toBe("read");
    await choose("Taxes", "read-write");
    expect(select("Taxes").value).toBe("read-write");
    pickFolder.mockResolvedValueOnce("/Users/Alex/Taxes/2025");
    await act(async () => button("Add a folder").click());
    await act(async () => {
      await vi.waitFor(() => expect(document.querySelector('[role="alert"]')).not.toBeNull());
    });
    expect(document.querySelectorAll(".access-folders li")).toHaveLength(1);
    await act(async () => button("Remove Taxes").click());
    expect(document.querySelectorAll(".access-folders li")).toHaveLength(0);
  });

  it("says why files have no choice on the computer the tasks run on", async () => {
    await mount(draft("macos", true));
    expect(document.querySelector('[role="tablist"]')).toBeNull();
    expect(text()).toContain("Files and commands are always on here");
    expect(() => radio("No access")).toThrow("Missing radio");
  });

  it("lists nothing under No access, and Other apps where apps can't be listed yet", async () => {
    await mount(draft(), null);
    expect(text()).toContain("Apps show up here once this computer is added.");
    expect(select("Other apps").value).toBe("allow");
    await act(async () => radio("No access").click());
    expect(text()).toContain("Pick Full access or Ask first to choose apps and folders.");
    expect(document.querySelector('select[aria-label="Other apps"]')).toBeNull();
  });
});
