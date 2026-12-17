// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { createId } from "@opensteer/core";
import {
  DeploymentAccessSnapshotSchema,
  type OpensteerDesktopBridge,
} from "@opensteer/protocol/desktop";
import { ComputerFactsStore, type ComputerFacts } from "../../desktop/computer-facts.js";
import type { DesktopPlaces } from "../../desktop/places-context.js";
import { SignOutDialog } from "../places/place-account.js";
import { mount, element, click, history } from "./workspace.interaction.test-support.js";

/** The app's one sign-out dialog, as the shell that keeps it hands it down; null where there is none. */
let signOutRequest: (() => void) | null = null;
vi.mock("../places/place-account.js", async (original) => {
  const actual = await original<typeof import("../places/place-account.js")>();
  return {
    ...actual,
    useSignOutRequest: () => signOutRequest ?? actual.useSignOutRequest(),
  };
});

const readFacts = vi.fn<(computer: { readonly id: string }) => Promise<ComputerFacts>>();
let places: DesktopPlaces | null = null;
vi.mock("../../desktop/places-context.js", async (original) => ({
  ...(await original<typeof import("../../desktop/places-context.js")>()),
  useDesktopPlaces: () => places,
}));
afterEach(() => {
  places = null;
  signOutRequest = null;
  readFacts.mockReset();
});

