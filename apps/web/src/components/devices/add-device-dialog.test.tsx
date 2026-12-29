// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { MockHostClient } from "@opensteer/client/mock";
import { AddDeviceDialog } from "./add-device-dialog.js";
import { deviceRoute } from "./device-routes.js";

const usbLoaded = vi.hoisted(() => vi.fn());
vi.mock("@opensteer/agent-phone-setup/webusb", async (original) => {
  usbLoaded();
  return original();
});
const loadedWithDevicePicker = usbLoaded.mock.calls.length > 0;

let shell: unknown;
vi.mock("../app-shell.js", () => ({ useOptionalShell: () => shell, useShell: () => shell }));
let root: Root | undefined;
let client: MockHostClient | undefined;
afterEach(() => {
  act(() => root?.unmount());
  client?.dispose();
  document.body.innerHTML = "";
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function click(label: string) {
  const button = [...document.querySelectorAll("button")].find((element) =>
    element.textContent?.includes(label),
  );
  if (!button) throw new Error(`Missing ${label}`);
  await act(async () => {
    button.click();
  });
}

function titles(selector = ".dialog__body .option-row__title") {
  return [...document.querySelectorAll(selector)].map((element) => element.textContent);
}

function heading() {
  return document.querySelector(".dialog__title, [role=dialog] h2")?.textContent;
}

function Location() {
  return <output>{useLocation().pathname}</output>;
}

async function openAddDevice(
  options: {
    readonly portalOrigin?: string;
    readonly noScreen?: boolean;
    readonly homeKind?: "mac" | "server" | "cloud-computer";
    readonly homePlatform?: "windows" | "linux";
    readonly refused?: { readonly computers: string; readonly phones?: string };
  } = {},
) {
  client = new MockHostClient({
    latencyMs: 0,
    ...(options.noScreen ? { iphoneScreen: "absent" as const } : {}),
  });
  await client.load();
  if (options.refused)
    client.mockCompany("limited", { limits: { says: [], refused: options.refused } });
  const snapshot = client.getSnapshot();
  shell = {
    hostClient: client,
    snapshot: {
      ...snapshot,
      identityConfig: {
        ...snapshot.identityConfig,
        homeKind: options.homePlatform ? undefined : (options.homeKind ?? "mac"),
        homePlatform: options.homePlatform,
        ...(options.portalOrigin ? { portalOrigin: options.portalOrigin } : {}),
      },
    },
  };
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <MemoryRouter>
        <Location />
        <AddDeviceDialog homeName="Studio Mac" onClose={() => undefined} />
      </MemoryRouter>,
    );
  });
  // The dialog is drawn after the app, at the end of the document, not in its container.
  return document.body;
}

it("says at once that the company lets nobody add a device, and shows no way to", async () => {
  const no = "Not allowed by Acme.";
  const page = await openAddDevice({ refused: { computers: no, phones: no } });
  expect(page.querySelector('[role="status"]')?.textContent).toBe(no);
  expect(titles()).toEqual([]);
});

it("adds a phone where the company takes no computer, and offers nothing of its screen", async () => {
  const page = await openAddDevice({
    portalOrigin: "https://opensteer.example",
    refused: { computers: "Not allowed by Acme." },
  });
  const mac = page.querySelector<HTMLButtonElement>(".add-device__choices > .option-row")!;
  expect(mac.textContent).toBe("MacNot allowed by Acme.");
  expect(mac.disabled).toBe(true);
  expect(titles()).not.toContain("Cloud Computer");
  await click("Phone");
  expect(page.querySelector(".add-device__qr")).not.toBeNull();
  expect(titles()).toEqual([]);
  await act(async () => client!.mockPhoneSignIn({ name: "Jo’s Pixel", platform: "android" }));
  expect(page.textContent).toContain("Jo’s Pixel is added");
  expect(page.textContent).not.toMatch(/screen/u);
  expect(page.textContent).toContain("Done");
});

it("offers Cloud Computer both at first and after coming back from Mac", async () => {
  const page = await openAddDevice();
  expect(titles()).toEqual(["Mac", "Phone", "Cloud Computer"]);
  await click("Mac");
  expect(page.textContent).toContain("Install Opensteer on the Mac.");
  await click("Back");
  expect(titles()).toEqual(["Mac", "Phone", "Cloud Computer"]);
  expect(page.textContent).toContain("Stays on when your Mac is closed.");
  await click("Cloud Computer");
  expect(page.querySelector("output")?.textContent).toBe("/settings/account/cloud-computer");
});

