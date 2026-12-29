import type { Tab } from "@opensteer/core";
import { describe, expect, it } from "vitest";
import { MockHostClient } from "../mock/index.js";
import { machineSelfRunnerId } from "./device-projection.js";
import { plainSentence } from "./sentence-parts.js";
import {
  firstRows,
  agentHoldings,
  sharedList,
  sharedListTells,
  type SharedListAgent,
  type SharedListRow,
} from "./shared-list.js";

const host = new MockHostClient({ latencyMs: 0 });
const base = host.getSnapshot();
const mac = base.machines.find(({ name }) => name === "Mac mini")!;
const away = base.machines.find(({ name }) => name === "Studio iMac")!;
const macRunner = machineSelfRunnerId(mac)!;
const work = "bpr_00000000-0000-4000-8000-0000000000a1";
const travel = "bpr_00000000-0000-4000-8000-0000000000a2";
const chatgpt = "mcn_00000000-0000-4000-8000-0000000000b1";
const claude = "mcn_00000000-0000-4000-8000-0000000000b2";
const task = "thr_00000000-0000-4000-8000-0000000000c1";
const agent = (id: string, name: string): SharedListAgent => ({ id, name });
function tab(
  title: string,
  usedBy: object[],
  profileId = work,
  updatedAt = "2026-12-27T08:00:00Z",
) {
  return {
    tabId: `tab_${title}`,
    kind: "page",
    title,
    url: "https://kiln.example/",
    computer: { computerId: mac.id, name: mac.name },
    groupId: null,
    state: "live",
    openedBy: { kind: "person" },
    usedBy,
    createdAt: updatedAt,
    updatedAt,
    profile: { profileId, name: "Work" },
  } as unknown as Tab;
}
const snapshot = {
  identityConfig: base.identityConfig,
  browserProfiles: [
    { id: work, name: "Work", homeRunnerId: macRunner },
    { id: travel, name: "Travel", homeRunnerId: machineSelfRunnerId(away) },
  ] as never,
  browserPlacements: base.browserPlacements,
  machines: base.machines,
};
function list(input: Partial<Parameters<typeof sharedList>[0]> = {}) {
  return sharedList({
    snapshot,
    tabs: [],
    agents: [],
    now: [],
    runningTasks: [],
    live: true,
    clock: new Date("2026-12-27T08:00:00Z"),
    ...input,
  });
}
const line = (row: SharedListRow) => plainSentence(row.lineParts, { quoteNames: false });
const browser = (view: ReturnType<typeof list>, name: string) =>
  view.browsers.find((row) => row.name === name)!;
const device = (view: ReturnType<typeof list>, name: string) =>
  view.devices.find((row) => row.name === name)!;

const gpt = agent(chatgpt, "ChatGPT");
const cld = agent(claude, "Claude");

