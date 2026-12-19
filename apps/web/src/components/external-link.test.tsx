// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { ExternalLink } from "./external-link.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
afterEach(() => vi.unstubAllGlobals());
const href = "https://provider.example/authorize";

async function press(bridge: Record<string, unknown>, authorization: boolean) {
  vi.stubGlobal("opensteerDesktop", bridge);
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <ExternalLink authorization={authorization} href={href}>
        Sign in
      </ExternalLink>,
    ),
  );
  await act(async () => container.querySelector("a")!.click());
  await act(async () => root.unmount());
}

it("opens a provider's sign-in with the app's own opener, and any other page outside", async () => {
  const bridge = {
    openAuthorizationUrl: vi.fn(async () => undefined),
    openExternalUrl: vi.fn(async () => undefined),
  };
  await press(bridge, true);
  expect(bridge.openAuthorizationUrl).toHaveBeenCalledExactlyOnceWith({ url: href });
  expect(bridge.openExternalUrl).not.toHaveBeenCalled();
  await press(bridge, false);
  expect(bridge.openAuthorizationUrl).toHaveBeenCalledOnce();
  expect(bridge.openExternalUrl).toHaveBeenCalledExactlyOnceWith({ url: href });
});

it("opens a sign-in outside on an older app that has no opener for it", async () => {
  const bridge = { openExternalUrl: vi.fn(async () => undefined) };
  await press(bridge, true);
  expect(bridge.openExternalUrl).toHaveBeenCalledExactlyOnceWith({ url: href });
});