it.each(["server", "cloud-computer"] as const)(
  "does not offer Cloud Computer on a %s Home",
  async (homeKind) => {
    await openAddDevice({ homeKind });
    expect(titles()).toEqual(["Mac", "Phone"]);
  },
);

it.each(["windows", "linux"] as const)("uses computer wording on %s", async (homePlatform) => {
  const page = await openAddDevice({ homePlatform });
  expect(titles()).toContain("Cloud Computer");
  expect(page.textContent).toContain("Stays on when your computer is off.");
  expect(page.textContent).not.toContain("your Mac is closed");
});

it("offers Mac, Phone and Cloud Computer, and adds a phone by its code until the phone signs in", async () => {
  const page = await openAddDevice({ portalOrigin: "https://opensteer.example" });
  expect(titles(".dialog__body > .add-device__choices > .option-row .option-row__title")).toEqual([
    "Mac",
    "Phone",
    "Cloud Computer",
  ]);
  for (const gone of ["Advanced", "Connect another way", "Linux server", "Chrome", "Agent Phone"])
    expect(page.textContent).not.toContain(gone);

  await click("Phone");
  expect(heading()).toBe("Add a phone");
  expect(page.textContent).toContain(
    "Scan this with your phone’s camera to get Opensteer and sign in.",
  );
  expect(page.querySelector(".add-device__qr")).not.toBeNull();
  // On a computer a setup button would open the computer's own browser, not the phone's.
  expect(page.querySelector(".add-device__qr a")).toBeNull();
  expect(page.textContent).toContain("Copy address");
  expect(page.textContent).toContain("Waiting for your phone to sign in…");
  // Screen control by cable is the one other way; nothing else hides behind Advanced.
  expect(titles()).toEqual(["Set up screen control by cable"]);
  expect(page.querySelector("details")).toBeNull();
  expect(page.textContent).not.toMatch(/spare|Agent Phone|only agents use/i);

  // A phone that was already here doesn't count; a new one moves the dialog on.
  const id = await act(async () =>
    client!.mockPhoneSignIn({ name: "Jo’s Pixel", platform: "android" }),
  );
  expect(heading()).toBe("Add a phone");
  expect(page.textContent).toContain("Jo’s Pixel is added");
  expect(page.textContent).toContain("You can use Opensteer on it now.");
  expect(page.textContent).toContain("Also let agents control its screen?");
  // The dialog says it joined, so the passing notice doesn't say it again.
  await vi.waitFor(() =>
    expect(client!.getSnapshot().deviceConnectedNotices ?? []).not.toContainEqual(
      expect.objectContaining({ deviceId: id }),
    ),
  );
  const notNow = [...page.querySelectorAll("a")].find(
    (element) => element.textContent === "Not now",
  );
  expect(notNow?.getAttribute("href")).toBe(deviceRoute(id));

  expect(loadedWithDevicePicker).toBe(false);
  await click("Set up screen control");
  await act(async () => vi.dynamicImportSettled());
  expect(usbLoaded).toHaveBeenCalled();
  // This browser has no USB, so the wizard says so; it is the one for Jo's Pixel all the same.
  expect(heading()).toBe("Set up screen control");
  await click("Back");
  expect(page.textContent).toContain("Jo’s Pixel is added");
});

it("keeps waiting for the phone app when only a screen connects", async () => {
  const page = await openAddDevice({ noScreen: true });
  await click("Phone");
  await act(async () => client!.setIphoneScreenState("ready"));
  expect(page.textContent).toContain("Waiting for your phone to sign in…");
  expect(page.textContent).not.toContain("You can use Opensteer on it now.");
  await act(async () => client!.mockPhoneSignIn({ name: "New phone", platform: "ios" }));
  expect(page.textContent).toContain("New phone is added");
});

it("opens the setup on the phone that shows the code", async () => {
  // A phone cannot point its camera at its own screen.
  vi.spyOn(navigator, "maxTouchPoints", "get").mockReturnValue(5);
  const page = await openAddDevice({ portalOrigin: "https://opensteer.example" });
  await click("Phone");
  expect(page.textContent).toContain(
    "Scan this with your phone’s camera, or open phone setup if you’re on the phone now.",
  );
  const link = page.querySelector<HTMLAnchorElement>(".add-device__qr a");
  expect(link?.href).toBe(`https://opensteer.example/open#d=${client!.getSnapshot().deploymentId}`);
  expect(link?.textContent).toBe("Open phone setup");
  expect(page.textContent).toContain("Copy address");
});

