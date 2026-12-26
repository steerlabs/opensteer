// @vitest-environment happy-dom

import { MockHostClient } from "@opensteer/client/mock";
import type { McpServer } from "@opensteer/protocol";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { McpServersCard } from "./mcp-servers-card.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  document.body.replaceChildren();
});

type SignIn = (server: McpServer, onDone: () => void) => void;

async function mount(
  options: {
    readonly connected?: boolean;
    readonly driver?: { readonly mcpServers?: string[] };
    readonly enabled?: boolean;
    readonly onSignIn?: SignIn | null;
    readonly onlyCompanyPlugins?: boolean;
  } = {},
) {
  const mock = new MockHostClient();
  if (options.onlyCompanyPlugins)
    mock.mockCompany("joined", {
      limits: { says: [], refused: { plugins: "Not allowed by Acme." } },
    });
  const list = vi.fn(mock.rpc["harness.mcpServers.list"]);
  const dispatch = vi.fn(mock.dispatch.bind(mock));
  const client = new Proxy(mock, {
    get: (target, key) => {
      if (key === "rpc") return { "harness.mcpServers.list": list };
      if (key === "dispatch") return dispatch;
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const onError = vi.fn();
  const { environments, harnesses } = client.getSnapshot();
  const account = harnesses.find(({ driverKind }) => driverKind === "claude")!;
  const found = environments.find(({ id }) => id === account.environmentId)!;
  const environment = {
    ...found,
    connected: options.connected ?? true,
    harnessDrivers: found.harnessDrivers.map((driver) =>
      driver.driverKind === "claude" && driver.readiness !== "unavailable"
        ? { ...driver, ...options.driver }
        : driver,
    ),
  };
  const container = document.createElement("div");
  document.body.append(container);
  const root: Root = createRoot(container);
  cleanups.push(() => {
    act(() => root.unmount());
    mock.dispose();
  });
  await act(async () =>
    root.render(
      <MemoryRouter>
        <McpServersCard
          account={{ ...account, enabled: options.enabled ?? true }}
          client={client}
          engineName="Claude"
          environment={environment}
          onError={onError}
          onSignIn={options.onSignIn === undefined ? vi.fn() : options.onSignIn}
        />
      </MemoryRouter>,
    ),
  );
  const toggle = () => container.querySelector<HTMLButtonElement>(".settings-disclosure__toggle")!;
  return {
    container,
    dispatch,
    list,
    onError,
    open: () => act(async () => toggle().click()),
    row: (title: string) =>
      [...container.querySelectorAll<HTMLElement>(".mcp-server")].find(
        (row) => row.querySelector(".ai-model__name")?.textContent === title,
      )!,
    status: () => container.querySelector(".settings-disclosure__status")?.textContent ?? null,
    titles: () =>
      [...container.querySelectorAll(".ai-model__name")].map(({ textContent }) => textContent),
  };
}

describe("an account's MCP servers in Settings", () => {
  it("is one line that starts nothing until it is opened", async () => {
    const { container, list, open, status, titles } = await mount();
    expect(container.textContent).toBe("MCP servers");
    expect(list).not.toHaveBeenCalled();
    await open();
    expect(list).toHaveBeenCalledOnce();
    expect(titles()).toEqual(["database", "github", "Linear", "vercel", "cloudflare", "posthog"]);
    expect(status()).toBe("2 on · 1 failed");
    // Closing and opening it again shows what it has.
    await open();
    await open();
    expect(list).toHaveBeenCalledOnce();
  });

  it("turns no more on where the company allows only its own plugins, and still turns off", async () => {
    const { container, open, row } = await mount({ onlyCompanyPlugins: true });
    await open();
    expect(row("github").querySelector("input")!.disabled).toBe(false);
    expect(row("vercel").querySelector("input")!).toMatchObject({ checked: false, disabled: true });
    expect(row("posthog").querySelector("button")).toBeNull();
    expect(container.textContent).toContain("No more can be turned on here. Not allowed by Acme.");
  });

  it("gives each server one control: a switch, a sign-in, or another try", async () => {
    const { container, open, row } = await mount();
    await open();
    for (const server of container.querySelectorAll(".mcp-server"))
      expect(server.querySelectorAll("button, input")).toHaveLength(1);
    expect(row("github").querySelector("input")!.checked).toBe(true);
    expect(row("vercel").querySelector("input")!.checked).toBe(false);
    expect(row("posthog").querySelector("button")!.getAttribute("aria-label")).toBe(
      "Sign in to posthog",
    );
    expect(row("database").textContent).toContain("Couldn’t start: spawn uvx ENOENT");
    expect(row("database").querySelector("button")!.textContent).toBe("Try again");
  });

  it("turns one off at once, without moving it or asking the engine again", async () => {
    const { dispatch, list, open, row, status, titles } = await mount();
    await open();
    const before = titles();
    await act(async () => row("github").querySelector("input")!.click());
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        enabled: false,
        mcpServer: "github",
        type: "harness.mcpServer.set",
      }),
    );
    expect(row("github").querySelector("input")!.checked).toBe(false);
    expect(row("github").className).toContain("is-off");
    expect(titles()).toEqual(before);
    expect(status()).toBe("1 on · 1 failed");
    expect(list).toHaveBeenCalledOnce();
  });

  it("puts the switch back and says why when the change did not reach the computer", async () => {
    const { dispatch, onError, open, row } = await mount();
    await open();
    dispatch.mockRejectedValueOnce(new Error("offline"));
    await act(async () => row("github").querySelector("input")!.click());
    expect(row("github").querySelector("input")!.checked).toBe(true);
    expect(onError).toHaveBeenCalledOnce();
  });

  it("shows a server on as soon as its sign-in is done", async () => {
    const onSignIn = vi.fn<SignIn>();
    const { open, row } = await mount({ onSignIn });
    await open();
    await act(async () => row("posthog").querySelector("button")!.click());
    const [server, onDone] = onSignIn.mock.calls[0]!;
    expect(server).toMatchObject({ name: "plugin:posthog:posthog", title: "posthog" });
    await act(async () => onDone());
    expect(row("posthog").querySelector("input")!.checked).toBe(true);
  });

  it("says it couldn't look, and looks again when asked", async () => {
    const { container, list, open, titles } = await mount();
    list.mockRejectedValueOnce(new Error("offline"));
    await open();
    expect(titles()).toEqual([]);
    const again = [...container.querySelectorAll("button")].find(
      ({ textContent }) => textContent === "Try again",
    )!;
    await act(async () => again.click());
    expect(titles()).toHaveLength(6);
  });

  it("explains an empty list", async () => {
    const { container, list, open } = await mount();
    list.mockResolvedValueOnce({ data: { servers: [] }, ok: true });
    await open();
    expect(container.textContent).toContain("Servers you add to Claude on this computer");
  });

  it("isn't there for an engine that can't report them, or an account that is off or away", async () => {
    const { stateKind } = new MockHostClient()
      .getSnapshot()
      .harnesses.find(({ driverKind }) => driverKind === "claude")!;
    for (const options of [
      { driver: { mcpServers: [] } },
      // The engine reports them, but this kind of account runs in a home without the person's.
      { driver: { mcpServers: [stateKind === "ambient" ? "isolated" : "ambient"] } },
      { connected: false },
      { enabled: false },
    ]) {
      const { container } = await mount(options);
      expect(container.textContent).toBe("");
    }
  });
});
