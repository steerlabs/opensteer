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
import { PlaceMenuPlaces } from "./place-menu.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | null = null;
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.replaceChildren();
});

const unanswered = () => new Promise<never>(() => undefined);

async function mount(
  overrides: Partial<DeploymentAccessDeployment> = {},
  expired = false,
  options: {
    readonly severalOnly?: boolean;
    readonly second?: boolean;
    /** The screen that asks which Opensteer to open, instead of the sidebar's menu. */
    readonly chooser?: boolean;
    /** A build with no Opensteer account to sign in to. */
    readonly noAccount?: boolean;
  } = {},
) {
  const id = createId("deployment");
  const snapshot = DeploymentAccessSnapshotSchema.parse({
    account: {
      available: !options.noAccount,
      status: options.noAccount ? "signed-out" : expired ? "error" : "signed-in",
      detail: expired ? "Your Opensteer account authorization expired. Sign in again." : undefined,
    },
    deployments: [
      {
        id,
        name: "Lab server",
        kind: "personal",
        access: "native",
        activeOrigin: "https://lab.example.test",
        canonicalOrigin: "https://lab.example.test",
        routes: [{ kind: "canonical", origin: "https://lab.example.test", selected: true }],
        lastUsedAt: null,
        onThisComputer: false,
        accountAccess: null,
        availableActions: ["select"],
        failure: null,
        source: "manual",
        status: "idle",
        statusInfo: { status: "attention", reason: "This server did not answer." },
        ...overrides,
      },
      ...(options.second
        ? [
            {
              id: createId("deployment"),
              name: "Studio server",
              kind: "personal",
              access: "native",
              activeOrigin: "https://studio.example.test",
              canonicalOrigin: "https://studio.example.test",
              routes: [
                { kind: "canonical", origin: "https://studio.example.test", selected: true },
              ],
              lastUsedAt: null,
              onThisComputer: false,
              accountAccess: null,
              availableActions: ["select"],
              failure: null,
              source: "manual",
              status: "idle",
              statusInfo: { status: "attention", reason: "This server did not answer." },
            },
          ]
        : []),
    ],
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
    selectedDeploymentId: overrides.status === "connected" ? id : null,
    unavailable: [],
  });
  const select = vi.fn(async () => undefined);
  const checkDeployments = vi.fn(async () => undefined);
  const signIn = vi.fn(async () => undefined);
  const onClose = vi.fn();
  const onAddPlace = vi.fn();
  const bridge = { select, checkDeployments, signIn } as unknown as OpensteerDesktopBridge;
  root = createRoot(document.body.appendChild(document.createElement("div")));
  const places = { bridge, facts: new ComputerFactsStore(unanswered), snapshot, onAddPlace };
  await act(async () =>
    root?.render(
      options.chooser ? (
        <DesktopChooser error={null} places={places} />
      ) : (
        <PlaceMenuPlaces
          onClose={onClose}
          places={places}
          severalOnly={options.severalOnly ?? false}
        />
      ),
    ),
  );
  return { id, select, checkDeployments, signIn, onClose, onAddPlace };
}
async function click(selector: string) {
  const button = document.querySelector<HTMLButtonElement>(selector);
  expect(button).not.toBeNull();
  await act(async () => button!.click());
}

it("expired Account sign-in explains authorization without calling computers offline", async () => {
  const fixture = await mount(
    {
      name: "Alex’s MacBook Pro",
      source: "account",
      kind: "personal",
      statusInfo: { status: "attention", reason: "Sign in to see this computer." },
    },
    true,
  );
  expect(document.querySelector(".place-row__name")?.textContent).toBe("Alex’s MacBook Pro");
  expect(document.body.textContent).toContain("Sign in");
  expect(document.body.textContent).not.toMatch(/offline|did not answer/i);
  await click(".place-row");
  expect(document.body.textContent).toContain("Sign in to see this computer.");
  const signIn = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
    (button) => button.textContent === "Sign in again",
  );
  expect(signIn).toBeDefined();
  await act(async () => signIn!.click());
  expect(fixture.signIn).toHaveBeenCalledOnce();
});
it("an unanswered server explains itself and remains openable", async () => {
  const fixture = await mount();
  await click(".place-row");
  expect(document.querySelector(".place-row__explain p")?.textContent).toBe(
    "This server did not answer.",
  );
  expect(
    [...document.querySelectorAll(".place-row__actions button")].map(
      (button) => button.textContent,
    ),
  ).toEqual(["Open anyway", "Check again"]);
  await click(".place-row__actions button");
  expect(fixture.select).toHaveBeenCalledWith({ deploymentId: fixture.id });
  expect(fixture.onClose).toHaveBeenCalledOnce();
});
it("the current place expands its problem without closing or selecting and offers only Check again", async () => {
  const reason = "Messaging on this Mac stopped responding. Restart Opensteer to retry.";
  const fixture = await mount({
    name: "Alex’s MacBook Pro (2)",
    kind: "personal",
    status: "connected",
    source: "this-device",
    onThisComputer: true,
    statusInfo: { status: "attention", reason },
  });
  expect(document.querySelector(".place-row__name")?.textContent).toBe("Alex’s MacBook Pro (2)");
  await click(".place-row");
  expect(document.querySelector(".place-row")?.getAttribute("aria-current")).toBe("true");
  expect(document.querySelector(".place-row")?.getAttribute("aria-expanded")).toBe("true");
  expect(document.querySelector(".place-row__explain p")?.textContent).toBe(reason);
  const actions = [...document.querySelectorAll<HTMLButtonElement>(".place-row__actions button")];
  expect(
    actions.map((button) => ({ text: button.textContent, disabled: button.disabled })),
  ).toEqual([{ text: "Check again", disabled: false }]);
  expect(fixture.select).not.toHaveBeenCalled();
  expect(fixture.onClose).not.toHaveBeenCalled();
  await click(".place-row__actions button");
  expect(fixture.checkDeployments).toHaveBeenCalledTimes(2);
});