it("says how to get the app when there is no code to scan", async () => {
  const page = await openAddDevice();
  await click("Phone");
  expect(page.querySelector(".add-device__qr")).toBeNull();
  expect(page.textContent).toContain("Waiting for your phone to sign in…");
  expect(titles()).toEqual(["Set up screen control by cable"]);
});

it("asks which phone is plugged in, listing only phones without screen control", async () => {
  const page = await openAddDevice();
  await act(async () => client!.seedUnifiedPhones());
  await click("Phone");
  await click("Set up screen control by cable");
  expect(heading()).toBe("Which phone are you plugging in?");
  expect(titles()).toEqual(["Sam’s Galaxy", "Another iPhone", "Another Android phone"]);

  await click("Sam’s Galaxy");
  await act(async () => vi.dynamicImportSettled());
  expect(heading()).toBe("Set up screen control");
  await click("Back");
  expect(heading()).toBe("Which phone are you plugging in?");

  // An iPhone's screen goes through a Mac, so only Opensteer on a Mac sets it up.
  await click("Another iPhone");
  expect(heading()).toBe("Set up screen control");
  expect(page.textContent).toContain("Mac");
  await click("Back");
  await click("Back");
  expect(heading()).toBe("Add a phone");
});

async function openAddMac(
  portalOrigin: string | null,
  overrides: { readonly exposure?: "loopback" | "networked"; readonly publicOrigin?: string } = {},
) {
  client = new MockHostClient({ latencyMs: 0 });
  await client.load();
  const snapshot = client.getSnapshot();
  shell = {
    hostClient: client,
    snapshot: {
      ...snapshot,
      identityConfig: { ...snapshot.identityConfig, portalOrigin, ...overrides },
    },
  };
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <MemoryRouter>
        <AddDeviceDialog homeName="Home" onClose={() => undefined} />
      </MemoryRouter>,
    );
  });
  await click("Mac");
  // The dialog is drawn after the app, at the end of the document, not in its container.
  return document.body;
}

it("gives the way to the Mac app from the Opensteer account, opening in a new tab, with a link to copy", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  const container = await openAddMac("https://opensteer.example");
  // What a person does, in order, in the words the Mac app shows: no Mac sets itself up.
  const steps = [...container.querySelectorAll(".add-device__steps > li")].map((step) =>
    (step.firstChild?.textContent ?? "").trim(),
  );
  expect(steps).toEqual([
    "Install Opensteer on the Mac.",
    "Sign in with the same Opensteer account.",
    "Choose Add this computer there. You decide whether agents can use it.",
  ]);
  expect(container.textContent).not.toContain("sets itself up");
  expect(container.textContent).not.toContain("Check Account settings");
  const get = [...container.querySelectorAll("a")].find(
    (element) => element.textContent?.trim() === "Get Opensteer for Mac",
  );
  expect(get, "no way to get the Mac app").toBeDefined();
  expect(get!.getAttribute("href")).toBe("https://opensteer.example/mac");
  expect(get!.getAttribute("target")).toBe("_blank");
  expect(get!.getAttribute("rel")).toContain("noopener");
  await click("Copy address");
  expect(writeText).toHaveBeenCalledExactlyOnceWith("https://opensteer.example/mac");
  expect(container.textContent).toContain("Copied");
});

it.each([
  ["a Cloud Computer", { exposure: "networked", publicOrigin: "https://vm-7f3a.cloud.example" }],
  ["a Mac", { exposure: "loopback" }],
] as const)(
  "says the same three steps for %s without an Account page, and never its own address",
  async (_case, identity) => {
    const container = await openAddMac(null, identity);
    expect(container.querySelector('a[href$="/mac"]')).toBeNull();
    const steps = [...container.querySelectorAll(".add-device__steps > li")].map((step) =>
      (step.firstChild?.textContent ?? "").trim(),
    );
    expect(steps).toEqual([
      "Install Opensteer on the Mac.",
      "Sign in with the same Opensteer account.",
      expect.stringContaining("Add this computer"),
    ]);
    expect(container.textContent).not.toContain("vm-7f3a");
    expect(container.textContent).not.toContain("one-time code");
  },
);
