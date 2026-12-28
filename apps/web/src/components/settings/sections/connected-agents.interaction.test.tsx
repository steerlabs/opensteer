// @vitest-environment happy-dom
import { ThreadIdSchema } from "@opensteer/core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { agentWords, HostClientRequestError, mutationIdempotencyKey } from "@opensteer/client/host";
import { HostTransportError } from "@opensteer/client/connections";
import { MockHostClient, mockAgentWorkAgents, mockConnectedAgents } from "@opensteer/client/mock";
import type { AgentConnection } from "@opensteer/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ShellContext } from "../../app-shell.js";
import type { SettingsView } from "../primitives.js";
import { ExternalAgentsSection } from "./external-agents.js";
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | undefined;
let host: MockHostClient | undefined;
afterEach(() => {
  act(() => root?.unmount());
  host?.dispose();
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

const view = {
  administrator: true,
  name: "Mac mini",
  facts: { desktop: true, onThisComputer: true, remote: false },
} as unknown as SettingsView;
const chatgpt = "mcn_00000000-0000-4000-8000-000000000008";
const claude = "mcn_00000000-0000-4000-8000-000000000002";
const grok = "mcn_00000000-0000-4000-8000-000000000001";
const shopHelper = "mcn_00000000-0000-4000-8000-000000000004";
const oldNotes = "mcn_00000000-0000-4000-8000-000000000005";
const oldSearch = "mcn_00000000-0000-4000-8000-000000000009";
const base = "/settings/external-agents";
const modes = (page: HTMLElement) =>
  page.querySelector<HTMLElement>('[role="radiogroup"][aria-label="Before it makes changes"]');
/** The ways a connection's page offers to work, in order. */
const modeChoices = (page: HTMLElement) =>
  [...modes(page)!.querySelectorAll<HTMLElement>("[data-value]")].map(
    ({ dataset }) => dataset.value,
  );
const chosenMode = (page: HTMLElement) =>
  modes(page)!.querySelector<HTMLElement>('[aria-checked="true"]')!.dataset.value;
const pickMode = (page: HTMLElement, mode: string) =>
  act(async () => modes(page)!.querySelector<HTMLElement>(`[data-value="${mode}"]`)!.click());
const toggle = (page: HTMLElement, label: string) =>
  page.querySelector<HTMLInputElement>(`input[role="switch"][aria-label="${label}"]`);
let path = "";

function Where() {
  path = useLocation().pathname;
  return null;
}

function seeded(connections?: readonly AgentConnection[]) {
  const scene = mockConnectedAgents("seeded");
  return new MockHostClient({ latencyMs: 0, connections: connections ?? scene.connections });
}

async function mount(client: MockHostClient, at = base) {
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const context = { hostClient: client, snapshot: client.getSnapshot() } as unknown as ShellContext;
  await act(async () =>
    root!.render(
      <MemoryRouter initialEntries={[at]}>
        <ShellContext value={context}>
          <Routes>
            <Route
              path={`${base}/*`}
              element={
                <>
                  <Where />
                  <ExternalAgentsSection client={client} view={view} />
                </>
              }
            />
            <Route path="/tasks/:threadId" element={<Where />} />
            <Route path="/agents/:connectionId" element={<Where />} />
          </Routes>
        </ShellContext>
      </MemoryRouter>,
    ),
  );
  return container;
}

function rows(container: HTMLElement, heading: string) {
  // A collapsed group's heading is its toggle: its name, then how many it holds.
  const section = [...container.querySelectorAll("section")].find((element) => {
    const title = element.querySelector("h2");
    const name = title?.querySelector(".connected-agents__toggle")?.firstChild?.textContent;
    return (name ?? title?.textContent) === heading;
  });
  // Each row: its name (with the quiet word beside it when it has one), and its line, if any.
  return [...(section?.querySelectorAll(".connected-agents__row") ?? [])].map((row) => [
    row.querySelector(".agent-row__head")?.textContent,
    row.querySelector(".agent-row__line")?.textContent ?? null,
  ]);
}
function buttonNamed(container: HTMLElement, text: string) {
  const found = [...document.querySelectorAll("button")].find(
    (button) => button.textContent === text || button.getAttribute("aria-label") === text,
  );
  if (!found) throw new Error(`No button ${text} in ${container.textContent}`);
  return found;
}
/** Opens the collapsed Disconnected group, as a person does to see it. */
async function showDisconnected(container: HTMLElement) {
  const toggle = container.querySelector<HTMLButtonElement>(".connected-agents__toggle");
  if (toggle?.getAttribute("aria-expanded") === "false") await act(async () => toggle.click());
}
/** Waits until what it can use has been read: it is changed in place. */
const accessShown = (page: HTMLElement) =>
  vi.waitFor(() => expect(modes(page)).not.toBeNull(), { timeout: 4000 });
/** What it can be given, by group. */
const groups = (page: HTMLElement) =>
  [...page.querySelectorAll(".agent-grant__part section.settings-group > h2")].map(
    ({ textContent }) => textContent,
  );
const status = (container: HTMLElement) =>
  container.querySelector(".connected-agent__status-label")?.closest(".notice")?.textContent ?? "";

it("gives a plugin back as it was after all of it was taken away on the page", async () => {
  host = new MockHostClient({ latencyMs: 0, accessAsks: "seeded" });
  const id = "mcn_00000000-0000-4000-8000-000000000091";
  const page = await mount(host, `${base}/${id}`);
  await accessShown(page);
  const grant = async () => {
    const read = await host!.rpc["connections.list"]({});
    if (!read.ok) throw new Error("No agents");
    return read.data.connections.find((row) => row.id === id)!.grant;
  };
  const before = await grant();
  expect(JSON.stringify(before)).toContain("acc_gmail_home");
  const gmail = [...page.querySelectorAll<HTMLElement>(".rule-row")].find(({ textContent }) =>
    textContent?.includes("Gmail"),
  )!;
  await act(async () => gmail.click());
  const allOfIt = (label: string) =>
    page.querySelector<HTMLButtonElement>(`button[aria-label="${label} Gmail"]`);
  await act(async () => allOfIt("Turn off")!.click());
  await vi.waitFor(async () => expect(JSON.stringify(await grant())).not.toContain("acc_gmail"));
  await vi.waitFor(() => expect(allOfIt("Bring back")).not.toBeNull());
  await vi.waitFor(() =>
    expect(page.querySelector('.agent-grant__part[aria-busy="true"]')).toBeNull(),
  );
  await act(async () => allOfIt("Bring back")!.click());
  await vi.waitFor(() => expect(allOfIt("Turn off")).not.toBeNull());
  await vi.waitFor(async () => expect(await grant()).toEqual(before));
});

describe("Connected agents list", () => {
  it("says who is connected and what each can use, then the disconnected ones with their outcome", async () => {
    host = seeded();
    const page = await mount(host);
    await vi.waitFor(() => expect(page.textContent).toContain("Grok"));
    expect(page.querySelector("h1")?.textContent).toBe("Connected agents");
    // The person's own list: names plain, the newest added first; one that has done nothing this
    // app knows of says what it can use.
    expect(rows(page, "Connected")).toEqual([
      ["Grok", "Shopping profile · Asks before changes"],
      ["Claude", "Everything · Doesn’t ask before changes"],
      ["Trip planner", "Tasks · Auto"],
      ["AgentPay", "Nothing chosen · Asks before changes"],
      ["Claude Code", "Tasks · Auto"],
      ["ChatGPT", "Nothing chosen · Asks before changes"],
    ]);
    // Disconnected agents stay out of the way until asked for.
    expect(rows(page, "Disconnected")).toEqual([]);
    expect(page.querySelector(".connected-agents__count")?.textContent).toBe("3");
    await showDisconnected(page);
    expect(rows(page, "Disconnected")).toEqual([
      ["Shop helper", "Check its last action"],
      ["Old notes agent", "Disconnected"],
      ["Old search agent", "Expired"],
    ]);
    expect(page.querySelector(`a[href="${base}/${grok}"]`)).not.toBeNull();
    expect(page.querySelector(`a[href="${base}/${grok}"] .agent-row__name bdi`)?.textContent).toBe(
      "Grok",
    );
    // A logo only for a platform the Home verified: Claude and ChatGPT, never Grok's domain.
    expect(page.querySelectorAll(".agent-mark .provider-logo")).toHaveLength(2);
  });

  it("says that the company refuses an agent, on its row and its page, and still disconnects it", async () => {
    host = seeded();
    host.mockCompany("limited");
    const list = await mount(host);
    await vi.waitFor(() =>
      expect(list.querySelector(`[data-connection-id="${grok}"]`)).not.toBeNull(),
    );
    expect(buttonNamed(list, "Connect an agent").disabled).toBe(true);
    const said = [...list.querySelectorAll(".connected-agents__row .agent-row__line")];
    expect(new Set(said.map(({ textContent }) => textContent))).toEqual(
      new Set(["Not allowed by Acme."]),
    );
    act(() => root?.unmount());
    const page = await mount(host, `${base}/${grok}`);
    await vi.waitFor(() => expect(status(page)).toContain("Not allowed by Acme."));
    expect(buttonNamed(page, "Disconnect “Grok”").getAttribute("aria-disabled")).toBe("false");
  });

  it("marks each active connection by what it does now and clears the mark when work ends", async () => {
    host = seeded();
    const page = await mount(host);
    // One that asks opens what it asks, any other its own page: the row is told by its agent.
    const row = (id: string) => page.querySelector(`[data-connection-id="${id}"]`);
    const dot = (id: string) =>
      row(id)?.querySelector(".agent-row__end .agent-row__dot--working")
        ? "working"
        : row(id)?.querySelector(".agent-row__end .agent-row__dot--asking")
          ? "asking"
          : null;
    await act(async () => host!.mockAgentWork({ livePanel: "asking" }));
    await vi.waitFor(() => expect(dot(chatgpt)).toBe("working"));
    expect(row(chatgpt)?.querySelector(".agent-row__mark .working-ring")).not.toBeNull();
    expect(dot(claude)).toBe("asking");
    expect(row(claude)?.querySelector(".agent-row__line--asking")).not.toBeNull();
    expect(dot(shopHelper)).toBeNull();
    // ChatGPT's work closes, as the Home says when it does.
    await act(async () => host!.mockAgentLive(mockAgentWorkAgents.quiet, null));
    expect(dot(chatgpt)).toBeNull();
    expect(row(chatgpt)?.querySelector(".working-ring")).toBeNull();
    expect(dot(claude)).toBe("asking");
  });

  it("after a refresh of the list fails, says so and starts no setup until it is read again", async () => {
    const client = seeded();
    host = client;
    const changed: (() => void)[] = [];
    const subscribe = client.subscribeConnectionsChanged.bind(client);
    vi.spyOn(client, "subscribeConnectionsChanged").mockImplementation((listener) => {
      changed.push(listener);
      return subscribe(listener);
    });
    const real = client.rpc["connections.list"];
    let failing = false;
    Object.defineProperty(client.rpc, "connections.list", {
      value: async (input: Parameters<typeof real>[0]) => {
        if (failing)
          throw new HostClientRequestError({ code: "internal", message: "down", status: 503 });
        return real(input);
      },
      configurable: true,
    });
    const page = await mount(client);
    await vi.waitFor(() => expect(page.textContent).toContain("Grok"));
    // Connecting an agent starts from the header's one button.
    const adds = () =>
      [...page.querySelectorAll<HTMLButtonElement>("button")]
        .filter((button) => button.textContent === "Connect an agent")
        .map((button) => button.disabled || button.closest("fieldset")?.disabled === true);
    await vi.waitFor(() => expect(adds().some((disabled) => !disabled)).toBe(true));
    const offered = adds();
    failing = true;
    await act(async () => {
      for (const listener of changed) listener();
    });
    await vi.waitFor(() =>
      expect(page.querySelector('[role="alert"]')?.textContent).toContain(
        "Couldn’t read your connected agents.",
      ),
    );
    expect(adds().every((disabled) => disabled)).toBe(true);
    failing = false;
    await act(async () => buttonNamed(page, "Try again").click());
    await vi.waitFor(() => expect(adds()).toEqual(offered));
    expect(page.querySelector('[role="alert"]')).toBeNull();
  });

  it("asks for nothing more than the list on open", async () => {
    host = seeded();
    const reads = ["computer.apps.installed", "plugins.installed.list"] as const;
    const spies = reads.map((name) => {
      const spy = vi.fn(host!.rpc[name]);
      Object.defineProperty(host!.rpc, name, { value: spy, configurable: true });
      return spy;
    });
    const page = await mount(host);
    await vi.waitFor(() => expect(page.textContent).toContain("Grok"));
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });
});

describe("one connected agent", () => {
  it("separates the name from the date for same-named connections", async () => {
    const agent = mockConnectedAgents("seeded").connections.find((item) => item.id === grok)!;
    host = seeded([agent, { ...agent, id: claude as AgentConnection["id"] }]);
    const page = await mount(host, `${base}/${grok}`);
    await vi.waitFor(() =>
      expect(page.querySelector("h1")?.textContent).toContain("Grok · Added "),
    );
  });

  it("keeps to its access and connection, and opens everything it did as its one view", async () => {
    const client = seeded();
    host = client;
    const activity = vi.fn(client.rpc["connections.activity"]);
    Object.defineProperty(client.rpc, "connections.activity", {
      value: activity,
      configurable: true,
    });
    const page = await mount(client, `${base}/${claude}`);
    await vi.waitFor(() => expect(page.textContent).toContain("Claude"));
    // Working or not, its work is never drawn here: no trace, no Watch, no activity read.
    await act(async () => client.mockAgentWork());
    expect(status(page)).toBe("");
    expect(page.querySelector(".work-trace, .work-step")).toBeNull();
    expect(page.querySelector('button[aria-label="Watch Claude"]')).toBeNull();
    expect(page.textContent).not.toContain("Find flights to Lisbon");
    expect(activity).not.toHaveBeenCalled();
    // One row says where its work is, and opens it.
    expect(page.textContent).toContain(
      "ActivityEverything Claude did here, what it asks, and Stop or Resume.Open",
    );
    const open = [...page.querySelectorAll<HTMLAnchorElement>("a")].find(
      (link) => link.textContent === "Open",
    )!;
    expect(open.getAttribute("href")).toBe(`/agents/${claude}`);
    await act(async () => open.click());
    expect(path).toBe(`/agents/${claude}`);
  });

  it("opens what an agent asks from its row, and its page from every other row", async () => {
    host = seeded();
    host.mockAgentWork();
    const page = await mount(host);
    const link = (id: string) =>
      page.querySelector<HTMLAnchorElement>(`a[data-connection-id="${id}"]`);
    await vi.waitFor(() =>
      expect(link(mockAgentWorkAgents.waiting)?.getAttribute("href")).toBe(
        `/agents/${mockAgentWorkAgents.waiting}`,
      ),
    );
    expect(link(mockAgentWorkAgents.working)?.getAttribute("href")).toBe(
      `${base}/${mockAgentWorkAgents.working}`,
    );
  });

  it("shows what it can use, who it says it is, and the honest empty activity", async () => {
    host = seeded();
    const page = await mount(host, `${base}/mcn_00000000-0000-4000-8000-000000000003`);
    await vi.waitFor(() => expect(page.textContent).toContain("Trip planner"));
    expect(status(page)).toBe("");
    expect(page.textContent).toContain("Calls itself");
    expect(page.textContent).toContain("TravelBot Agent");
    expect(page.textContent).toContain("trips.example");
    expect(page.textContent).not.toContain("doesn’t keep a list");
    await accessShown(page);
    expect(toggle(page, "Tasks")!.checked).toBe(true);
    expect(page.textContent).toContain(
      "The tasks it starts can read and change your files and run commands.",
    );
    // Ask or not are the two answers offered; Auto is listed only where it is already set.
    expect(chosenMode(page)).toBe("auto");
    expect(modeChoices(page)).toEqual(["approval-required", "full-access", "auto"]);
  });

  it("saves each change as it is made, against the revision it was made on", async () => {
    host = seeded();
    const dispatch = vi.spyOn(host, "dispatch");
    const page = await mount(host, `${base}/${grok}`);
    await vi.waitFor(() => expect(page.textContent).toContain("Disconnect “Grok”"));
    expect(page.textContent).not.toContain("Save");
    await accessShown(page);
    toggle(page, "Tasks")!.focus();
    await act(async () => toggle(page, "Tasks")!.click());
    expect(dispatch).toHaveBeenLastCalledWith(
      expect.objectContaining({
        type: "connection.update",
        connectionId: grok,
        expectedRevision: 1,
        grant: {
          scope: "selected",
          tasks: true,
          resources: [
            { kind: "browser-profile", profileId: "bpr_00000000-0000-4000-8000-000000000003" },
          ],
        },
      }),
    );
    // The keyboard stays on what it just changed.
    expect(document.activeElement).toBe(toggle(page, "Tasks"));
    await vi.waitFor(() =>
      expect(toggle(page, "Tasks")!.getAttribute("aria-disabled")).toBe("false"),
    );
    await pickMode(page, "full-access");
    const [last] = dispatch.mock.lastCall!;
    expect(last).toMatchObject({
      type: "connection.update",
      expectedRevision: 2,
      accessMode: "full-access",
    });
    expect(last).not.toHaveProperty("grant");
    await vi.waitFor(() => expect(chosenMode(page)).toBe("full-access"));
    expect(toggle(page, "Tasks")!.checked).toBe(true);
  });

  it("takes a plugin away once no tool is ticked, and keeps its list open for the next", async () => {
    host = seeded();
    const dispatch = vi.spyOn(host, "dispatch");
    const page = await mount(host, `${base}/${grok}`);
    await accessShown(page);
    const plugins = () => {
      const [last] = dispatch.mock.lastCall! as unknown as [
        { readonly grant: { readonly resources: readonly { readonly kind: string }[] } },
      ];
      return last.grant.resources.filter(({ kind }) => kind === "plugin");
    };
    const settled = () =>
      vi.waitFor(() =>
        expect(page.querySelector('.agent-grant__part[aria-busy="true"]')).toBeNull(),
      );
    const linear = [...page.querySelectorAll<HTMLButtonElement>(".rule-fold > button")].find(
      ({ textContent }) => textContent?.includes("Linear"),
    )!;
    await act(async () => linear.click());
    await act(async () => toggle(page, "Use Linear")!.click());
    await settled();
    await act(async () => buttonNamed(page, "Specific tools").click());
    await settled();
    expect(plugins()).toHaveLength(1);
    await act(async () => buttonNamed(page, "Clear all").click());
    await settled();
    expect(plugins()).toEqual([]);
    expect(toggle(page, "Use Linear")!.checked).toBe(false);
    const boxes = () => [...page.querySelectorAll<HTMLInputElement>(".rule-check input")];
    expect(boxes().some(({ checked }) => checked)).toBe(false);
    await act(async () => boxes()[0]!.click());
    await settled();
    expect(plugins()).toMatchObject([{ tools: [expect.any(String)] }]);
    expect(toggle(page, "Use Linear")!.checked).toBe(true);
  });

  it("makes one profile for the agent, gives it, and shows it as on", async () => {
    host = seeded();
    const dispatch = vi.spyOn(host, "dispatch");
    const page = await mount(host, `${base}/${grok}`);
    await accessShown(page);
    const make = toggle(page, "New dedicated profile")!;
    make.focus();
    await act(async () => {
      make.click();
      // A second press before the first one is done asks for nothing more.
      make.click();
    });
    await vi.waitFor(() => expect(toggle(page, "Grok")?.checked).toBe(true));
    const sent = () => dispatch.mock.calls.map(([command]) => command.type);
    expect(sent()).toEqual(["browser.profile.create", "connection.update"]);
    const profiles = () =>
      host!.getSnapshot().browserProfiles.filter(({ name }) => name === "Grok");
    expect(profiles()).toHaveLength(1);
    expect(dispatch.mock.lastCall![0]).toMatchObject({
      grant: {
        resources: expect.arrayContaining([
          { kind: "browser-profile", profileId: profiles()[0]!.id },
        ]),
      },
    });
    // The profile's own row stands where the switch was, with the keyboard on it.
    expect(toggle(page, "New dedicated profile")).toBeNull();
    await vi.waitFor(() => expect(document.activeElement).toBe(toggle(page, "Grok")));
    // Turned off and on again it is the same profile.
    await vi.waitFor(() =>
      expect(page.querySelector('.agent-grant__part[aria-busy="true"]')).toBeNull(),
    );
    await act(async () => toggle(page, "Grok")!.click());
    await vi.waitFor(() => expect(toggle(page, "Grok")?.checked).toBe(false));
    expect(toggle(page, "New dedicated profile")).toBeNull();
    expect(profiles()).toHaveLength(1);
  });

  it("says so when a profile was made and not given, and offers that one", async () => {
    host = seeded();
    const real = host.dispatch.bind(host);
    const dispatch = vi.spyOn(host, "dispatch").mockImplementation(async (command) => {
      if (command.type === "connection.update")
        throw new HostClientRequestError({ code: "unavailable", message: "down", status: 503 });
      return real(command);
    });
    const page = await mount(host, `${base}/${grok}`);
    await accessShown(page);
    await act(async () => toggle(page, "New dedicated profile")!.click());
    await vi.waitFor(() =>
      expect(page.querySelector('[role="alert"]')?.textContent).toContain(
        "The browser profile was made, but this agent didn’t get it. Turn it on below to try again.",
      ),
    );
    expect(toggle(page, "Grok")?.checked).toBe(false);
    dispatch.mockImplementation(real);
    await act(async () => toggle(page, "Grok")!.click());
    await vi.waitFor(() => expect(toggle(page, "Grok")?.checked).toBe(true));
    expect(
      dispatch.mock.calls.filter(([command]) => command.type === "browser.profile.create"),
    ).toHaveLength(1);
  });

  it("asks before limiting an agent that could do everything", async () => {
    host = seeded();
    const dispatch = vi.spyOn(host, "dispatch");
    const page = await mount(host, `${base}/mcn_00000000-0000-4000-8000-000000000002`);
    // Its verified name is the title; the line under it only says so.
    await vi.waitFor(() =>
      expect(page.querySelector(".agent-who__name")?.textContent).toBe("Verified"),
    );
    await vi.waitFor(() => expect(page.textContent).toContain("Disconnect “Claude”"));
    await accessShown(page);
    await act(async () => page.querySelector<HTMLInputElement>('input[value="selected"]')!.click());
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      "Limit “Claude” to what you choose?",
    );
    expect(dispatch).not.toHaveBeenCalled();
    await act(async () => buttonNamed(page, "Limit").click());
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "connection.update",
        grant: { scope: "selected", tasks: false, resources: [] },
      }),
    );
  });

  it("shows what is set now when another device changed it first", async () => {
    host = seeded();
    const real = host.dispatch.bind(host);
    vi.spyOn(host, "dispatch").mockImplementation(async (command) => {
      if (command.type === "connection.update")
        throw new HostClientRequestError({ code: "conflict", message: "changed", status: 409 });
      return real(command);
    });
    const page = await mount(host, `${base}/${grok}`);
    await vi.waitFor(() => expect(page.textContent).toContain("Disconnect “Grok”"));
    await accessShown(page);
    await pickMode(page, "full-access");
    await vi.waitFor(() =>
      expect(page.textContent).toContain("This changed on another device. Showing what’s set now."),
    );
    expect(chosenMode(page)).toBe("approval-required");
    expect(page.querySelector('[role="alert"]')).toBeNull();
  });

  it("disconnects after confirming: Revoked at once, then the outcome the Home reports", async () => {
    host = seeded();
    const list = host.rpc["connections.list"];
    const held: (() => void)[] = [];
    const page = await mount(host, `${base}/${grok}`);
    await vi.waitFor(() => expect(page.textContent).toContain("Disconnect “Grok”"));
    Object.defineProperty(host.rpc, "connections.list", {
      value: vi.fn(
        (...args: Parameters<typeof list>) =>
          new Promise((done) => held.push(() => done(list(...args)))),
      ),
      configurable: true,
    });
    const dispatch = vi.spyOn(host, "dispatch");
    await act(async () => buttonNamed(page, "Disconnect “Grok”").click());
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      "It stops right away and can’t use anything again unless you connect it again.",
    );
    expect(dispatch).not.toHaveBeenCalled();
    await act(async () => buttonNamed(page, "Disconnect").click());
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ type: "connection.revoke", connectionId: grok }),
    );
    await vi.waitFor(() => expect(status(page)).toContain("“Grok” can’t do anything now"));
    expect(
      [...page.querySelectorAll(".connected-agent__steps li")].map((li) =>
        li.getAttribute("data-state"),
      ),
    ).toEqual(["done", "current", "pending"]);
    expect(modes(page)).toBeNull();
    // Nothing is left to press where Disconnect was, so the keyboard is on what became of it.
    await vi.waitFor(() =>
      expect(document.activeElement).toBe(
        page.querySelector(".connected-agent__status-label")?.closest(".notice")?.parentElement,
      ),
    );
    Object.defineProperty(host.rpc, "connections.list", { value: list, configurable: true });
    await act(async () => {
      for (const release of held) release();
    });
    await vi.waitFor(() => expect(status(page)).toContain("Disconnected"));
    expect(status(page)).toContain("everything it was doing has stopped");
    await act(async () => buttonNamed(page, "Remove from list").click());
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ type: "connection.remove", connectionId: grok }),
    );
    await vi.waitFor(() => expect(path).toBe(base));
  });

  it("keeps Stopping and a lost last action apart", async () => {
    host = seeded();
    const page = await mount(host, `${base}/${shopHelper}`);
    await vi.waitFor(() => expect(page.textContent).toContain("Shop helper"));
    expect(status(page)).toContain("Stopping its work");
    expect(status(page)).toContain("“Shop helper” already can’t use anything");
    expect(page.textContent).toContain("Check its last action");
    expect(page.textContent).not.toContain("Remove from list");
    expect(page.textContent).not.toContain("Disconnect “Shop helper”");
  });

  it("offers Remove from list for a stopped agent", async () => {
    host = seeded();
    const page = await mount(host, `${base}/${oldNotes}`);
    await vi.waitFor(() => expect(status(page)).toContain("Disconnected"));
    expect(page.textContent).not.toContain("Check its last action");
    expect(buttonNamed(page, "Remove from list")).toBeTruthy();
  });

  it("shows an expired agent with its quoted reconnect sentence and Remove from list", async () => {
    host = seeded();
    const page = await mount(host, `${base}/${oldSearch}`);
    await vi.waitFor(() => expect(status(page)).toContain("Expired"));
    expect(status(page)).toContain("Connect it again from “Old search agent” to use it.");
    expect(buttonNamed(page, "Remove from list")).toBeTruthy();
  });

  it("stays on the page, saying why, when Remove from list was not confirmed", async () => {
    host = seeded();
    const page = await mount(host, `${base}/${oldNotes}`);
    await vi.waitFor(() => expect(status(page)).toContain("Disconnected"));
    vi.spyOn(host, "dispatch").mockRejectedValue(
      new HostClientRequestError({ code: "unavailable", message: "down", status: 503 }),
    );
    await act(async () => buttonNamed(page, "Remove from list").click());
    await vi.waitFor(() => expect(page.querySelector('[role="alert"]')).not.toBeNull());
    expect(path).toBe(`${base}/${oldNotes}`);
    expect(buttonNamed(page, "Remove from list")).toBeTruthy();
  });

  it("says when an agent isn't connected anymore", async () => {
    host = seeded([]);
    const page = await mount(host, `${base}/${grok}`);
    await vi.waitFor(() =>
      expect(page.textContent).toContain("This agent isn’t connected anymore."),
    );
  });
});

