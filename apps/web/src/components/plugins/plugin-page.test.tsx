// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MockHostClient } from "@opensteer/client/mock";
import { PopUpProvider } from "../pop-up.js";
import { PluginPageView } from "./plugin-page.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const shell = vi.hoisted(() => ({ value: null as unknown }));
vi.mock("../app-shell.js", () => ({ useShell: () => shell.value }));
let root: Root | null = null;
beforeEach(() => {
  vi.spyOn(HTMLIFrameElement.prototype, "contentWindow", "get").mockReturnValue({
    postMessage: vi.fn(),
  } as unknown as Window);
});
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

it("shows a fresh frame of a plugin's page when the person retries a failed one", async () => {
  const client = new MockHostClient();
  vi.spyOn(client, "viewPluginPage")
    .mockResolvedValueOnce({ title: "Page", url: "https://host.test/page?first" })
    .mockResolvedValue({ title: "Page", url: "https://host.test/page?fresh" });
  shell.value = { hostClient: client, snapshot: client.getSnapshot() };
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () =>
    root!.render(
      <MemoryRouter>
        <PopUpProvider>
          <PluginPageView
            pluginId="app_11111111-1111-4111-8111-111111111111"
            title="Page"
            onClose={() => {}}
          />
        </PopUpProvider>
      </MemoryRouter>,
    ),
  );
  const first = document.querySelector("iframe")!;
  // The page loads without saying it is ready: the view offers to try again.
  await act(() => first.dispatchEvent(new Event("load")));
  const retry = document.querySelector('[role="alert"] button') as HTMLButtonElement;
  expect(retry).not.toBeNull();
  await act(async () => retry.click());
  const fresh = document.querySelector("iframe")!;
  expect(fresh.src).toBe("https://host.test/page?fresh");
  expect(document.querySelector('[role="alert"]')).toBeNull();
});