it("offers no address or pairing door while an account can be signed in to", async () => {
  await mount();
  expect(
    [...document.querySelectorAll<HTMLButtonElement>("button")].some(
      (button) => button.textContent === "Add a computer or server",
    ),
  ).toBe(false);
});

it("adding a computer closes the chooser before opening the add screen, in a build without an account", async () => {
  const fixture = await mount({}, false, { noAccount: true });
  const add = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
    (button) => button.textContent === "Add a computer or server",
  );
  expect(add).toBeDefined();
  await act(async () => add!.click());
  expect(fixture.onClose).toHaveBeenCalledOnce();
  expect(fixture.onAddPlace).toHaveBeenCalledOnce();
  expect(fixture.onClose.mock.invocationCallOrder[0]).toBeLessThan(
    fixture.onAddPlace.mock.invocationCallOrder[0]!,
  );
});

it("is a switcher in the sidebar only when there is more than one Opensteer to switch between", async () => {
  await mount({}, false, { severalOnly: true });
  expect(document.querySelector(".place-menu__places")).toBeNull();
  act(() => root?.unmount());
  root = null;
  document.body.replaceChildren();

  await mount({}, false, { severalOnly: true, second: true });
  expect(document.querySelector(".place-menu__heading")?.textContent).toContain(
    "Computers you can open",
  );
  expect(document.querySelectorAll(".place-row")).toHaveLength(2);
});

it("asks which Opensteer to open over the same list the sidebar calls Computers you can open", async () => {
  // Signing in on a Mac whose account holds two Homes: the screen asks a question, and what it
  // asks about is the one list of a person's Opensteers, named as the sidebar names it.
  await mount({}, false, { chooser: true, second: true });
  expect(document.querySelector("h1")?.textContent).toBe("Choose an Opensteer");
  const list = document.querySelector("ul.place-list");
  expect(list?.getAttribute("aria-label")).toBe("Computers you can open");
  const chooserRows = [...document.querySelectorAll("ul.place-list .place-row__name")].map(
    (name) => name.textContent,
  );
  act(() => root?.unmount());
  root = null;
  document.body.replaceChildren();

  await mount({}, false, { severalOnly: true, second: true });
  expect(document.querySelector(".place-menu__heading")?.textContent).toContain(
    "Computers you can open",
  );
  const menuList = document.querySelector("ul.place-list");
  expect(menuList?.getAttribute("aria-label")).toBe("Computers you can open");
  expect(
    [...menuList!.querySelectorAll(".place-row__name")].map((name) => name.textContent),
  ).toEqual(chooserRows);
  expect(chooserRows).toEqual(["Lab server", "Studio server"]);
});

describe("what opening a Home from the chooser says when it can't", () => {
  async function openFirst(failure: unknown) {
    const fixture = await mount({ statusInfo: { reason: null, status: "ready" } }, false, {
      chooser: true,
      second: true,
    });
    fixture.select.mockImplementationOnce(async () => Promise.reject(failure));
    await click("ul.place-list .place-row");
    for (let flush = 0; flush < 3; flush += 1) await act(async () => undefined);
    expect(fixture.select).toHaveBeenCalledTimes(1);
    return document.querySelector('[role="alert"]')?.textContent ?? null;
  }

  it("names the Home that was removed while the open waited its turn", async () => {
    expect(await openFirst(desktopRefusal("Lab server is no longer in your Opensteers."))).toBe(
      "Lab server is no longer in your Opensteers.",
    );
  });

  it("says the Mac is still finishing another change when the turn never came", async () => {
    expect(
      await openFirst(
        desktopRefusal(
          "Opensteer is still finishing another change on this Mac. Try again in a moment.",
        ),
      ),
    ).toBe("Opensteer is still finishing another change on this Mac. Try again in a moment.");
  });

  it("never shows a fault's own text", async () => {
    const said = await openFirst(new Error("catalog row 42 failed its integrity check"));
    expect(said).toBe("Couldn't confirm this change.");
    expect(document.body.textContent).not.toContain("catalog row 42");
  });
});
