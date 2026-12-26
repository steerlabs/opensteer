// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createId } from "@opensteer/core";
import {
  desktopRefusal,
  DeploymentAccessSnapshotSchema,
  type DeploymentAccessDeployment,
  type OpensteerDesktopBridge,
} from "@opensteer/protocol/desktop";
import { ComputerFactsStore } from "../../desktop/computer-facts.js";
import { DesktopChooser } from "./desktop-entry.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | null = null;
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.replaceChildren();
});

const unanswered = () => new Promise<never>(() => undefined);

function place(overrides: Partial<DeploymentAccessDeployment> = {}) {
  return {
    id: createId("deployment"),
    name: "Lab server",
    kind: "personal",
    access: "native",
    activeOrigin: "https://lab.example.test",
    canonicalOrigin: "https://lab.example.test",
    routes: [{ kind: "canonical", origin: "https://lab.example.test", selected: true }],
    lastUsedAt: null,
    onThisComputer: false,
    availableActions: ["select"],
    failure: null,
    source: "manual",
    status: "idle",
    statusInfo: { status: "ready", reason: null },
    ...overrides,
  };
}

async function mount(
  deployments: readonly ReturnType<typeof place>[],
  account: {
    readonly available?: boolean;
    readonly status?: "signed-in" | "signed-out" | "error";
    readonly detail?: string;
  } = {},
  options: {
    readonly select?: () => Promise<undefined>;
    readonly opensItself?: (deploymentId: string) => boolean;
    readonly selected?: string;
    readonly mainComputer?: object;
  } = {},
) {
  const snapshotOf = (deployments: readonly ReturnType<typeof place>[]) =>
    DeploymentAccessSnapshotSchema.parse({
      account: {
        available: account.available ?? true,
        status: account.status ?? "signed-in",
        detail: account.detail,
      },
      deployments,
      directoryFailure: null,
      personalAccountLink: {
        account: null,
        deploymentId: null,
        displayName: null,
        status: "unavailable",
        unlinkStep: null,
      },
      personalSetup: null,
      revision: 1,
      selectedDeploymentId:
        deployments.find(({ id, status }) => status === "connected" || id === options.selected)
          ?.id ?? null,
      unavailable: [],
      ...(options.mainComputer ? { mainComputer: options.mainComputer } : {}),
    });
  const select = vi.fn(options.select ?? (async () => undefined));
  const checkDeployments = vi.fn(async () => undefined);
  const signIn = vi.fn(async () => undefined);
  const retry = vi.fn(async () => undefined);
  const bridge = { select, checkDeployments, signIn, retry } as unknown as OpensteerDesktopBridge;
  root = createRoot(document.body.appendChild(document.createElement("div")));
  const places = {
    bridge,
    facts: new ComputerFactsStore(unanswered),
    onAddPlace: vi.fn(),
  };
  const show = (deployments: readonly ReturnType<typeof place>[]) =>
    act(async () =>
      root?.render(
        <DesktopChooser
          error={null}
          opensItself={options.opensItself}
          places={{ ...places, snapshot: snapshotOf(deployments) }}
        />,
      ),
    );
  await show(deployments);
  return { select, checkDeployments, signIn, retry, show };
}

const buttons = () =>
  [...document.querySelectorAll<HTMLButtonElement>("button")].map((button) => button.textContent);
const button = (label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>("button")].find(
    (item) => item.textContent === label,
  );
async function click(selector: string) {
  const target = document.querySelector<HTMLButtonElement>(selector);
  expect(target).not.toBeNull();
  await act(async () => target!.click());
}

describe("a saved sign-in that can't be read", () => {
  const unread = { available: false, status: "error" } as const;

  it("can be read again from a list with nothing selected", async () => {
    const account = { source: "account" } as const;
    const fixture = await mount(
      [place(account), place({ ...account, id: createId("deployment"), name: "Studio" })],
      unread,
    );
    // Failure mode: a list of computers that won't open, and no sign-in to press.
    await act(async () => button("Sign inSign in to open Opensteer")!.click());
    expect(fixture.signIn).toHaveBeenCalledOnce();
  });

  it("stands in the way of no Opensteer that opens without it", async () => {
    const own = place({ source: "this-device", onThisComputer: true });
    const fixture = await mount([own], unread);
    await act(async () => button("Open")!.click());
    expect(fixture.select).toHaveBeenCalledWith({ deploymentId: own.id });
  });
});