describe("the person's browsers and devices, one row each", () => {
  it("leaves unused browsers and devices without a second line", () => {
    const view = list({ agents: [gpt, cld] });
    for (const row of [...view.browsers, ...view.devices]) expect(row.lineParts).toEqual([]);
    expect(browser(view, "Work").end).toBe("Mac mini");
  });

  it("says who is on it and where", () => {
    const agents = [gpt, cld];
    const now = [{ connectionId: chatgpt, state: "working" as const, places: [] }];
    const one = list({ agents, now, tabs: [tab("Orders", [{ connectionId: chatgpt }])] });
    expect(browser(one, "Work")).toMatchObject({ inUse: true, working: true, tabId: "tab_Orders" });
    expect(line(browser(one, "Work"))).toBe("ChatGPT · Orders");
    expect(line(browser(one, "Travel"))).toBe("");
    const twenty = list({
      agents,
      tabs: Array.from({ length: 20 }, (_, n) => tab(`Tab ${n}`, [{ connectionId: chatgpt }])),
    });
    expect(line(browser(twenty, "Work"))).toBe("ChatGPT · 20 tabs");
    const both = list({
      agents,
      tabs: [tab("A", [{ connectionId: claude }]), tab("B", [{ connectionId: chatgpt }])],
    });
    expect(line(browser(both, "Work"))).toBe("ChatGPT, Claude");
  });

  it("agrees with the agent's own row: there between two steps, and at work", () => {
    const place = {
      grant: { kind: "browser-profile", profileId: travel },
      name: "Travel",
      device: null,
    } as never;
    const at = (state: "working" | "quiet", tabs: Tab[] = []) =>
      browser(
        list({
          agents: [cld],
          tabs,
          now: [{ connectionId: claude, state, places: [place] }],
        }),
        "Travel",
      );
    expect(at("working")).toMatchObject({ inUse: true, working: true, tabId: null });
    expect(line(at("working"))).toBe("Claude");
    expect(at("quiet")).toMatchObject({ inUse: false, working: false });
    expect(line(at("quiet"))).toBe("");
    const held = at("quiet", [tab("Rooms", [{ connectionId: claude }], travel)]);
    expect(held).toMatchObject({ inUse: true, working: false });
    expect(line(held)).toBe("Claude · Rooms");
  });

  it("claims nothing of this moment while the Home is out of reach", () => {
    const now = [{ connectionId: chatgpt, state: "working" as const, places: [] }];
    const tabs = [tab("Orders", [{ connectionId: chatgpt }])];
    const view = list({ agents: [gpt], now, tabs, live: false });
    expect(browser(view, "Work")).toMatchObject({ inUse: false, working: false, end: "Mac mini" });
    expect(line(browser(view, "Work"))).toBe("");
    expect(device(view, "Mac mini")).toMatchObject({ end: "", here: true, working: false });
    expect(device(view, "Studio iMac")).toMatchObject({ end: "" });
  });

  it("opens where an agent went last, else the person's newest tab", () => {
    const old = tab("Old", [], work, "2026-12-27T07:00:00Z");
    const fresh = tab("New", [], work, "2026-12-27T07:30:00Z");
    expect(browser(list({ tabs: [fresh, old] }), "Work").tabId).toBe("tab_New");
    const held = [
      tab("First", [{ connectionId: chatgpt, since: "2026-12-27T07:59:00Z" }]),
      tab("Then", [{ connectionId: chatgpt, since: "2026-12-27T07:59:30Z" }]),
      fresh,
    ];
    expect(browser(list({ tabs: held, agents: [gpt] }), "Work").tabId).toBe("tab_Then");
  });

  it("counts a task as using a tab only while it works", () => {
    const tabs = [tab("Report", [{ taskId: task }])];
    const rests = browser(list({ tabs }), "Work");
    expect(rests).toMatchObject({ inUse: false });
    expect(line(rests)).toBe("");
    const runs = list({
      tabs,
      runningTasks: [{ id: task as never, title: "Report" }],
    });
    expect(line(browser(runs, "Work"))).toBe("Opensteer · Report");
  });

  it("lets go of an agent that was disconnected or stopped", () => {
    const view = list({ tabs: [tab("Orders", [{ connectionId: chatgpt }])] });
    expect(browser(view, "Work")).toMatchObject({ inUse: false });
    expect(line(browser(view, "Work"))).toBe("");
  });

  it("says at the end only what isn’t expected: offline, and the place once there are two", () => {
    expect(browser(list(), "Work")).toMatchObject({ end: "Mac mini", here: true });
    const machines = base.machines.map((machine) =>
      machine.id === away.id ? { ...machine, status: "offline" as const } : machine,
    );
    const asleep = browser(list({ snapshot: { ...snapshot, machines } }), "Travel");
    expect(asleep).toMatchObject({ here: false, end: "Studio iMac · Offline" });
    const devices = list({ snapshot: { ...snapshot, machines } });
    expect(device(devices, "Studio iMac")).toMatchObject({ here: false, end: "Offline" });
    expect(device(devices, "Mac mini")).toMatchObject({ here: true, end: "" });
    // All of them on one computer: its name would say the same on every row.
    const one = [{ id: work, name: "Work", homeRunnerId: macRunner }] as never;
    expect(browser(list({ snapshot: { ...snapshot, browserProfiles: one } }), "Work").end).toBe("");
    const placement = { ...base.browserPlacements[0]!, available: true };
    const cloud = {
      ...snapshot,
      browserPlacements: [{ ...placement, hosted: { profileId: work } }] as never,
    };
    expect(browser(list({ snapshot: cloud }), "Work")).toMatchObject({ end: "Cloud", here: true });
  });

  it("shows as many as fit, those in use before the others, in one order", () => {
    const row = (id: string, inUse = false) => ({ id, inUse }) as SharedListRow;
    const ids = (rows: readonly SharedListRow[]) => rows.map(({ id }) => id).join("");
    expect(
      ids(
        firstRows(
          ["a", "b", "c", "d"].map((id) => row(id)),
          3,
        ),
      ),
    ).toBe("abcd");
    expect(
      ids(
        firstRows(
          ["a", "b", "c", "d", "e"].map((id) => row(id)),
          3,
        ),
      ),
    ).toBe("abc");
    expect(
      ids(firstRows([row("a"), row("b"), row("c"), row("d"), row("e", true), row("f", true)], 3)),
    ).toBe("aef");
    expect(
      ids(
        firstRows(
          ["a", "b", "c", "d", "e", "f"].map((id) => row(id, true)),
          2,
        ),
      ),
    ).toBe("ab");
  });

  it("has something to tell beside an agent, a second computer or a browser in the cloud", () => {
    const { browsers, devices } = list();
    const alone = { browsers, devices: devices.slice(0, 1) };
    expect(sharedListTells(alone, 0)).toBe(false);
    expect(sharedListTells(alone, 1)).toBe(true);
    expect(sharedListTells({ browsers, devices }, 0)).toBe(true);
    const cloud = { ...browsers[0]!, cloud: true };
    expect(sharedListTells({ ...alone, browsers: [cloud] }, 0)).toBe(true);
  });

  it("says what each agent is at: its tabs, the last one first, then the tasks it started", () => {
    const at = (title: string, since: string) =>
      tab(title, [{ connectionId: chatgpt, since: `2026-12-27T07:${since}:00Z` }]);
    const tabs = [at("Orders", "10"), at("Label", "20"), tab("Mine", [])];
    const view = agentHoldings(chatgpt, tabs, [
      { id: task as never, title: "Weekly report", originConnectionId: chatgpt },
      { id: "thr_other" as never, title: "My own" },
    ]);
    expect(view.map(({ kind, name }) => `${kind} ${name}`)).toEqual([
      "tab Label",
      "tab Orders",
      "task Weekly report",
    ]);
    expect(agentHoldings(claude, tabs, [])).toEqual([]);
    expect(agentHoldings(chatgpt, [at(" ", "10")], [])[0]?.name).toBe("kiln.example");
  });

  it("uses the Home's Stop list even for a plugin's task and cleans non-page titles", () => {
    const held = tab("Mail\n\u202e app", [{ connectionId: chatgpt }]);
    const view = agentHoldings(
      chatgpt,
      [{ ...held, kind: "window" } as Tab],
      [{ id: "other" as never, title: "Person's task", originConnectionId: chatgpt }],
      null,
      [{ id: task as never, title: "Plugin task" }],
    );
    expect(view.map((row) => row.name)).toEqual(["Mail app", "Plugin task"]);
  });

  it("puts the active page or running task ahead of newer tabs", () => {
    const names = (acting: boolean) =>
      agentHoldings(
        chatgpt,
        [
          tab("Orders", [{ connectionId: chatgpt, since: "2026-12-27T07:10:00Z" }]),
          tab("Labels", [{ connectionId: chatgpt, since: "2026-12-27T07:20:00Z" }]),
        ],
        [{ id: task as never, title: "Report", originConnectionId: chatgpt }],
        { acting, place: { kind: "tab", tabId: "tab_Orders" } } as never,
      ).map(({ name }) => name);
    expect(names(true)).toEqual(["Orders", "Labels", "Report"]);
    expect(names(false)).toEqual(["Report", "Orders", "Labels"]);
  });

  it("keeps names and titles from outside apart from its own words", () => {
    const view = list({
      agents: [gpt],
      tabs: [tab("Orders · Only you", [{ connectionId: chatgpt }])],
    });
    expect(browser(view, "Work").lineParts).toEqual([
      { name: "ChatGPT" },
      " · ",
      { name: "Orders · Only you" },
    ]);
  });
});
