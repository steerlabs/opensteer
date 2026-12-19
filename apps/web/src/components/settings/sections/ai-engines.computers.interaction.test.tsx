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
 * - the choice or its state is missing, or goes to the wrong one;
 * - Refresh all asks another computer, or is answered from what was read a moment ago;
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
  readonly starting?: readonly string[];
}

async function mount({
  here,
  link,
  only = [macBookId, studioId, mainId],
  environment = (value) => value,
  machine = (value) => value,
  starting = [],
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
      startingEnvironmentIds: new Set(starting),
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
  const tabs = () => [...container.querySelectorAll<HTMLButtonElement>("button.ai-computer")];
  const group = (id: string) => container.querySelector(`section[aria-labelledby="${id}"]`);
  const named = (button: Element) => button.textContent ?? "";
  return {
    client,
    container,
    /** The computer shown, as its tab names it. */
    chosen: () =>
      tabs()
        .filter((tab) => tab.getAttribute("aria-pressed") === "true")
        .map(named),
    choose: async (name: string) =>
      act(async () =>
        tabs()
          .find((tab) => named(tab).startsWith(name))!
          .click(),
      ),
    follow: async (id: string) => act(async () => navigate?.(`/settings/ai?location=${id}`)),
    note: () => group("background-models")?.querySelector(".settings-footnote")?.textContent,
    options: () => tabs().map(named),
    render,
    /** Where a model server would be looked for, once Model servers is open. */
    servers: async () => {
      const item = [...container.querySelectorAll<HTMLButtonElement>(".ai-rail__item")].find(
        (candidate) => candidate.textContent?.startsWith("Model servers"),
      );
      if (!item) return null;
      await act(async () => item.click());
      return container.querySelector(".ai-detail .ai-detail__facts")?.textContent ?? null;
    },
    /** The one computer there is to show, with nothing to choose. */
    only: () => container.querySelector("p.ai-computer")?.textContent ?? null,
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
    expect(page.chosen()).toEqual(["Mac mini (Main)"]);
    expect(page.options()).toEqual(["Mac mini (Main)", "Alex's MacBook Pro", "Studio iMac"]);
    expect(page.container.textContent).toContain("OpenRouter");
    expect(page.container.textContent).not.toContain("Work location");
  });

  it("is the main one when computers load after the page, whichever arrives first", async () => {
    const page = await mount({ only: [] });
    expect(page.container.textContent).toContain("No computer is attached to this Opensteer yet.");
    await page.render([macBookId]);
    await page.render([macBookId, studioId, mainId]);
    expect(page.chosen()).toEqual(["Mac mini (Main)"]);
  });

  it("is the one a link names, until the person picks another or follows the next link", async () => {
    const page = await mount({ link: studioId });
    expect(page.chosen()).toEqual(["Studio iMac"]);
    await page.choose("Alex's MacBook Pro");
    expect(page.chosen()).toEqual(["Alex's MacBook Pro"]);
    await page.follow(mainId);
    expect(page.chosen()).toEqual(["Mac mini (Main)"]);
    await page.follow(studioId);
    expect(page.chosen()).toEqual(["Studio iMac"]);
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
    expect(page.chosen()[0]).toMatch(/Main/);
    expect(page.chosen()[0]).toMatch(/Offline/);
    expect(page.container.textContent).toContain("Cloud Computer is offline");
  });

  it("can be one whose tasks were turned off, which says so", async () => {
    const page = await mount({ ...tasksOff(studioId), link: studioId });
    expect(page.chosen()).toEqual(["Studio iMac · Tasks turned off"]);
    await page.choose("Mac mini");
    expect(page.options()).toEqual(["Mac mini (Main)", "Alex's MacBook Pro"]);
  });

  it("closes computer-specific dialogs when navigation changes computers", async () => {
    const page = await mount({ link: macBookId });
    await page.servers();
    const addServer = [...page.container.querySelectorAll("button")].find(
      (button) => button.textContent === "Add a server",
    );
    expect(addServer).toBeDefined();
    await act(async () => addServer?.click());
    expect(document.querySelector('[aria-labelledby="add-model-server-title"]')).not.toBeNull();

    // Browser Back/Forward changing ?location= closes the open server dialog so a
    // check run on one computer can never be submitted against another.
    await page.follow(mainId);
    expect(page.chosen()).toEqual(["Mac mini (Main)"]);
    expect(document.querySelector('[aria-labelledby="add-model-server-title"]')).toBeNull();

    // Navigating back to the first computer keeps the dialog closed.
    await page.follow(macBookId);
    expect(document.querySelector('[aria-labelledby="add-model-server-title"]')).toBeNull();
  });
});