describe("an account with one Opensteer", () => {
  it("is never a list: a place that is ready opens by itself, with nothing to press", async () => {
    const lab = place({ computer: "Studio Mac" });
    const fixture = await mount([lab], {}, { select: unanswered });
    expect(fixture.select).toHaveBeenCalledExactlyOnceWith({ deploymentId: lab.id });
    expect(document.querySelector("h1")?.textContent).toBe("Opening Opensteer…");
    expect(document.body.textContent).toContain("Your agents run on Studio Mac.");
    expect(buttons()).toEqual([]);
    expect(document.querySelector("ul.place-list")).toBeNull();
    expect(document.body.textContent).not.toMatch(/Choose|Switch|Your Opensteers/u);
  });

  it("opens by itself only once: after that failed, Open tries again", async () => {
    const lab = place({ computer: "Studio Mac" });
    const fixture = await mount([lab], {}, { select: () => Promise.reject(new Error("private")) });
    expect(fixture.select).toHaveBeenCalledOnce();
    expect(document.querySelector("h1")?.textContent).toBe("Open Opensteer");
    expect(document.body.textContent).toContain("Your agents run on Studio Mac.");
    expect(document.body.textContent).not.toContain("private");
    expect(buttons()).toEqual(["Open"]);
    await act(async () => button("Open")!.click());
    expect(fixture.select).toHaveBeenCalledTimes(2);
  });

  it("never says the Opensteer's own name of the computer it runs on, which stays after a move", async () => {
    const moved = place({ name: "Alex’s MacBook Pro (2)", source: "account" });
    const elsewhere = { deploymentId: moved.id, kind: "cloud", name: "Cloud Computer" } as const;
    for (const [known, says] of [
      [{ elsewhere }, "Your agents run on your Cloud Computer."],
      [{ elsewhere: null }, null],
    ] as const) {
      const main = { accountKnown: true, here: "none", hereName: null, online: true } as const;
      await mount([moved], {}, { mainComputer: { ...main, ...known }, opensItself: () => false });
      const text = document.body.textContent!;
      expect(text).not.toContain("Alex’s MacBook Pro");
      if (says) expect(text).toContain(says);
      else expect(text).not.toContain("Your agents run on");
      act(() => root?.unmount());
      document.body.replaceChildren();
    }
  });

  it("waits to be asked when the window says this place doesn't open by itself", async () => {
    const lab = place();
    const fixture = await mount([lab], {}, { opensItself: () => false });
    expect(fixture.select).not.toHaveBeenCalled();
    expect(document.querySelector("h1")?.textContent).toBe("Open Opensteer");
    await act(async () => button("Open")!.click());
    expect(fixture.select).toHaveBeenCalledExactlyOnceWith({ deploymentId: lab.id });
  });

  it("says why it can't open now, with Check again and Open anyway", async () => {
    const lab = place({
      statusInfo: { status: "attention", reason: "This server did not answer." },
    });
    const fixture = await mount([lab]);
    expect(document.querySelector("h1")?.textContent).toBe("Opensteer isn’t available right now");
    expect(document.body.textContent).toContain("This server did not answer.");
    expect(buttons()).toEqual(["Try again", "Open anyway"]);
    await act(async () => button("Try again")!.click());
    expect(fixture.checkDeployments).toHaveBeenCalled();
    await act(async () => button("Open anyway")!.click());
    expect(fixture.select).toHaveBeenCalledWith({ deploymentId: lab.id });
  });

  it("asks a signed-out person to sign in, never calling the computer offline", async () => {
    const fixture = await mount(
      [
        place({
          computer: "Alex’s MacBook Pro",
          source: "account",
          statusInfo: { status: "attention", reason: "Sign in to see this computer." },
        }),
      ],
      { status: "error", detail: "Your Opensteer account authorization expired. Sign in again." },
    );
    expect(document.body.textContent).not.toMatch(/offline|did not answer/iu);
    expect(document.querySelector("h1")?.textContent).toBe("Sign in to open Opensteer");
    expect(document.body.textContent).toContain("Your agents run on Alex’s MacBook Pro.");
    expect(buttons()).toEqual(["Sign in"]);
    await act(async () => button("Sign in")!.click());
    expect(fixture.signIn).toHaveBeenCalledOnce();
  });
});

