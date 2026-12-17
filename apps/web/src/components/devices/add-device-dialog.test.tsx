// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { MockHostClient } from "@opensteer/client/mock";
import { AddDeviceDialog } from "./add-device-dialog.js";

let shell: unknown;
vi.mock("../app-shell.js", () => ({ useOptionalShell: () => shell, useShell: () => shell }));
let root: Root | undefined;
let client: MockHostClient | undefined;
afterEach(() => {
  act(() => root?.unmount());
  client?.dispose();
  document.body.innerHTML = "";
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

it("offers only Mac and Phone at top level, with no Advanced section, and nests phone options inside Phone", async () => {
  client = new MockHostClient({ latencyMs: 0 });
  await client.load();
  shell = { hostClient: client, snapshot: client.getSnapshot() };
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(<AddDeviceDialog homeName="Studio Mac" onClose={() => undefined} />);
  });
  // The dialog is drawn after the app, at the end of the document, not in its container.
  const page = document.body;
  const topLevel = [
    ...page.querySelectorAll(
      ".dialog__body > .add-device__choices > .option-row .option-row__title",
    ),
  ].map((element) => element.textContent);
  expect(topLevel).toEqual(["Mac", "Phone"]);
  expect(page.querySelector("details.add-device__advanced")).toBeNull();
  expect(page.textContent).not.toContain("Advanced");
  expect(page.textContent).not.toContain("Connect another way");
  expect(page.textContent).not.toContain("A Linux computer for agents");
  expect(page.textContent).not.toContain("Chrome");
  expect(page.textContent).not.toContain("Agent Phone");
  expect(page.textContent).not.toContain("Linux server");

  await click("Phone");
  expect(page.textContent).toContain(
    "Get the Opensteer app on the phone and sign in with the same Opensteer account.",
  );
  const phoneAdvanced = page.querySelector("details.add-device__advanced");
  const phoneAdvancedTitles = [
    ...(phoneAdvanced?.querySelectorAll(".option-row__title") ?? []),
  ].map((element) => element.textContent);
  expect(phoneAdvancedTitles).toEqual([
    "Let agents control an iPhone’s screen",
    "A phone only agents use",
  ]);
  expect(phoneAdvanced?.textContent).not.toContain("Agent Phone");

  // Back from iPhone screen control returns to Phone.
  await click("Let agents control an iPhone’s screen");
  await click("Back");
  expect(page.textContent).toContain(
    "Get the Opensteer app on the phone and sign in with the same Opensteer account.",
  );
  await click("Back");
  expect(
    [
      ...page.querySelectorAll(
        ".dialog__body > .add-device__choices > .option-row .option-row__title",
      ),
    ].map((element) => element.textContent),
  ).toEqual(["Mac", "Phone"]);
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
    root!.render(<AddDeviceDialog homeName="Home" onClose={() => undefined} />);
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