describe("choosing between computers", () => {
  it("says which one it is showing down the whole page", async () => {
    const page = await mount({ environment: away(studioId) });
    expect(await page.servers()).toBe("On Mac mini");
    const note = "Runs on Mac mini (Main). Ask your agent to change these.";
    expect(page.note()).toBe(note);

    await page.choose("Studio iMac");
    expect(page.chosen()).toEqual(["Studio iMac · Offline"]);
    expect(page.note()).toBe(note);
    expect(page.container.textContent).not.toContain("Ready");

    await page.choose("Alex's MacBook Pro");
    expect(await page.servers()).toBe("On Alex's MacBook Pro");
  });

  it("says a computer that is being started is starting, not offline", async () => {
    const page = await mount({ environment: away(studioId), starting: [studioId] });
    expect(page.options()).toContain("Studio iMac · Starting");
  });

  it("names the one the person is at", async () => {
    const page = await mount({ here: runners.macBook });
    expect(page.options()).toEqual([
      "Mac mini (Main)",
      "Alex's MacBook Pro (This Mac)",
      "Studio iMac",
    ]);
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
  });

  it("leads to the computers themselves", async () => {
    const page = await mount();
    const link = page.container.querySelector<HTMLAnchorElement>('a[href="/settings/devices"]');
    expect(link?.textContent).toBe("Computers");
  });
});

describe("Refresh all", () => {
  const refreshButton = (container: HTMLElement) =>
    [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent === "Refresh all",
    );

  it("asks every account on the computer shown again, past the Home's freshness floor", async () => {
    const page = await mount({ link: macBookId });
    const gate = Promise.withResolvers<void>();
    const original = page.client.rpc;
    const refresh = vi.fn(async (input: { environmentId: string }) => {
      await gate.promise;
      return original["harness.catalog.refresh"](input as never);
    });
    Object.defineProperty(page.client, "rpc", {
      value: new Proxy(original, {
        get: (target, key) =>
          key === "harness.catalog.refresh" ? refresh : Reflect.get(target, key),
      }),
    });

    await act(async () => refreshButton(page.container)!.click());
    expect(refresh).toHaveBeenCalledExactlyOnceWith({ environmentId: macBookId, force: true });
    // It waits by itself; the rest of the page stays usable.
    expect(refreshButton(page.container)!.disabled).toBe(true);
    expect(
      page.container
        .querySelector<HTMLInputElement>(".ai-detail .switch")!
        .hasAttribute("aria-disabled"),
    ).toBe(false);
    await act(async () => gate.resolve());
    expect(refreshButton(page.container)!.disabled).toBe(false);
  });

  it("says when the computer was last asked, by its oldest answer", async () => {
    const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
    const page = await mount({
      environment: (value) => ({
        ...value,
        harnessCatalogs: value.harnessCatalogs.map((catalog, index) => ({
          ...catalog,
          capturedAt: ago(index === 1 ? 7 : 2),
        })),
      }),
    });
    expect(page.container.querySelector(".ai-bar__checked")?.textContent).toBe("Checked 7m ago");
  });

  it("is not offered for an offline computer's accounts to fail at", async () => {
    const page = await mount({ environment: away(studioId), link: studioId });
    expect(refreshButton(page.container)!.disabled).toBe(true);
  });
});

describe("only the main computer running tasks", () => {
  it("names it, with nothing to choose", async () => {
    const page = await mount({ ...tasksOff(studioId, macBookId), here: runners.macBook });
    expect(page.options()).toEqual([]);
    expect(page.only()).toBe("Mac mini (Main)");
    expect(page.note()).toBe("Runs on Mac mini (Main). Ask your agent to change these.");
  });
});
