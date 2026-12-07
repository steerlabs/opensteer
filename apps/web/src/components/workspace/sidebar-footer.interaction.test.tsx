// @vitest-environment happy-dom
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { createId } from "@opensteer/core";
import {
  DeploymentAccessSnapshotSchema,
  type OpensteerDesktopBridge,
} from "@opensteer/protocol/desktop";
import { ComputerFactsStore, type ComputerFacts } from "../../desktop/computer-facts.js";
import type { DesktopPlaces } from "../../desktop/places-context.js";
import { mount, element, click, history } from "./workspace.interaction.test-support.js";

const readFacts = vi.fn<(computer: { readonly id: string }) => Promise<ComputerFacts>>();
let places: DesktopPlaces | null = null;
vi.mock("../../desktop/places-context.js", async (original) => ({
  ...(await original<typeof import("../../desktop/places-context.js")>()),
  useDesktopPlaces: () => places,
}));
afterEach(() => {
  places = null;
  readFacts.mockReset();
});

function footerButton() {
  return element<HTMLButtonElement>(".sidebar__me");
}
async function openMenu() {
  const button = footerButton();
  vi.spyOn(button, "getClientRects").mockReturnValue([new DOMRect()] as unknown as DOMRectList);
  await click(button);
}
function menuLabels() {
  return [...document.querySelectorAll('.popover [role="menuitem"] .picker__label')].map(
    (row) => row.textContent,
  );
}
function menuItem(label: string) {
  const row = [...document.querySelectorAll<HTMLButtonElement>('.popover [role="menuitem"]')].find(
    (item) => item.textContent === label,
  );
  if (!row) throw new Error(`Missing menu item ${label}`);
  return row;
}
async function key(target: Element, name: string) {
  await act(async () =>
    target.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true })),
  );
}
function desktop(
  expired = false,
  onThisComputer = false,
  status: "signed-in" | "signed-out" | "error" = expired ? "error" : "signed-in",
) {
  const id = createId("deployment");
  const secondId = createId("deployment");
  const facts = { homeName: null, needsYou: 3, unread: false };
  readFacts.mockImplementation(async (computer) =>
    computer.id === id ? { ...facts } : { homeName: null, needsYou: 0, unread: true },
  );
  const select = vi.fn(async () => undefined);
  const onAddPlace = vi.fn();
  const signIn = vi.fn(async () => undefined);
  const checkDeployments = vi.fn(async () => undefined);
  places = {
    bridge: {
      select,
      checkDeployments,
      signIn,
    } as unknown as OpensteerDesktopBridge,
    facts: new ComputerFactsStore(readFacts),
    onAddPlace,
    snapshot: DeploymentAccessSnapshotSchema.parse({
      account: {
        available: true,
        status,
        ...(status === "signed-in" ? { email: "alex@example.test" } : {}),
      },
      deployments: [
        {
          id,
          name: "Lab Mac",
          kind: "personal",
          access: "native",
          activeOrigin: "https://lab.example.test",
          canonicalOrigin: "https://lab.example.test",
          routes: [{ kind: "canonical", origin: "https://lab.example.test", selected: true }],
          lastUsedAt: null,
          onThisComputer,
          accountAccess: null,
          availableActions: ["select"],
          failure: null,
          source: "manual",
          status: "idle",
          statusInfo: { status: "ready", reason: null },
        },
        ...[
          { id: secondId, name: "Home Mac", kind: "personal", origin: "https://home.example.test" },
        ].map(({ origin, ...row }) => ({
          ...row,
          access: "native",
          activeOrigin: origin,
          canonicalOrigin: origin,
          routes: [{ kind: "canonical", origin, selected: true }],
          lastUsedAt: null,
          onThisComputer: false,
          accountAccess: null,
          availableActions: ["select"],
          failure: null,
          source: "manual",
          status: "idle",
          statusInfo: { status: "ready", reason: null },
        })),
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
      selectedDeploymentId: null,
      unavailable: [],
    }),
  };
  return { id, secondId, select, onAddPlace, signIn, checkDeployments, facts };
}

const fiveItems = ["Automations", "Apps", "Devices", "Settings", "Account…"];

it("is one button that shows the person, and its menu holds the five places in order", async () => {
  await mount("/");
  const button = footerButton();
  expect(button.getAttribute("aria-haspopup")).toBe("menu");
  expect(button.getAttribute("aria-expanded")).toBe("false");
  // The mock Home's owner is Alex, with no picture: initials on the Account's avatar.
  expect(element(".sidebar__me-name").textContent).toBe("Alex");
  expect(button.getAttribute("aria-label")).toBe("Alex. Menu");
  expect(element(".sidebar__me .account-avatar").textContent).toBe("A");
  // Where the work runs and whether it connects are no longer this button's.
  expect(document.querySelector(".sidebar__status-dot")).toBeNull();
  expect(document.querySelector(".sidebar__footer")!.textContent).not.toContain("this computer");
  await openMenu();
  expect(button.getAttribute("aria-expanded")).toBe("true");
  expect(menuLabels()).toEqual(fiveItems);
  // The fifth sits apart, after a divider.
  const sections = document.querySelectorAll(".popover .picker__section");
  expect(sections).toHaveLength(2);
  expect(sections[1]!.textContent).toBe("Account…");
  expect(document.body.textContent).not.toContain("Switch computer…");
  expect(document.body.textContent).not.toContain("Keyboard shortcuts");
});
it("opens from the keyboard, moves with the arrows, and Escape gives focus back", async () => {
  await mount("/");
  const button = footerButton();
  vi.spyOn(button, "getClientRects").mockReturnValue([new DOMRect()] as unknown as DOMRectList);
  await act(async () => button.focus());
  await key(button, "ArrowUp");
  expect(document.querySelector(".popover")).not.toBeNull();
  expect(document.activeElement).toBe(menuItem("Automations"));
  await key(document.activeElement!, "ArrowDown");
  expect(document.activeElement).toBe(menuItem("Apps"));
  await key(document.activeElement!, "Escape");
  expect(document.querySelector(".popover")).toBeNull();
  expect(document.activeElement).toBe(button);
  expect(button.getAttribute("aria-expanded")).toBe("false");
  // ? still opens shortcuts from the button.
  await key(button, "?");
  expect(element(".dialog__title").textContent).toBe("Keyboard shortcuts");
});
it("Devices and Account open beside the sidebar; Settings covers the window", async () => {
  await mount("/");
  await openMenu();
  await click(menuItem("Devices"));
  expect(history.at(-1)!.path).toBe("/devices");
  expect(element(".settings-layout--page")).toBeTruthy();
  expect(document.querySelector(".settings-navigation")).toBeNull();
  await openMenu();
  await click(menuItem("Account…"));
  expect(history.at(-1)!.path).toBe("/account");
  expect(element(".account-person__name").textContent).toBe("Alex");
  expect(element(".account-person__email").textContent).toBe("alex@example.com");
  await openMenu();
  await click(menuItem("Settings"));
  expect(history.at(-1)!.path).toBe("/settings/general");
  expect(element(".settings-navigation")).toBeTruthy();
});
it("desktop keeps the five places; the switcher and Sign out live on the Account page", async () => {
  const fixture = desktop();
  await mount("/");
  expect(readFacts).not.toHaveBeenCalled();
  await openMenu();
  expect(menuLabels()).toEqual(fiveItems);
  expect(document.querySelector('.popover [aria-label="Computers you can open"]')).toBeNull();
  expect(document.querySelector(".popover")!.textContent).not.toContain("alex@example.test");
  await click(menuItem("Account…"));
  expect(history.at(-1)!.path).toBe("/account");
  // The Desktop's Account email, under the Home's owner name.
  expect(element(".account-person__email").textContent).toBe("alex@example.test");
  const computers = element('[aria-label="Computers you can open"]');
  expect([...computers.querySelectorAll(".place-row__name")].map((row) => row.textContent)).toEqual(
    ["Home Mac", "Lab Mac"],
  );
  const lab = [...computers.querySelectorAll<HTMLButtonElement>(".place-row")].find((row) =>
    row.textContent?.includes("Lab Mac"),
  )!;
  await vi.waitFor(() => expect(lab.querySelector('[aria-label="3 need you"]')).not.toBeNull());
  await click(lab);
  expect(fixture.select).toHaveBeenCalledWith({ deploymentId: fixture.id });
  // Signed in, one account has one Opensteer: the switcher opens them, and adds no address door.
  const add = [...document.querySelectorAll<HTMLButtonElement>(".account-switcher button")].find(
    (button) => button.textContent === "Add a computer or server",
  );
  expect(add).toBeUndefined();
  expect(fixture.onAddPlace).not.toHaveBeenCalled();
});
it("the Account page shows no switcher while there is only one Opensteer", async () => {
  desktop();
  places = {
    ...places!,
    snapshot: { ...places!.snapshot, deployments: places!.snapshot.deployments.slice(0, 1) },
  };
  await mount("/account");
  expect(element(".account-person__name").textContent).toBe("Alex");
  expect(document.querySelector(".account-switcher")).toBeNull();
  expect(document.querySelector('[aria-label="Computers you can open"]')).toBeNull();
});
it("signs out from the Account page exactly as the footer did", async () => {
  const fixture = desktop();
  const signOut = vi.fn(async () => undefined);
  const preview = vi.fn(async () => [{ name: "Lab Mac" }]);
  Object.assign(places!.bridge, { signOut, accountSignOutPreview: preview });
  await mount("/account");
  const open = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
    (button) => button.textContent === "Sign out…",
  )!;
  await click(open);
  await vi.waitFor(() =>
    expect(element(".dialog__title").textContent).toBe("Sign out of alex@example.test?"),
  );
  await vi.waitFor(() => expect(document.body.textContent).toContain("removed from Lab Mac"));
  const confirm = [...document.querySelectorAll<HTMLButtonElement>(".dialog button")].find(
    (button) => button.textContent === "Sign out",
  )!;
  await click(confirm);
  await vi.waitFor(() => expect(signOut).toHaveBeenCalledOnce());
  await vi.waitFor(() => expect(document.querySelector(".dialog")).toBeNull());
  expect(fixture.select).not.toHaveBeenCalled();
});
it("in a browser, the Account page signs this browser out with the Devices confirmation", async () => {
  await mount("/account");
  const assign = vi.spyOn(window.location, "assign").mockImplementation(() => undefined);
  const open = await vi.waitFor(() => {
    const button = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Sign out this browser"]',
    );
    expect(button).not.toBeNull();
    return button!;
  });
  await click(open);
  expect(element(".dialog__title").textContent).toBe("Sign out this device?");
  expect(element(".dialog").textContent).toContain("This browser window loses access.");
  const confirm = [...document.querySelectorAll<HTMLButtonElement>(".dialog button")].find(
    (button) => button.textContent === "Sign out",
  )!;
  await click(confirm);
  await vi.waitFor(() => expect(assign).toHaveBeenCalledWith("/"));
  assign.mockRestore();
});
it("with nobody signed in, it shows Opensteer and its last row signs in", async () => {
  const fixture = desktop(false, true, "signed-out");
  await mount("/");
  expect(element(".sidebar__me-name").textContent).toBe("Opensteer");
  expect(document.querySelector(".sidebar__me .sidebar__me-brand")).not.toBeNull();
  expect(document.querySelector(".sidebar__me .account-avatar")).toBeNull();
  expect(document.querySelector(".sidebar__me-alert")).toBeNull();
  await openMenu();
  expect(menuLabels()).toEqual(["Automations", "Apps", "Devices", "Settings", "Sign in…"]);
  await click(menuItem("Sign in…"));
  expect(fixture.signIn).toHaveBeenCalledOnce();
  expect(document.querySelector(".popover")).toBeNull();
});
it("an ended sign-in keeps its alert on the button and the menu offers to sign in again", async () => {
  const fixture = desktop(true);
  await mount("/");
  expect(document.querySelector(".sidebar__me-alert")).not.toBeNull();
  expect(footerButton().getAttribute("aria-label")).toBe("Opensteer. Sign in again. Menu");
  await openMenu();
  expect(menuLabels().at(-1)).toBe("Sign in again…");
  await click(menuItem("Sign in again…"));
  expect(fixture.signIn).toHaveBeenCalledOnce();
  expect(fixture.select).not.toHaveBeenCalled();
});
it("the Account page offers the same sign-in when nobody is signed in", async () => {
  const fixture = desktop(true);
  await mount("/account");
  expect(element(".account-person__name").textContent).toBe("Not signed in");
  expect(element(".place-card__title").textContent).toBe("Sign in again");
  const signIn = [...document.querySelectorAll<HTMLButtonElement>(".place-card button")].find(
    (button) => button.textContent === "Sign in again",
  )!;
  await click(signIn);
  expect(fixture.signIn).toHaveBeenCalledOnce();
});
