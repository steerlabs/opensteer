// @vitest-environment happy-dom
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
function settingsButton() {
  return element<HTMLButtonElement>(".sidebar__settings");
}
/** The last dialog drawn: one opened over Settings stands over it. */
function topDialog() {
  return [...document.querySelectorAll<HTMLElement>(".dialog")].at(-1)!;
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

it("is one row: the person, then Settings, with no menu", async () => {
  await mount("/");
  const button = footerButton();
  expect(button.getAttribute("aria-haspopup")).toBe("dialog");
  // The mock Home's owner is Alex, with no picture: initials on the Account's avatar.
  expect(element(".sidebar__me-name").textContent).toBe("Alex");
  expect(button.getAttribute("aria-label")).toBe("Alex, account");
  expect(element(".sidebar__me .account-avatar").textContent).toBe("A");
  const gear = settingsButton();
  expect(gear.getAttribute("aria-label")).toBe("Settings");
  expect(gear.title).toBe("Settings · ⌘,");
  // Where the work runs and whether it connects are no longer this row's.
  expect(document.querySelector(".sidebar__status-dot")).toBeNull();
  const footer = element(".sidebar__footer");
  expect(footer.textContent).not.toContain("this computer");
  for (const gone of ["Automations", "Apps", "Devices"])
    expect(footer.textContent).not.toContain(gone);
  await click(button);
  expect(document.querySelector(".popover")).toBeNull();
  expect(document.querySelector('[role="menuitem"]')).toBeNull();
});
it("the person opens Settings › Account and the gear Settings › General, over the workspace", async () => {
  await mount("/");
  await click(footerButton());
  expect(history.at(-1)!.path).toBe("/settings/account");
  expect(element(".dialog--large")).toBeTruthy();
  expect(element(".account-person__name").textContent).toBe("Alex");
  expect(element(".account-person__email").textContent).toBe("alex@example.com");
  // The sidebar is still there beneath it.
  expect(element(".sidebar__footer")).toBeTruthy();
  await click(element('.dialog--large > .dialog__header button[aria-label="Close"]'));
  expect(history.at(-1)!.path).toBe("/");
  await click(settingsButton());
  expect(history.at(-1)!.path).toBe("/settings/general");
  expect(element(".settings-navigation__link.is-active").getAttribute("href")).toBe(
    "/settings/general",
  );
});
it("desktop: Account shows the Account's email, with no list of computers", async () => {
  desktop();
  await mount("/");
  expect(readFacts).not.toHaveBeenCalled();
  await click(footerButton());
  expect(history.at(-1)!.path).toBe("/settings/account");
  // The Desktop's Account email, under the Home's owner name.
  expect(element(".account-person__email").textContent).toBe("alex@example.test");
  expect(document.querySelector(".account-person__provider")).toBeNull();
  // One Account has one Opensteer: there is nothing to switch between.
  expect(document.querySelector(".place-list")).toBeNull();
  expect(document.body.textContent).not.toContain("Lab Mac");
});
it("shows the sign-in provider quietly under name and email on Account when known", async () => {
  desktop();
  places = {
    ...places!,
    snapshot: DeploymentAccessSnapshotSchema.parse({
      ...places!.snapshot,
      account: { ...places!.snapshot.account, signInProvider: "apple" },
    }),
  };
  await mount("/settings/account");
  expect(element(".account-person__provider").textContent).toBe("Signed in with Apple");
});
it("signs out from Settings › Account on this computer", async () => {
  const fixture = desktop();
  const signOut = vi.fn(async () => undefined);
  const preview = vi.fn(async () => [{ name: "Lab Mac" }]);
  Object.assign(places!.bridge, { signOut, accountSignOutPreview: preview });
  await mount("/settings/account");
  const open = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
    (button) => button.textContent === "Sign out…",
  )!;
  await click(open);
  await vi.waitFor(() =>
    expect(element(".dialog__title", topDialog()).textContent).toBe(
      "Sign out of alex@example.test?",
    ),
  );
  await vi.waitFor(() => expect(document.body.textContent).toContain("removed from Lab Mac"));
  const confirm = [...topDialog().querySelectorAll<HTMLButtonElement>("button")].find(
    (button) => button.textContent === "Sign out",
  )!;
  await click(confirm);
  await vi.waitFor(() => expect(signOut).toHaveBeenCalledOnce());
  // Only Settings is left open.
  await vi.waitFor(() => expect(document.querySelectorAll(".dialog")).toHaveLength(1));
  expect(fixture.select).not.toHaveBeenCalled();
});
it("in a browser, Settings › Account signs this browser out with the Devices confirmation", async () => {
  await mount("/settings/account");
  const assign = vi.spyOn(window.location, "assign").mockImplementation(() => undefined);
  const open = await vi.waitFor(() => {
    const button = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Sign out this browser"]',
    );
    expect(button).not.toBeNull();
    return button!;
  });
  await click(open);
  expect(element(".dialog__title", topDialog()).textContent).toBe("Sign out this device?");
  expect(topDialog().textContent).toContain("This browser window loses access.");
  const confirm = [...topDialog().querySelectorAll<HTMLButtonElement>("button")].find(
    (button) => button.textContent === "Sign out",
  )!;
  await click(confirm);
  await vi.waitFor(() => expect(assign).toHaveBeenCalledWith("/"));
  assign.mockRestore();
});
it("with nobody signed in, the person's place is a Sign in button beside Settings", async () => {
  const fixture = desktop(false, true, "signed-out");
  await mount("/");
  expect(element(".sidebar__me-name").textContent).toBe("Sign in");
  expect(document.querySelector(".sidebar__me .sidebar__me-brand")).not.toBeNull();
  expect(document.querySelector(".sidebar__me .account-avatar")).toBeNull();
  expect(document.querySelector(".sidebar__me-alert")).toBeNull();
  expect(settingsButton()).toBeTruthy();
  await click(footerButton());
  expect(fixture.signIn).toHaveBeenCalledOnce();
  expect(history.at(-1)!.path).toBe("/");
});
it("an ended sign-in keeps its alert and the button signs in again", async () => {
  const fixture = desktop(true);
  await mount("/");
  expect(document.querySelector(".sidebar__me-alert")).not.toBeNull();
  expect(element(".sidebar__me-name").textContent).toBe("Sign in again");
  await click(footerButton());
  expect(fixture.signIn).toHaveBeenCalledOnce();
  expect(fixture.select).not.toHaveBeenCalled();
});
it("Settings › Account offers the same sign-in when nobody is signed in", async () => {
  const fixture = desktop(true);
  await mount("/settings/account");
  expect(element(".account-person__name").textContent).toBe("Not signed in");
  expect(element(".place-card__title").textContent).toBe("Sign in again");
  const signIn = [...document.querySelectorAll<HTMLButtonElement>(".place-card button")].find(
    (button) => button.textContent === "Sign in again",
  )!;
  await click(signIn);
  expect(fixture.signIn).toHaveBeenCalledOnce();
});
it("the old Account address opens Settings › Account", async () => {
  await mount("/account");
  await vi.waitFor(() => expect(history.at(-1)!.path).toBe("/settings/account"));
  expect(element(".account-person__name").textContent).toBe("Alex");
});