/** Pauses Workshop, as a person does on Messaging: its chats pause with it. */
async function pauseWorkshop(client: MockHostClient) {
  const dashboard = await client.rpc["channels.get"]({});
  if (!dashboard.ok) throw new Error("No messaging accounts");
  const workshop = dashboard.data.connections.find(
    ({ displayName }) => displayName === "Workshop",
  )!;
  await client.dispatch({
    type: "channel.connection.status.set",
    connectionId: workshop.id,
    status: "paused",
    idempotencyKey: mutationIdempotencyKey("channel-status"),
  });
}

describe("a chat, as a connected agent", () => {
  const chat = (n: number) => `mcn_00000000-0000-4000-8000-0000000000c${n}`;
  const chats = () => new MockHostClient({ latencyMs: 0, ...mockConnectedAgents("chats") });

  it("lists chats with the connected agents: where each listens, paused ones as paused, ended ones apart", async () => {
    host = chats();
    const page = await mount(host);
    await vi.waitFor(() => expect(page.textContent).toContain("Slack · #team"));
    // Beside an ordinary connected agent; #team speaks through Workshop, which is connected.
    expect(rows(page, "Connected")).toEqual([
      ["Claude", "Everything · Doesn’t ask before changes"],
      ["Slack", "Direct messages to “Workshop” on Slack · Tasks · Supervised"],
      ["Slack · #team", "“#team” on Slack, through “Workshop” · Tasks · Supervised"],
      ["iMessage", "Paused · its replies are held until it’s back"],
      ["Slack · On-call", "Paused · its replies are held until it’s back"],
    ]);
    await showDisconnected(page);
    expect(rows(page, "Disconnected")).toEqual([["Slack · #standup", "Disconnected"]]);
  });

  it("shows a live chat's place, who can give it work and how to change that, its work with Stop, and Disconnect", async () => {
    host = chats();
    const page = await mount(host, `${base}/${chat(1)}`);
    await vi.waitFor(() =>
      expect(page.textContent).toContain("Direct messages to “Workshop” on Slack"),
    );
    const text = page.textContent ?? "";
    expect(text).toContain("You, as “Tim”");
    expect(text).toContain(
      "Only messages you send as “Tim” give this agent work. To use another account, add it on Messaging: the new one replaces this one.",
    );
    expect(text).toContain(
      "This is chosen when the chat is added and can’t be changed. To change it, disconnect this chat and add it again.",
    );
    // No control that looks like it edits who may speak.
    expect(
      page.querySelector(
        '[aria-labelledby="chat-speakers"] input, [aria-labelledby="chat-speakers"] select',
      ),
    ).toBeNull();
    expect(text).toContain("Summarize my week");
    // A chat's work is its own conversation: no agent view to open from here.
    expect(page.querySelector('a[href^="/agents/"]')).toBeNull();
    // The Home takes the Stop of the Run at work; that Run ends when its device answers, later.
    const real = host.dispatch.bind(host);
    const dispatch = vi
      .spyOn(host, "dispatch")
      .mockImplementation(async (command) =>
        command.type === "run.interrupt"
          ? { type: "run.interrupt", wasDuplicate: false }
          : real(command),
      );
    await act(async () => buttonNamed(page, "Stop").click());
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "run.interrupt",
        threadId: "thr_00000000-0000-4000-8000-0000000000c1",
        runId: "run_00000000-0000-4000-8000-0000000000c1",
      }),
    );
    // Taken, and the task still runs until its device answers: it says so, and asks no second time.
    expect(buttonNamed(page, "Stopping…")).toMatchObject({ disabled: true });
    expect(buttonNamed(page, "Disconnect “Slack”")).toBeTruthy();
    // What it can use is changed in place, as with any connected agent.
    await accessShown(page);
    expect(text).not.toMatch(/bridge|lineage|ingress|route|binding|waiting/iu);
  });

  it("ends Stopping… when the Run ends, as the task's own updates say, and gives its next Run a Stop of its own", async () => {
    const client = chats();
    host = client;
    const task = "thr_00000000-0000-4000-8000-0000000000c1";
    const page = await mount(client, `${base}/${chat(1)}`);
    await vi.waitFor(() => expect(buttonNamed(page, "Stop")).toMatchObject({ disabled: false }));
    // The Home takes the Stop; the Run ends when its device answers, later.
    const real = client.dispatch.bind(client);
    const interrupts: Extract<
      Parameters<MockHostClient["dispatch"]>[0],
      { type: "run.interrupt" }
    >[] = [];
    vi.spyOn(client, "dispatch").mockImplementation(async (command) => {
      if (command.type !== "run.interrupt") return real(command);
      interrupts.push(command);
      return { type: "run.interrupt", wasDuplicate: false };
    });
    await act(async () => buttonNamed(page, "Stop").click());
    expect(buttonNamed(page, "Stopping…")).toMatchObject({ disabled: true });
    // It answers: the Run ends, and nothing about the connection changes.
    const changed = vi.fn();
    const unsubscribe = client.subscribeConnectionsChanged(changed);
    await act(async () => void (await real(interrupts[0]!)));
    await vi.waitFor(() => expect(page.textContent).not.toContain("Stopping…"));
    expect(
      [...page.querySelectorAll("button")].map(({ textContent }) => textContent),
    ).not.toContain("Stop");
    expect(changed).not.toHaveBeenCalled();
    unsubscribe();
    // The task is given more work: a new Run, which has a Stop of its own. The preview's reply
    // waits on a timer that is held here, so the Run is still at work when it is stopped.
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    await act(async () => client.resumeThreadInputQueue(task));
    void real({
      type: "thread.sendMessage",
      threadId: ThreadIdSchema.parse(task),
      content: [{ type: "text", text: "One more thing" }],
      delivery: "queue",
      idempotencyKey: "chat-next-run",
    });
    const running = () =>
      client.getSnapshot().threads.find(({ id }) => id === task)?.status === "running";
    for (let step = 0; step < 50 && !(running() && page.textContent?.includes("Running")); step++)
      await act(async () => void (await vi.advanceTimersToNextTimerAsync()));
    expect(buttonNamed(page, "Stop")).toMatchObject({ disabled: false });
    await act(async () => buttonNamed(page, "Stop").click());
    vi.useRealTimers();
    expect(interrupts.map(({ runId }) => runId)).toHaveLength(2);
    expect(new Set(interrupts.map(({ runId }) => runId)).size).toBe(2);
  });

  it.each([
    [
      2,
      "You paused its messaging account. Its replies are held to be sent in order when it’s back. Messages sent while this is paused are not delivered. Resume its account in Messaging to go on.",
    ],
    [
      3,
      "You paused its messaging account. Its replies are held to be sent in order when it’s back. Messages sent while this is paused arrive when it’s back; one sent more than an hour before is answered that it came too late. Resume its account in Messaging to go on.",
    ],
    [
      4,
      "Paused because “On-call” needs attention. Its replies are held to be sent in order when it’s back. Messages sent while this is paused are not delivered. It says: Slack says the token was revoked. Fix that on its messaging account, then check it again.",
    ],
  ])(
    "says what a paused chat holds and what becomes of what is sent to it (chat %i)",
    async (n, sentence) => {
      host = chats();
      // #team speaks through Workshop: paused only once Workshop is.
      if (n === 2) await pauseWorkshop(host);
      const page = await mount(host, `${base}/${chat(n)}`);
      await vi.waitFor(() => expect(status(page)).toContain("Paused"));
      expect(status(page)).toContain(sentence);
      // Still connected: it can be disconnected; nothing claims it is active.
      expect(
        buttonNamed(
          page,
          `Disconnect “${n === 2 ? "Slack · #team" : n === 3 ? "iMessage" : "Slack · On-call"}”`,
        ),
      ).toBeTruthy();
      expect(status(page)).not.toContain("Not doing anything");
    },
  );

  it("says a reply whose delivery is unknown may have been sent, and offers no resend", async () => {
    host = chats();
    const page = await mount(host, `${base}/${chat(4)}`);
    await vi.waitFor(() =>
      expect(page.textContent).toContain(
        "1 reply may have been sent. Opensteer couldn’t confirm it arrived, so it won’t send it again.",
      ),
    );
    expect(page.textContent).not.toMatch(/failed/iu);
    expect(
      [...page.querySelectorAll("button")].some((b) =>
        /send again|resend it/iu.test(b.textContent ?? ""),
      ),
    ).toBe(false);
  });

  it("shows who can give an anyone chat work, without personal context", async () => {
    host = chats();
    const page = await mount(host, `${base}/${chat(2)}`);
    await vi.waitFor(() => expect(page.textContent).toContain("Anyone who can write in “#team”"));
    await accessShown(page);
    expect(page.textContent).toContain(
      "Anyone who can write there can give this agent work. Their tasks run without your personal context, in a folder of their own instead of your Agent home. That folder is not a wall: a task can still reach other files on that computer, as far as its safety mode allows.",
    );
    // Where its mode is chosen, it says what the people in #team can have it do.
    await pickMode(page, "auto");
    expect(page.textContent).toContain(
      "People in “#team” can have it act without asking you whenever the engine’s own safety check allows it. That can reach files outside its folder.",
    );
    await pickMode(page, "full-access");
    expect(page.textContent).toContain(
      "Never asks. People in “#team” can have it do anything on its computer that your user account can.",
    );
    expect(page.textContent).not.toContain("Opensteer checks each action");
  });

  it("quotes a channel name that looks like Opensteer words in Auto and Full access warnings", async () => {
    const scene = mockConnectedAgents("chats");
    host = new MockHostClient({
      latencyMs: 0,
      ...scene,
      connections: scene.connections.map((row) =>
        row.id === chat(2)
          ? {
              ...row,
              bridge: { ...row.bridge!, conversationName: "#Helper Disconnected" },
            }
          : row,
      ),
    });
    const page = await mount(host, `${base}/${chat(2)}`);
    await accessShown(page);
    await pickMode(page, "auto");
    await vi.waitFor(() =>
      expect(page.textContent).toContain(
        "People in “#Helper Disconnected” can have it act without asking you whenever the engine’s own safety check allows it. That can reach files outside its folder.",
      ),
    );
    await pickMode(page, "full-access");
    expect(page.textContent).toContain(
      "Never asks. People in “#Helper Disconnected” can have it do anything on its computer that your user account can.",
    );
  });

  it("says a chat's page could not be read when the read failed, never that it is gone", async () => {
    host = chats();
    Object.defineProperty(host.rpc, "connections.list", {
      value: vi.fn(async () => {
        throw new HostClientRequestError({ code: "internal", message: "down", status: 503 });
      }),
      configurable: true,
    });
    const page = await mount(host, `${base}/${chat(1)}`);
    await vi.waitFor(() =>
      expect(page.textContent).toContain("Couldn’t read your connected agents."),
    );
    expect(page.textContent).not.toContain(agentWords("agent.notFound"));
    expect(buttonNamed(page, "Try again")).toBeTruthy();
  });

  it("after a refresh fails on a chat's page read before, offers only Try again", async () => {
    host = chats();
    const changed: (() => void)[] = [];
    const subscribe = host.subscribeConnectionsChanged.bind(host);
    vi.spyOn(host, "subscribeConnectionsChanged").mockImplementation((listener) => {
      changed.push(listener);
      return subscribe(listener);
    });
    const page = await mount(host, `${base}/${chat(1)}`);
    await vi.waitFor(() => expect(page.textContent).toContain("Direct messages to"));
    Object.defineProperty(host.rpc, "connections.list", {
      value: vi.fn(async () => {
        throw new HostClientRequestError({ code: "internal", message: "down", status: 503 });
      }),
      configurable: true,
    });
    // Something changed on the Home: the page reads its list again, and that read fails.
    await act(async () => {
      for (const listener of changed) listener();
    });
    await vi.waitFor(() =>
      expect(page.textContent).toContain("Couldn’t read your connected agents."),
    );
    const enabled = [
      ...page.querySelectorAll<HTMLButtonElement | HTMLInputElement>("button, input"),
    ]
      .filter((control) => !control.disabled && !control.closest("fieldset[disabled]"))
      .map((control) => control.textContent || control.getAttribute("aria-label"));
    expect(enabled).toEqual(["Try again"]);
  });

  it("shows a chat none of a signed-in agent's identity lines", async () => {
    host = chats();
    const page = await mount(host, `${base}/${chat(2)}`);
    await vi.waitFor(() => expect(page.textContent).toContain("Anyone who can write in “#team”"));
    for (const id of [
      "agent.about.says",
      "agent.about.origin",
      "agent.about.originUnknown",
    ] as const)
      expect(page.textContent, id).not.toContain(agentWords(id));
    expect(page.textContent).not.toMatch(/Says it is|an app on this computer/u);
  });

  it("offers an anyone chat only what the Home says it may hold", async () => {
    host = chats();
    const page = await mount(host, `${base}/${chat(2)}`);
    await vi.waitFor(() => expect(page.textContent).toContain("Anyone who can write in “#team”"));
    await accessShown(page);
    // Only plugins: no everything, no device or profile, and nothing to say about tasks.
    expect(page.querySelector('input[value="everything"]')).toBeNull();
    expect(groups(page)).toEqual(["Plugins"]);
    expect(toggle(page, "Tasks")).toBeNull();
  });

  it("offers a chat for you alone everything a connected agent may hold", async () => {
    host = chats();
    const page = await mount(host, `${base}/${chat(1)}`);
    await vi.waitFor(() => expect(page.textContent).toContain("You, as “Tim”"));
    await accessShown(page);
    expect(page.querySelector('input[value="everything"]')).not.toBeNull();
    expect(groups(page)).toEqual(["Devices", "Plugins", "Browser profiles"]);
    expect(toggle(page, "Tasks")).toBeNull();
    // A chat has no direct actions: each of the four modes means something for its tasks.
    expect(modeChoices(page)).toEqual([
      "approval-required",
      "auto-accept-edits",
      "auto",
      "full-access",
    ]);
  });

  it("says why an ended chat ended and offers nothing that pretends to resume it", async () => {
    host = chats();
    const page = await mount(host, `${base}/${chat(5)}`);
    await vi.waitFor(() =>
      expect(page.textContent).toContain(
        "You disconnected it. To use it again, add the chat again on Messaging.",
      ),
    );
    const labels = [...page.querySelectorAll("button")].map((b) => b.textContent ?? "");
    expect(labels.some((label) => /resume|disconnect|stop$/iu.test(label))).toBe(false);
    expect(modes(page)).toBeNull();
  });

  it("previews a Home that can't be read: a chat's page says so, never that it is gone", async () => {
    host = new MockHostClient({ latencyMs: 0, ...mockConnectedAgents("chats-unreadable") });
    const page = await mount(host, `${base}/${chat(1)}`);
    await vi.waitFor(() =>
      expect(page.textContent).toContain("Couldn’t read your connected agents."),
    );
    expect(page.textContent).not.toContain("isn’t connected anymore");
    expect(buttonNamed(page, "Try again")).toBeTruthy();
  });

  it("says who can give a chat work when nobody is linked as you yet", async () => {
    host = chats();
    const page = await mount(host, `${base}/${chat(4)}`);
    await vi.waitFor(() => expect(page.textContent).toContain("You, once you add your account"));
    expect(page.textContent).toContain(
      "Opensteer doesn’t know which Slack account is yours yet. Add yours on Messaging; until then, nothing sent here gives this agent work.",
    );
  });

  it("says a chat ended with its account, and one ended for a reason this app doesn’t know as ended", async () => {
    const scene = mockConnectedAgents("chats");
    host = new MockHostClient({
      latencyMs: 0,
      ...scene,
      connections: scene.connections.map((row) =>
        row.id === chat(5)
          ? { ...row, bridge: { ...row.bridge!, endedBy: "newer" as never } }
          : row,
      ),
    });
    const dashboard = await host.rpc["channels.get"]({});
    if (!dashboard.ok) throw new Error("No messaging accounts");
    await host.dispatch({
      type: "channel.connection.status.set",
      connectionId: dashboard.data.connections.find(({ displayName }) => displayName === "On-call")!
        .id,
      status: "revoked",
      idempotencyKey: mutationIdempotencyKey("channel-remove"),
    });
    const page = await mount(host, `${base}/${chat(4)}`);
    await vi.waitFor(() =>
      expect(page.textContent).toContain(
        "Its messaging account was disconnected. To use it again, add the chat again on Messaging.",
      ),
    );
    act(() => root?.unmount());
    const other = await mount(host, `${base}/${chat(5)}`);
    await vi.waitFor(() => expect(other.textContent).toContain("This chat has ended."));
    expect(other.textContent).not.toContain("You disconnected it.");
  });

  it("says nothing when the Run had already ended, and reads the chat's list again", async () => {
    host = chats();
    const page = await mount(host, `${base}/${chat(1)}`);
    await vi.waitFor(() => expect(page.textContent).toContain("Summarize my week"));
    const real = host.dispatch.bind(host);
    vi.spyOn(host, "dispatch").mockImplementation(async (command) => {
      if (command.type !== "run.interrupt") return real(command);
      throw new HostClientRequestError({
        code: "conflict",
        message: "Run is already terminal",
        status: 409,
      });
    });
    const reads = vi.fn();
    const read = host.rpc["connections.list"];
    Object.defineProperty(host.rpc, "connections.list", {
      value: (input: Parameters<typeof read>[0]) => {
        reads();
        return read(input);
      },
      configurable: true,
    });
    await act(async () => buttonNamed(page, "Stop").click());
    await vi.waitFor(() => expect(reads).toHaveBeenCalled());
    expect(page.querySelector('[role="alert"]')).toBeNull();
  });

  it("says it couldn't confirm the task was stopped when the answer is lost", async () => {
    host = chats();
    const page = await mount(host, `${base}/${chat(1)}`);
    await vi.waitFor(() => expect(page.textContent).toContain("Summarize my week"));
    const real = host.dispatch.bind(host);
    vi.spyOn(host, "dispatch").mockImplementation(async (command) => {
      if (command.type !== "run.interrupt") return real(command);
      throw new HostTransportError("timed-out");
    });
    await act(async () => buttonNamed(page, "Stop").click());
    await vi.waitFor(() =>
      expect(page.querySelector('[role="alert"]')?.textContent).toContain(
        "Couldn't confirm the task was stopped.",
      ),
    );
    expect(buttonNamed(page, "Stop").disabled).toBe(false);
  });

  it("says why a task could not be stopped, and keeps its Stop", async () => {
    host = chats();
    const page = await mount(host, `${base}/${chat(1)}`);
    await vi.waitFor(() => expect(page.textContent).toContain("Summarize my week"));
    const real = host.dispatch.bind(host);
    vi.spyOn(host, "dispatch").mockImplementation(async (command) => {
      if (command.type !== "run.interrupt") return real(command);
      throw new HostClientRequestError({ code: "unavailable", message: "down", status: 503 });
    });
    await act(async () => buttonNamed(page, "Stop").click());
    await vi.waitFor(() => expect(page.querySelector('[role="alert"]')?.textContent).toBeTruthy());
    expect(page.querySelector('[role="alert"]')?.textContent).not.toContain("down");
    expect(buttonNamed(page, "Stop")).toBeTruthy();
  });

  it("saves an anyone chat's safety mode and then a plugin, refusing neither", async () => {
    host = chats();
    const dispatch = vi.spyOn(host, "dispatch");
    const page = await mount(host, `${base}/${chat(2)}`);
    await vi.waitFor(() => expect(page.textContent).toContain("Disconnect “Slack · #team”"));
    await accessShown(page);
    await pickMode(page, "auto");
    await vi.waitFor(() =>
      expect(dispatch).toHaveBeenCalledWith(
        expect.objectContaining({ type: "connection.update", accessMode: "auto" }),
      ),
    );
    expect(page.querySelector('[role="alert"]')).toBeNull();
    await vi.waitFor(() => expect(chosenMode(page)).toBe("auto"));
    const linear = [...page.querySelectorAll<HTMLButtonElement>(".rule-fold > button")].find(
      ({ textContent }) => textContent?.includes("Linear"),
    )!;
    await act(async () => linear.click());
    await act(async () =>
      linear.parentElement!.querySelector<HTMLInputElement>('input[role="switch"]')!.click(),
    );
    await vi.waitFor(() =>
      expect(dispatch).toHaveBeenLastCalledWith(
        expect.objectContaining({
          type: "connection.update",
          grant: expect.objectContaining({
            scope: "selected",
            tasks: true,
            resources: [expect.objectContaining({ kind: "plugin" })],
          }),
        }),
      ),
    );
    expect(page.querySelector('[role="alert"]')).toBeNull();
  });

  it("narrows a chat that could do everything to what you choose, keeping its tasks", async () => {
    const scene = mockConnectedAgents("chats");
    host = new MockHostClient({
      latencyMs: 0,
      ...scene,
      connections: scene.connections.map((row) =>
        row.id === chat(1) ? { ...row, grant: { scope: "everything" as const } } : row,
      ),
    });
    const dispatch = vi.spyOn(host, "dispatch");
    const page = await mount(host, `${base}/${chat(1)}`);
    await vi.waitFor(() => expect(page.textContent).toContain("Disconnect “Slack”"));
    await accessShown(page);
    await act(async () => page.querySelector<HTMLInputElement>('input[value="selected"]')!.click());
    await act(async () => buttonNamed(page, "Limit").click());
    await vi.waitFor(() =>
      expect(dispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "connection.update",
          grant: { scope: "selected", tasks: true, resources: [] },
        }),
      ),
    );
    expect(page.querySelector('[role="alert"]')).toBeNull();
  });

  it("offers no plugins where the chat's shape does not", async () => {
    const scene = mockConnectedAgents("chats");
    host = new MockHostClient({
      latencyMs: 0,
      ...scene,
      connections: scene.connections.map((row) =>
        row.id === chat(3)
          ? {
              ...row,
              bridge: {
                ...row.bridge!,
                grantShape: { everything: false, resources: [], tasks: "required" as const },
              },
            }
          : row,
      ),
    });
    const page = await mount(host, `${base}/${chat(3)}`);
    await vi.waitFor(() => expect(page.textContent).toContain("Disconnect “iMessage”"));
    await accessShown(page);
    expect(groups(page)).toEqual([]);
  });

  it("offers Remove from list on an ended chat only, never on a live or paused one", async () => {
    host = chats();
    for (const [n, removable] of [
      [1, false],
      [2, false],
      [3, false],
      [4, false],
      [5, true],
    ] as const) {
      const page = await mount(host, `${base}/${chat(n)}`);
      await vi.waitFor(() => expect(page.textContent).toContain("Where"));
      expect(
        [...page.querySelectorAll("button")].some((b) => b.textContent === "Remove from list"),
        `chat ${n}`,
      ).toBe(removable);
      act(() => root?.unmount());
    }
  });

  it("says a chat is at work when its page lists a task running, from that one list", async () => {
    host = chats();
    const page = await mount(host, `${base}/${chat(1)}`);
    await vi.waitFor(() => expect(page.textContent).toContain("Summarize my week"));
    expect(status(page)).not.toContain("Not doing anything");
    expect(status(page)).toContain("Summarize my week");
  });
});
