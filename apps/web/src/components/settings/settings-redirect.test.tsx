// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import { SettingsRedirect } from "./settings-redirect.js";

const mountedRoots: Root[] = [];

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

afterEach(() => {
  for (const root of mountedRoots.splice(0)) act(() => root.unmount());
});

describe("SettingsRedirect", () => {
  it("preserves a nested computer path, query, and fragment", async () => {
    const router = await renderRedirect({
      entry: "/computers/rnr_123?panel=folders#shared",
      from: "/computers",
      route: "/computers/*",
      to: "/settings/devices",
    });

    expect(locationOf(router)).toBe("/settings/devices/rnr_123?panel=folders#shared");
  });

  it("sends the old Devices page, and every page under it, into Settings › Devices", async () => {
    const list = await renderRedirect({
      entry: "/devices",
      from: "/devices",
      route: "/devices/*",
      to: "/settings/devices",
    });
    expect(locationOf(list)).toBe("/settings/devices");

    const device = await renderRedirect({
      entry: "/devices/rnr_123#computer-app-mail",
      from: "/devices",
      route: "/devices/*",
      to: "/settings/devices",
    });
    expect(locationOf(device)).toBe("/settings/devices/rnr_123#computer-app-mail");

    const tools = await renderRedirect({
      entry: "/devices/rnr_123/tools/conn_1",
      from: "/devices",
      route: "/devices/*",
      to: "/settings/devices",
    });
    expect(locationOf(tools)).toBe("/settings/devices/rnr_123/tools/conn_1");

    const other = await renderRedirect({
      entry: "/devices/other/plg_1",
      from: "/devices",
      route: "/devices/*",
      to: "/settings/devices",
    });
    expect(locationOf(other)).toBe("/settings/devices/other/plg_1");

    // Folded into Account before Devices moved; it still lands there.
    const remote = await renderRedirect({
      entry: "/settings/devices/remote-access",
      from: "/settings/devices/remote-access",
      route: "/settings/devices/remote-access/*",
      to: "/settings/account",
    });
    expect(locationOf(remote)).toBe("/settings/account");
  });

  it("sends the old Account page to Settings › Account", async () => {
    const router = await renderRedirect({
      entry: "/account",
      from: "/account",
      route: "/account/*",
      to: "/settings/account",
    });
    expect(locationOf(router)).toBe("/settings/account");
  });

  it("keeps integration callback parameters on the canonical Agent tools route", async () => {
    const router = await renderRedirect({
      entry: "/settings/integrations?integrationAttempt=attempt_123#authorization",
      from: "/settings/integrations",
      route: "/settings/integrations",
      to: "/settings/plugins",
    });

    expect(locationOf(router)).toBe(
      "/settings/plugins?integrationAttempt=attempt_123#authorization",
    );
  });
});

async function renderRedirect(input: {
  readonly entry: string;
  readonly from: string;
  readonly route: string;
  readonly to: string;
}) {
  const router = createMemoryRouter(
    [
      {
        element: <SettingsRedirect from={input.from} to={input.to} />,
        path: input.route,
      },
      { element: <p>Destination</p>, path: "*" },
    ],
    { initialEntries: [input.entry] },
  );
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  mountedRoots.push(root);
  await act(async () => root.render(<RouterProvider router={router} />));
  return router;
}

function locationOf(router: Awaited<ReturnType<typeof renderRedirect>>): string {
  const { hash, pathname, search } = router.state.location;
  return `${pathname}${search}${hash}`;
}
