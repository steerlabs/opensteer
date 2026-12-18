// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useNavigate, type NavigateFunction } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { threadPlacementOptions, type HostSnapshot } from "@opensteer/client/host";
import { MockHostClient } from "@opensteer/client/mock";

/*
 * How Settings → AI could show another computer's accounts than the reader thinks:
 * - it opens on the computer whose random id sorts first, or stays there once the rest load;
 * - a link from the composer, or the next one, is ignored;
 * - the choice, its state or the way between two computers is missing or goes to the wrong one;
 * - Model servers and Background models don't say which computer they are about.
 */

const shell = vi.hoisted(() => ({ current: null as unknown, hereId: null as string | null }));
vi.mock("../../app-shell.js", () => ({ useShell: () => shell.current }));
vi.mock("../../computers/here.js", () => ({ useHereId: () => shell.hereId }));

const { AiEnginesSection } = await import("./ai-engines.js");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
const clients: MockHostClient[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  for (const client of clients.splice(0)) client.dispose();
  document.body.replaceChildren();
  shell.hereId = null;
});

type Machine = HostSnapshot["machines"][number];
type Environment = HostSnapshot["environments"][number];

const mainId = "env_00000000-0000-4000-8000-000000000001";
const studioId = "env_00000000-0000-4000-8000-000000000002";
const macBookId = "env_00000000-0000-4000-8000-000000000003";
const runners = {
  main: "rnr_11111111-1111-4111-8111-111111111111",
  studio: "rnr_44444444-4444-4444-8444-444444444444",
  macBook: "rnr_33333333-3333-4333-8333-333333333333",
};

interface Setup {
  readonly here?: string;
  readonly link?: string;
  /** The computers as the Home sends them: by default the main one last. */
  readonly only?: readonly string[];
  readonly environment?: (environment: Environment) => Environment;
  readonly machine?: (machine: Machine) => Machine;
}

async function mount({
  here,
  link,
  only = [macBookId, studioId, mainId],
  environment = (value) => value,
  machine = (value) => value,
}: Setup = {}) {
  const client = new MockHostClient();
  clients.push(client);
  shell.hereId = here ?? null;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  let navigate: NavigateFunction | undefined;
  function Page() {
    navigate = useNavigate();
    return <AiEnginesSection />;
  }
  const render = async (sent: readonly string[]) => {
    const snapshot = client.getSnapshot();
    const environments = sent.map((id) =>
      environment(snapshot.environments.find((candidate) => candidate.id === id)!),
    );
    shell.current = {
      addHarnessAccount: vi.fn(),
      hostClient: client,
      openHarnessAuthentication: vi.fn(),
      placements: threadPlacementOptions(environments, snapshot.harnesses),
      snapshot: { ...snapshot, environments, machines: snapshot.machines.map(machine) },
    };
    await act(async () =>
      root.render(
        <MemoryRouter initialEntries={[`/settings/ai${link ? `?location=${link}` : ""}`]}>
          <Page />
        </MemoryRouter>,
      ),
    );
  };
  await render(only);
  const select = () => container.querySelector<HTMLSelectElement>('select[aria-label="Computer"]');
  const group = (id: string) => container.querySelector(`section[aria-labelledby="${id}"]`);
  return {
    container,
    detail: () =>
      group("settings-ai-accounts")?.querySelector(".settings-group__detail")?.textContent ?? null,
    choose: async (id: string) =>
      act(async () => {
        select()!.value = id;
        select()!.dispatchEvent(new Event("change", { bubbles: true }));
      }),
    follow: async (id: string) => act(async () => navigate?.(`/settings/ai?location=${id}`)),
    note: () => group("background-models")?.querySelector(".settings-footnote")?.textContent,
    options: () => [...(select()?.options ?? [])].map(({ text }) => text),
    render,
    select,
    servers: () =>
      group("settings-model-servers")?.querySelector(".settings-engine__status")?.textContent ??
      null,
    shortcut: () =>
      container.querySelector<HTMLButtonElement>(".settings-group__detail .settings-link"),
  };
}

const away = (id: string) => (value: Environment) =>
  value.id === id
    ? { ...value, can: { executeTasks: false }, connected: false, status: "disconnected" as const }
    : value;
/** The computer as its Home reports it once its Run tasks switch is off. */
const tasksOff = (...ids: readonly string[]): Pick<Setup, "environment" | "machine"> => ({
  environment: (value) =>
    ids.includes(value.id) ? { ...value, can: { executeTasks: false } } : value,
  machine: (value) => {
    const off = ids.some((id) => value.id === (id === studioId ? runners.studio : runners.macBook));
    return off && value.access
      ? {
          ...value,
          access: { ...value.access, policy: { ...value.access.policy, agents: false } },
          capabilities: value.capabilities?.map((entry) =>
            entry.id === "agents"
              ? { ...entry, allowed: false, reason: { kind: "access-off" as const } }
              : entry,
          ),
        }
      : value;
  },
});