function footerButton() {
  return element<HTMLButtonElement>(".sidebar__me");
}
function settingsButton() {
  return element<HTMLButtonElement>(".sidebar__settings");
}
function accountMenu() {
  return document.querySelector<HTMLElement>('.popover[role="menu"]');
}
function menuItems() {
  return [...(accountMenu()?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];
}
function menuItem(label: string) {
  const found = menuItems().find((item) => item.textContent === label);
  if (!found) throw new Error(`No menu item ${label}`);
  return found;
}
async function press(key: string) {
  await act(async () => {
    (document.activeElement ?? document.body).dispatchEvent(
      new KeyboardEvent("keydown", { bubbles: true, key }),
    );
  });
}
/** The menu fades out before it goes. */
async function menuGone() {
  await vi.waitFor(() => expect(accountMenu()).toBeNull());
}
/** The last dialog drawn: one opened over Settings stands over it. */
function topDialog() {
  return [...document.querySelectorAll<HTMLElement>(".dialog")].at(-1)!;
}
/**
 * The desktop app's one sign-out dialog, drawn over everything when anything asks for it, as
 * DesktopApp does: Settings › Account only asks.
 */
function appSignOutDialog() {
  const node = document.createElement("div");
  document.body.append(node);
  const layer = createRoot(node);
  const close = () => layer.render(null);
  signOutRequest = vi.fn(() =>
    layer.render(
      <SignOutDialog
        bridge={places!.bridge}
        onClose={close}
        onConfirm={() => places!.bridge.signOut()}
        snapshot={places!.snapshot}
      />,
    ),
  );
  return () => act(() => layer.unmount());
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

it("is the person's email, opening their account menu in place of a second Settings button", async () => {
  await mount("/");
  const button = footerButton();
  expect(button.getAttribute("aria-haspopup")).toBe("menu");
  expect(button.getAttribute("aria-expanded")).toBe("false");
  // The mock Home's owner is Alex, with no picture: initials on the Account's avatar.
  expect(element(".sidebar__me-name").textContent).toBe("alex@example.com");
  expect(element(".sidebar__me .account-avatar").textContent).toBe("A");
  expect(document.querySelector(".sidebar__settings")).toBeNull();
  const footer = element(".sidebar__footer");
  for (const gone of ["Automations", "Apps", "Devices"])
    expect(footer.textContent).not.toContain(gone);

  await click(button);
  const menu = accountMenu()!;
  expect(menu.getAttribute("aria-label")).toBe("Signed in as alex@example.com");
  expect(menu.textContent).toContain("Signed in as alex@example.com");
  expect(button.getAttribute("aria-expanded")).toBe("true");
  expect(button.getAttribute("aria-controls")).toBe(menu.id);
  // Where nobody can sign out, the menu does not offer it.
  expect(menuItems().map((item) => item.textContent)).toEqual(["Settings"]);
  expect(document.activeElement).toBe(menuItem("Settings"));
});
it("the account menu answers the keys a menu does and hands focus back to its button", async () => {
  signOutRequest = vi.fn();
  await mount("/");
  const button = footerButton();
  button.focus();
  await press("ArrowDown");
  expect(menuItems().map((item) => item.textContent)).toEqual(["Settings", "Sign out…"]);
  expect(document.activeElement).toBe(menuItem("Settings"));
  await press("ArrowDown");
  expect(document.activeElement).toBe(menuItem("Sign out…"));
  await press("ArrowDown");
  expect(document.activeElement).toBe(menuItem("Settings"));
  await press("End");
  expect(document.activeElement).toBe(menuItem("Sign out…"));

  await press("Escape");
  // Focus is back at once, while the menu fades.
  expect(document.activeElement).toBe(button);
  expect(button.getAttribute("aria-expanded")).toBe("false");
  await menuGone();
  expect(document.activeElement).toBe(button);
  expect(signOutRequest).not.toHaveBeenCalled();

  // A press anywhere else closes it too, and a second press on the button closes it as well.
  await click(button);
  expect(accountMenu()).not.toBeNull();
  await act(async () => {
    document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  });
  await menuGone();
  await click(button);
  await click(button);
  await menuGone();
  expect(button.getAttribute("aria-expanded")).toBe("false");
});
it("Settings in the account menu opens Settings › General over the workspace", async () => {
  await mount("/");
  await click(footerButton());
  await click(menuItem("Settings"));
  expect(history.at(-1)!.path).toBe("/settings/general");
  expect(element(".settings-navigation__link.is-active").getAttribute("href")).toBe(
    "/settings/general",
  );
  // The sidebar is still there beneath it.
  expect(element(".sidebar__footer")).toBeTruthy();
  await menuGone();
});
it("Sign out… in the account menu asks the app's one sign-out dialog", async () => {
  desktop();
  signOutRequest = vi.fn();
  await mount("/");
  await click(footerButton());
  await click(menuItem("Sign out…"));
  expect(signOutRequest).toHaveBeenCalledOnce();
  await menuGone();
  // The dialog it opens returns here when it closes.
  expect(document.activeElement).toBe(footerButton());
});
it("says where the agents run: the computer's name, or this computer when it is this one", async () => {
  await mount("/");
  // A browser is at no computer, so the mock Home's own is named.
  expect(element(".sidebar__where-name").textContent).toBe("Running on Mac mini");
  expect(element(".sidebar__where .status-dot--ok")).toBeTruthy();
});
it("says where the agents run in the Settings footer's own words, status and all", async () => {
  await mount("/settings/general");
  const settingsLine = element(".settings-navigation__where-line").textContent;
  const settingsStatus = element(".settings-navigation__where-status").textContent;
  expect(element(".sidebar__where-name").textContent).toBe(settingsLine);
  expect(element(".sidebar__where-status").textContent).toBe(`, ${settingsStatus}`);
  expect(element(".sidebar__where").getAttribute("title")).toBe(
    `${settingsLine} · ${settingsStatus}`,
  );
  expect(
    element(".sidebar__where .status-dot").className ===
      element(".settings-navigation__where .status-dot").className,
  ).toBe(true);
});
it("desktop: on the computer the agents run on, the line says this computer", async () => {
  desktop(false, true);
  await mount("/", {
    shell: {
      desktopDeployment: { id: "dep_here", name: "Mac mini", onThisComputer: true } as never,
    },
  });
  expect(element(".sidebar__where-name").textContent).toBe("Running on this computer");
  expect(element(".sidebar__footer").textContent).not.toMatch(/\bhost\b|main computer/iu);
});
it("desktop: Account shows the Account's email, with no list of computers", async () => {
  desktop();
  await mount("/settings/account");
  expect(readFacts).not.toHaveBeenCalled();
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
  const unmountDialog = appSignOutDialog();
  await mount("/settings/account");
  expect(document.body.textContent).toContain(
    "See what changes on this computer before you sign out.",
  );
  const open = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
    (button) => button.textContent === "Sign out…",
  )!;
  await click(open);
  expect(signOutRequest).toHaveBeenCalledOnce();
  // This computer is one of Lab Mac's devices: signing out removes it there.
  await vi.waitFor(() =>
    expect(element(".dialog__title", topDialog()).textContent).toBe(
      "Sign out and remove this computer?",
    ),
  );
  expect(topDialog().textContent).toContain(
    "Opensteer’s browser profiles and saved passwords on this computer are deleted.",
  );
  const confirm = [...topDialog().querySelectorAll<HTMLButtonElement>("button")].find(
    (button) => button.textContent === "Sign out and remove",
  )!;
  await click(confirm);
  await vi.waitFor(() => expect(signOut).toHaveBeenCalledOnce());
  // Only Settings is left open.
  await vi.waitFor(() => expect(document.querySelectorAll(".dialog")).toHaveLength(1));
  expect(fixture.select).not.toHaveBeenCalled();
  unmountDialog();
});
it("keeps main-computer sign-out available in Settings while a connection is pending", async () => {
  const { id } = desktop(false, true);
  const signOut = vi.fn(async () => undefined);
  Object.assign(places!.bridge, { signOut, accountSignOutPreview: async () => [] });
  places = {
    ...places!,
    snapshot: DeploymentAccessSnapshotSchema.parse({
      ...places!.snapshot,
      selectedDeploymentId: id,
      deployments: places!.snapshot.deployments.map((row) =>
        row.id === id ? { ...row, status: "connecting" } : row,
      ),
      mainComputer: {
        accountKnown: true,
        elsewhere: null,
        here: "main",
        hereName: "Studio",
        online: true,
      },
    }),
  };
  const unmountDialog = appSignOutDialog();
  await mount("/settings/account");
  expect(document.body.textContent).toContain(
    "Your agents pause until you sign in on this computer again.",
  );
  const open = [...document.querySelectorAll("button")].find((b) => b.textContent === "Sign out…")!;
  expect(open.disabled).toBe(false);
  await click(open);
  await vi.waitFor(() =>
    expect(element(".dialog__title", topDialog()).textContent).toBe(
      "Sign out and pause your agents?",
    ),
  );
  expect(signOut).not.toHaveBeenCalled();
  await click([...topDialog().querySelectorAll("button")].find((b) => b.textContent === "Cancel")!);
  expect(signOut).not.toHaveBeenCalled();
  expect(document.querySelectorAll(".dialog")).toHaveLength(1);
  unmountDialog();
});

it("in a browser, Settings › Account has the Account's page and signs only this browser out", async () => {
  signOutRequest = vi.fn();
  await mount("/settings/account", { mock: { portalOrigin: "https://app.opensteer.test" } });
  const account = element<HTMLAnchorElement>('a[aria-label="Open Account (opens in a new tab)"]');
  expect(account.href).toBe("https://app.opensteer.test/account");
  expect(account.target).toBe("_blank");
  expect(document.body.textContent).toContain("Sign out of this browser");
  expect(document.body.textContent).toContain("Your phone and computers stay signed in.");
  expect(document.body.textContent).not.toContain("Sign out this device?");
  const signOut = [...document.querySelectorAll<HTMLButtonElement>(".card__row button")].find(
    (button) => button.textContent === "Sign out",
  )!;
  await click(signOut);
  // The one dialog the browser keeps asks; this row never signs out by itself.
  expect(signOutRequest).toHaveBeenCalledOnce();
});
it("in a browser that came through the website, is the Account it signed in with", async () => {
  signOutRequest = vi.fn();
  const open = vi.spyOn(window, "open").mockImplementation(() => null);
  await mount("/", { mock: { throughWebsite: { email: "alex@account.test" } } });
  // The Home knows this session only as its own owner's; the Account's email is its owner's.
  expect(element(".sidebar__me-name").textContent).toBe("alex@account.test");
  await click(footerButton());
  expect(menuItems().map((item) => item.textContent)).toEqual(["Settings", "Account", "Sign out…"]);
  expect(menuItem("Account").getAttribute("aria-label")).toBe("Account (opens in a new tab)");
  await click(menuItem("Account"));
  expect(open).toHaveBeenCalledWith(
    "https://app.opensteer.example/account",
    "_blank",
    "noopener,noreferrer",
  );
  await menuGone();
  open.mockRestore();
});
it("where the agents run opens Settings › Devices", async () => {
  await mount("/");
  await click(element<HTMLButtonElement>("button.sidebar__where"));
  expect(history.at(-1)!.path).toBe("/settings/devices");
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
