// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { MockHostClient } from "@opensteer/client/mock";
import type { App } from "@opensteer/core";
import { AppShareButton } from "./app-share.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
let client: MockHostClient | undefined;
afterEach(() => {
  act(() => root?.unmount());
  client?.dispose();
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

async function shown(name: string, change?: (app: App) => App) {
  client = new MockHostClient({ latencyMs: 0 });
  await client.load();
  const app = (await client.listApps()).find((held) => held.name === name)!;
  if (change) {
    const read = client.getApp.bind(client);
    vi.spyOn(client, "getApp").mockImplementation(async (appId) => change(await read(appId)));
  }
  const node = document.createElement("div");
  document.body.append(node);
  root = createRoot(node);
  await act(async () => root!.render(<AppShareButton appId={app.appId} hostClient={client!} />));
  const button = await vi.waitFor(() => {
    const found = node.querySelector<HTMLButtonElement>("button");
    expect(found).not.toBeNull();
    return found!;
  });
  await act(async () => button.click());
  const dialog = await vi.waitFor(() => {
    const found = document.querySelector<HTMLElement>('[role="dialog"]');
    expect(found).not.toBeNull();
    return found!;
  });
  const option = (label: string) =>
    [...dialog.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(
      (radio) => radio.textContent === label,
    )!;
  return { app, node, dialog, option };
}

it("shares a page app with anyone who has the link, shows the link to copy, and makes it private again", async () => {
  const { app, node, dialog, option } = await shown("Trip budget");
  expect(dialog.querySelector("h2")?.textContent).toBe("Share Trip budget");
  expect(option("Only you").getAttribute("aria-checked")).toBe("true");
  expect(option("Anyone with the link").getAttribute("aria-disabled")).toBe("false");
  expect(dialog.querySelector("code")).toBeNull();

  await act(async () => option("Anyone with the link").click());
  const link = await vi.waitFor(() => {
    const code = dialog.querySelector("code");
    expect(code?.textContent).toMatch(/^https:\/\/.*\?opensteer-share=/u);
    return code!.textContent!;
  });
  expect(option("Anyone with the link").getAttribute("aria-checked")).toBe("true");
  expect((await client!.getApp(app.appId)).shared).toBe(true);
  expect(dialog.textContent).toContain("without an Opensteer account");
  // The opener says it is shared.
  expect(node.querySelector("button")?.textContent).toBe("Shared");

  // Copy puts the link on the clipboard.
  const writeText = vi.fn(async () => undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  const copy = [...dialog.querySelectorAll("button")].find((b) => b.textContent === "Copy")!;
  await act(async () => copy.click());
  expect(writeText).toHaveBeenCalledWith(link);
  await vi.waitFor(() =>
    expect([...dialog.querySelectorAll("button")].some((b) => b.textContent === "Copied")).toBe(
      true,
    ),
  );

  // Only you: every link ends, and the link is gone from the control.
  await act(async () => option("Only you").click());
  await vi.waitFor(() => expect(option("Only you").getAttribute("aria-checked")).toBe("true"));
  expect(dialog.querySelector("code")).toBeNull();
  expect((await client!.getApp(app.appId)).shared).toBe(false);
  expect(node.querySelector("button")?.textContent).toBe("Share");
});

it("keeps a server app closed to visitors, with one sentence why", async () => {
  const { dialog, option } = await shown("Ferry tracker");
  expect(option("Anyone with the link").getAttribute("aria-disabled")).toBe("true");
  expect(dialog.textContent).toContain(
    "Only page apps can be shared for now: this app runs a server on your computer.",
  );
  await act(async () => option("Anyone with the link").click());
  expect(option("Only you").getAttribute("aria-checked")).toBe("true");
});

it("says so when no one else can reach this Home", async () => {
  const { dialog, option } = await shown("Reading list", (app) => ({
    ...app,
    access: { available: false, entries: [] },
  }));
  expect(option("Anyone with the link").getAttribute("aria-disabled")).toBe("true");
  expect(dialog.textContent).toContain(
    "Other people can't reach this Home, so its apps can't be shared.",
  );
});