describe("the computer Settings → AI opens on", () => {
  it("is the main one though the Home sent another first", async () => {
    const page = await mount();
    expect(page.select()?.value).toBe(mainId);
    expect(page.options()).toEqual(["Mac mini (Main)", "Alex's MacBook Pro", "Studio iMac"]);
    expect(page.container.textContent).toContain("OpenRouter");
    expect(page.container.textContent).not.toContain("Work location");
  });

  it("is the main one when computers load after the page, whichever arrives first", async () => {
    const page = await mount({ only: [] });
    expect(page.container.textContent).toContain("No computer is attached to this Opensteer yet.");
    await page.render([macBookId]);
    await page.render([macBookId, studioId, mainId]);
    expect(page.select()?.value).toBe(mainId);
    expect(page.detail()).toBe("Main computer · Online");
  });

  it("is the one a link names, until the person picks another or follows the next link", async () => {
    const page = await mount({ link: studioId });
    expect(page.select()?.value).toBe(studioId);
    await page.choose(macBookId);
    expect(page.select()?.value).toBe(macBookId);
    await page.follow(mainId);
    expect(page.select()?.value).toBe(mainId);
    await page.follow(studioId);
    expect(page.select()?.value).toBe(studioId);
  });

  it("opens on an offline Cloud Computer main computer and keeps its offline guidance", async () => {
    const page = await mount({
      environment: (value) =>
        value.id === mainId
          ? {
              ...value,
              can: { executeTasks: false },
              connected: false,
              managedWorkspace: true,
              status: "disconnected",
            }
          : value,
    });
    expect(page.select()?.value).toBe(mainId);
    expect(page.detail()).toBe("Main computer · Offline");
    expect(page.container.textContent).toContain("Cloud Computer is offline");
  });

  it("can be one whose tasks were turned off, which says so", async () => {
    const page = await mount({ ...tasksOff(studioId), link: studioId });
    expect(page.select()?.value).toBe(studioId);
    expect(page.options()).toContain("Studio iMac · Tasks turned off");
    expect(page.detail()).toBe("Tasks turned off");
    await page.choose(mainId);
    expect(page.options()).toEqual(["Mac mini (Main)", "Alex's MacBook Pro"]);
  });

  it("closes computer-specific dialogs when navigation changes computers", async () => {
    const page = await mount({ link: macBookId });
    const addServer = [...page.container.querySelectorAll("button")].find(
      (button) => button.textContent === "Add a server",
    );
    expect(addServer).toBeDefined();
    await act(async () => addServer?.click());
    expect(document.querySelector('[aria-labelledby="add-model-server-title"]')).not.toBeNull();

    // Browser Back/Forward changing ?location= closes the open server dialog so a
    // check run on one computer can never be submitted against another.
    await page.follow(mainId);
    expect(page.select()?.value).toBe(mainId);
    expect(document.querySelector('[aria-labelledby="add-model-server-title"]')).toBeNull();

    // Navigating back to the first computer keeps the dialog closed.
    await page.follow(macBookId);
    expect(document.querySelector('[aria-labelledby="add-model-server-title"]')).toBeNull();
  });
});

describe("choosing between computers", () => {
  it("says which one it is showing down the whole page", async () => {
    const page = await mount({ environment: away(studioId) });
    expect(page.detail()).toBe("Main computer · Online");
    expect(page.servers()).toBe("On Mac mini");
    const note = "Runs on Mac mini (Main). Ask your agent to change these.";
    expect(page.note()).toBe(note);

    await page.choose(studioId);
    expect(page.options()).toContain("Studio iMac · Offline");
    expect(page.detail()).toBe("Offline");
    expect(page.note()).toBe(note);
    expect(page.container.textContent).not.toContain("Ready");

    await page.choose(macBookId);
    expect(page.servers()).toBe("On Alex's MacBook Pro");
    expect(page.shortcut()).toBeNull();
  });

  it("goes to this Mac and back in one press each", async () => {
    const page = await mount({ here: runners.macBook });
    expect(page.options()).toEqual([
      "Mac mini (Main)",
      "Alex's MacBook Pro (This Mac)",
      "Studio iMac",
    ]);
    const link = page.shortcut();
    expect(link?.textContent).toBe("Switch to this Mac");
    await act(async () => link?.click());
    expect(page.select()?.value).toBe(macBookId);
    expect(page.detail()).toBe("This Mac · Online · Back to Main");
    // The same button stays, so a keyboard keeps its place.
    expect(page.shortcut()).toBe(link);
    await act(async () => link?.click());
    expect(page.select()?.value).toBe(mainId);
    expect(page.detail()).toBe("Main computer · Online · Switch to this Mac");

    await page.choose(studioId);
    expect(page.shortcut()?.textContent).toBe("Switch to this Mac");
  });

  it("calls a Windows computer this computer", async () => {
    const page = await mount({
      here: runners.macBook,
      machine: (value) =>
        value.id === runners.macBook && value.device
          ? { ...value, device: { ...value.device, platform: "windows" } }
          : value,
    });
    expect(page.options()).toContain("Alex's MacBook Pro (This computer)");
    expect(page.shortcut()?.textContent).toBe("Switch to this computer");
  });

  it("offers no shortcut on the main computer", async () => {
    const page = await mount({ here: runners.main });
    expect(page.shortcut()).toBeNull();
    await page.choose(macBookId);
    expect(page.shortcut()).toBeNull();
  });
});

describe("only the main computer running tasks", () => {
  it("says nothing more on that computer or in a browser", async () => {
    for (const here of [runners.main, undefined]) {
      const page = await mount({ ...tasksOff(studioId, macBookId), ...(here ? { here } : {}) });
      expect(page.select()).toBeNull();
      expect(page.detail()).toBeNull();
      expect(page.servers()).toBeNull();
      expect(page.note()).toBe("Ask your agent to change these.");
    }
  });

  it("says whose accounts these are from another computer", async () => {
    const page = await mount({ ...tasksOff(studioId, macBookId), here: runners.macBook });
    expect(page.select()).toBeNull();
    expect(page.detail()).toBe("On Mac mini (Main)");
    expect(page.shortcut()).toBeNull();
    expect(page.servers()).toBe("On Mac mini");
    expect(page.note()).toBe("Runs on Mac mini (Main). Ask your agent to change these.");
  });
});
