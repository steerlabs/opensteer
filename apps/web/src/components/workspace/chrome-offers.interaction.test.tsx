// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { click, element, microtasksDrained, mount } from "./workspace.interaction.test-support.js";

async function cloud(path: string, ownMac: boolean, saved = false) {
  await mount(
    (client) => {
      const snapshot = client.getSnapshot();
      const machines = snapshot.machines.filter(
        (machine) =>
          machine.kind === "home" ||
          (ownMac && machine.status === "offline" && machine.device?.platform === "macos"),
      );
      vi.spyOn(client, "getSnapshot").mockReturnValue({ ...snapshot, machines });
      if (!saved) {
        Object.assign(client.rpc, {
          "browser.sources.get": async () => ({
            ok: true,
            data: { sources: [], sites: [], extensionDirectory: null },
          }),
        });
      }
      return path;
    },
    { mock: { throughWebsite: { email: "guest@example.test", homeKind: "cloud-computer" } } },
  );
  return document.body;
}

it.each([false, true])(
  "keeps the Chrome download in Settings only with a Mac (own Mac %s)",
  async (ownMac) => {
    const page = await cloud("/settings/sign-ins/chrome", ownMac);
    expect(page.querySelector("#chrome-profiles-title")).not.toBeNull();
    expect(Boolean(page.querySelector('a[href="/browser-extension.zip"]'))).toBe(ownMac);
    if (!ownMac) {
      expect(page.textContent).toContain("To connect Chrome, you need a Mac in Opensteer.");
      expect(page.textContent).not.toContain("Install the Opensteer Chrome extension");
    }
  },
);

it("keeps saved profiles and site controls after the Mac is removed, without another install offer", async () => {
  const page = await cloud("/settings/sign-ins", false, true);
  expect(page.textContent).toContain("Chrome on Studio");
  expect(page.textContent).toContain("Disconnect");
  expect(page.querySelector('[aria-label="Remove github.com"]')).not.toBeNull();
  expect(page.textContent).not.toContain("Connect another Chrome");
  expect(page.querySelector("[data-reconnect]")).toBeNull();
  await click(
    [...page.querySelectorAll("button")].find((button) => button.textContent === "Disconnect")!,
  );
  expect(page.textContent).toContain("Browsers already signed in stay signed in.");
  expect(page.textContent).not.toContain("You can connect it again anytime.");
});

it.each([false, true])(
  "only suggests setting up Chrome in a new tab with a Mac (own Mac %s)",
  async (ownMac) => {
    const page = await cloud("/?panel=browser", ownMac);
    if (!page.querySelector(".start-page"))
      await click(element(".side-section--tabs .side-new__main"));
    await microtasksDrained();
    expect(element(".start-page").textContent?.includes("Use Chrome sign-ins")).toBe(ownMac);
  },
);