describe("a legacy account with two or more Opensteers that can open", () => {
  it("asks which one to open, in one list named by the question", async () => {
    await mount([place(), place({ name: "Studio server" })]);
    expect(document.querySelector("h1")?.textContent).toBe("Choose which Opensteer to open");
    const list = document.querySelector("ul.place-list");
    expect(list?.getAttribute("aria-label")).toBe("Choose which Opensteer to open");
    expect([...list!.querySelectorAll(".place-row__name")].map((name) => name.textContent)).toEqual(
      ["Lab server", "Studio server"],
    );
    expect(document.body.textContent).not.toMatch(/Switch|Your Opensteers|Add a computer/u);
  });

  it("opens a ready one on one click", async () => {
    const lab = place();
    const fixture = await mount([lab, place({ name: "Studio server" })]);
    await click("ul.place-list .place-row");
    expect(fixture.select).toHaveBeenCalledWith({ deploymentId: lab.id });
  });

  it("lets an unanswered one explain itself first, and still open", async () => {
    const lab = place({
      statusInfo: { status: "attention", reason: "This server did not answer." },
    });
    const fixture = await mount([lab, place({ name: "Studio server" })]);
    await click("ul.place-list .place-row");
    expect(fixture.select).not.toHaveBeenCalled();
    expect(document.querySelector(".place-row__explain p")?.textContent).toBe(
      "This server did not answer.",
    );
    expect(
      [...document.querySelectorAll(".place-row__actions button")].map(
        (action) => action.textContent,
      ),
    ).toEqual(["Open anyway", "Try again"]);
    await click(".place-row__actions button");
    expect(fixture.select).toHaveBeenCalledWith({ deploymentId: lab.id });
  });

  it("asks once for the one that was picked, also when it is the only one left by then", async () => {
    const [lab, studio] = [place(), place({ name: "Studio server" })];
    const answer = Promise.withResolvers<undefined>();
    const fixture = await mount([lab, studio], {}, { select: () => answer.promise });
    await click("ul.place-list .place-row");
    await fixture.show([lab]);
    expect(fixture.select).toHaveBeenCalledExactlyOnceWith({ deploymentId: lab.id });
    await act(async () => answer.reject(new Error("private")));
    // A second question would have been answered in place of the first, and its refusal lost.
    expect(document.querySelector('[role="alert"]')).not.toBeNull();
    expect(fixture.select).toHaveBeenCalledOnce();
    expect(buttons()).toEqual(["Open"]);
  });

  it("lets go of a refused try at one that is gone, so the one that is left opens", async () => {
    const lab = place({ availableActions: ["select", "retry"] });
    const studio = place({ name: "Studio server" });
    const fixture = await mount([lab, studio], {}, { selected: lab.id });
    fixture.retry.mockRejectedValueOnce(new Error("private"));
    await click("ul.place-list .place-row.is-current");
    expect(fixture.retry).toHaveBeenCalledOnce();
    expect(document.querySelector('[role="alert"]')).not.toBeNull();
    await fixture.show([studio]);
    expect(fixture.select).toHaveBeenCalledExactlyOnceWith({ deploymentId: studio.id });
  });

  describe("what opening one says when it can't", () => {
    async function openFirst(failure: unknown) {
      const fixture = await mount([place(), place({ name: "Studio server" })]);
      fixture.select.mockImplementationOnce(async () => Promise.reject(failure));
      await click("ul.place-list .place-row");
      for (let flush = 0; flush < 3; flush += 1) await act(async () => undefined);
      expect(fixture.select).toHaveBeenCalledTimes(1);
      return document.querySelector('[role="alert"]')?.textContent ?? null;
    }

    it("names the Opensteer that left the account while the open waited its turn", async () => {
      expect(await openFirst(desktopRefusal("Lab server is no longer in your account."))).toBe(
        "Lab server is no longer in your account.",
      );
    });

    it("says this computer is still finishing another change", async () => {
      const words =
        "Opensteer is still finishing another change on this Mac. Try again in a moment.";
      expect(await openFirst(desktopRefusal(words))).toBe(words);
    });

    it("never shows a fault's own text", async () => {
      expect(await openFirst(new Error("catalog row 42 failed its integrity check"))).toBe(
        "Couldn't confirm this change.",
      );
      expect(document.body.textContent).not.toContain("catalog row 42");
    });
  });
});
