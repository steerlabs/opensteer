// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { createId } from "@opensteer/core";
import { HostClientRequestError, type HostSnapshot } from "@opensteer/client/host";
import { MockHostClient, mockConnectedAgents, mockDeviceMachine } from "@opensteer/client/mock";
import { MachineSummarySchema, type MachineSummary } from "@opensteer/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { McpAuthorization, McpAuthorizationLaunch } from "./mcp-authorization.js";
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | undefined;
let host: MockHostClient | undefined;
// A page that lands on the Home's origin reads its sign-in's code there; these pages started none.
beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify({ status: "expired" }), { status: 200 })),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  act(() => root?.unmount());
  host?.dispose();
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

const requestId = "g".repeat(43);
const cloudRunner = "rnr_00000000-0000-4000-8000-0000000000c1";
const macRunner = "rnr_00000000-0000-4000-8000-0000000000c2";
const shopping = "bpr_00000000-0000-4000-8000-000000000003";
const created = "bpr_00000000-0000-4000-8000-0000000000aa";
const approval = "con_00000000-0000-4000-8000-0000000000ab";
const macDevice = "dev_00000000-0000-4000-8000-0000000000d2";
const cloudDevice = "dev_00000000-0000-4000-8000-0000000000d1";

/** One of the person's devices, as the snapshot lists it. */
function machine(input: {
  readonly id: string;
  readonly name: string;
  readonly kind: "home" | "computer";
  readonly selfRunnerId: string;
  readonly online: boolean;
}): MachineSummary {
  return mockDeviceMachine({
    ...MachineSummarySchema.parse({
      id: input.id,
      kind: input.kind,
      name: input.name,
      ownership: input.kind === "home" ? "deployment" : "mine",
      allowedModules: input.kind === "home" ? ["agents", "browser", "shell"] : ["browser", "shell"],
      modules: {
        browser: { checkedAt: null, detail: null, readiness: "ready" },
        integrations: { checkedAt: null, detail: null, readiness: "ready" },
      },
      access: null,
      detail: null,
      enrollmentId: null,
      expiresAt: null,
      lastSeenAt: "2026-11-20T11:00:00.000Z",
      revocable: input.kind !== "home",
      status: input.online ? "online" : "offline",
    }),
    selfRunnerId: input.selfRunnerId,
  } as MachineSummary);
}

function consentHost(
  options: {
    readonly homes?: readonly string[] | undefined;
    readonly macOnline?: boolean;
    readonly grants?: boolean;
  } = {},
) {
  const client = new MockHostClient({
    latencyMs: 0,
    grantsAvailable: options.grants ?? true,
    connectionConsent: {
      requestId,
      clientName: "Grok",
      redirectUri: "https://grok.com/oauth/callback",
      resource: "https://home.example/internal/v1/mcp",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    },
  });
  const machines = [
    machine({
      id: cloudDevice,
      name: "Cloud Computer",
      kind: "home",
      selfRunnerId: cloudRunner,
      online: true,
    }),
    machine({
      id: macDevice,
      name: "MacBook Pro",
      kind: "computer",
      selfRunnerId: macRunner,
      online: options.macOnline !== false,
    }),
  ];
  const real = client.getSnapshot.bind(client);
  type Snapshot = ReturnType<typeof real>;
  const patched = new WeakMap<HostSnapshot, Snapshot>();
  vi.spyOn(client, "getSnapshot").mockImplementation(() => {
    const base = real();
    let next = patched.get(base);
    if (!next) {
      next = {
        ...base,
        machines,
        browserProfiles: [{ id: shopping, name: "Shopping", homeRunnerId: macRunner }],
        ...("homes" in options && options.homes === undefined
          ? { browserProfileHomes: undefined }
          : { browserProfileHomes: [...(options.homes ?? [cloudRunner, macRunner])] }),
      } as Snapshot;
      patched.set(base, next);
    }
    return next;
  });
  return client;
}

/**
 * As app.tsx renders it: the consent page stands before the app's router, with none around it.
 * This browser did not start the sign-in, so the person types its code (`code`, unless null).
 */
async function mount(
  client: MockHostClient,
  id: string | null = requestId,
  code: string | null = "123456",
) {
  const finish = vi.fn();
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () =>
    root!.render(<McpAuthorization client={client} finish={finish} requestId={id} />),
  );
  await vi.waitFor(() => expect(container.textContent).not.toContain("Loading connection request"));
  const field = container.querySelector<HTMLInputElement>("#agent-consent-code");
  if (field && code !== null) await typeInto(field, code);
  return { container, finish };
}

async function typeInto(field: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function buttonNamed(container: HTMLElement, text: string) {
  const found = [...container.querySelectorAll("button")].find(
    (button) => button.textContent === text || button.getAttribute("aria-label") === text,
  );
  if (!found) throw new Error(`No button ${text}`);
  return found;
}
function row(container: HTMLElement, title: string) {
  const found = [...container.querySelectorAll(".card__row, .agent-grant__check")].find((element) =>
    element.querySelector(".card__row-title")?.textContent?.startsWith(title),
  );
  if (!found) throw new Error(`No row ${title}`);
  return found as HTMLElement;
}
function detail(container: HTMLElement, title: string) {
  return row(container, title).querySelector(".card__row-detail")?.textContent;
}
const toggle = (scope: ParentNode, label: string) =>
  scope.querySelector<HTMLInputElement>(`input[role="switch"][aria-label="${label}"]`);
const device = (container: HTMLElement, id: string) =>
  container.querySelector<HTMLElement>(`#agent-grant-device-${id}`);
const summary = (container: HTMLElement) =>
  container.querySelector(".agent-grant__summary")?.textContent;
const authorizeCalls = (dispatch: {
  readonly mock: { readonly calls: readonly (readonly unknown[])[] };
}) =>
  dispatch.mock.calls
    .map((call) => call[0] as { readonly type: string })
    .filter(({ type }) => type === "connection.authorize");

describe("agent consent with grants", () => {
  it("opens on Choose what it can use, with a new dedicated profile on the Home and nothing else", async () => {
    host = consentHost();
    const { container } = await mount(host);
    expect(container.querySelector("h1")?.textContent).toBe("An agent wants to connect");
    expect(container.textContent).toContain(
      "Access goes to grok.com. Anyone who runs that service gets it.",
    );
    // Grok's name is only the one it gave itself: no verified mark, and it says so.
    expect(container.querySelector(".agent-who--verified")).toBeNull();
    expect(container.textContent).toContain("It calls itself: “Grok”");
    // Nobody chose to connect it from Opensteer: the warning says so, in place of the Home's own.
    expect(container.querySelector(".agent-consent__warning")?.textContent).toBe(
      "You didn’t start connecting “Grok” from Opensteer. Only allow it if you started it yourself.",
    );
    expect(container.textContent).not.toContain("Returns to");
    const checked = [
      ...container.querySelectorAll<HTMLInputElement>('input[type="radio"]:checked'),
    ];
    expect(checked.map((input) => input.value)).toEqual(["selected", "approval-required"]);
    // Supervised, Auto or Full access: a connected agent is never offered Auto-accept edits.
    expect(
      [...container.querySelectorAll<HTMLInputElement>('input[name="agent-consent-mode"]')].map(
        (input) => input.value,
      ),
    ).toEqual(["approval-required", "auto", "full-access"]);
    expect(summary(container)).toBe("Shared: New dedicated profile");
    // The Home's computer is open, its new dedicated profile on; the other device closed.
    const cloud = device(container, cloudDevice)!;
    expect(toggle(cloud, "New dedicated profile")?.checked).toBe(true);
    expect(toggle(cloud, "Everything on this computer")?.checked).toBe(false);
    expect(device(container, macDevice)).toBeNull();
    expect(
      container.querySelector<HTMLInputElement>('[aria-labelledby="agent-grant-tasks"]')!.checked,
    ).toBe(false);
    expect(container.textContent).toContain("Asks you before anything that changes something.");
    expect(container.textContent).not.toContain("This is the most powerful choice");
    expect(container.textContent).toContain(
      "This connected agent can’t approve its own requests, open your saved passwords or cards, or change your settings, except to turn off something you shared with it.",
    );
  });

  it("lists each profile under the device it lives on, and warns about shared sign-ins", async () => {
    host = consentHost();
    const { container } = await mount(host);
    expect(toggle(device(container, cloudDevice)!, "Shopping")).toBeNull();
    await act(async () => buttonNamed(container, "Show what’s on MacBook Pro").click());
    const mac = device(container, macDevice)!;
    expect(toggle(mac, "Shopping")?.checked).toBe(false);
    // A filled password is readable in the page, so the footer never says the agent "can't see" it.
    expect(container.textContent).toContain(
      "This connected agent gets full control of each profile you pick, including every site signed in there. It can’t open your saved passwords or cards. When it needs one, it asks you and Opensteer fills it in; once filled, the page and the agent can read it. A page it works in can replace what is on the clipboard.",
    );
    // The new profile is kept on one device: turned on here, it moves from the Home's computer.
    await act(async () => toggle(mac, "New dedicated profile")!.click());
    expect(toggle(device(container, cloudDevice)!, "New dedicated profile")?.checked).toBe(false);
    expect(toggle(mac, "New dedicated profile")?.checked).toBe(true);
    await act(async () => toggle(mac, "Shopping")!.click());
    expect(summary(container)).toBe("Shared: New dedicated profile · Shopping profile");
    expect(container.textContent).toContain(
      "This connected agent can use every site you’re signed in to in Shopping, as you.",
    );
  });

  it("reads approved apps once choosing, and says on each computer when none are approved", async () => {
    host = consentHost();
    const approved = vi.fn(async () => ({ ok: true as const, data: { apps: [] } }));
    Object.defineProperty(host.rpc, "integration.computer.apps.approved", {
      value: approved,
      configurable: true,
    });
    const plugins = vi.fn(host.rpc["plugins.installed.list"]);
    Object.defineProperty(host.rpc, "plugins.installed.list", {
      value: plugins,
      configurable: true,
    });
    const { container } = await mount(host);
    await vi.waitFor(() =>
      expect(device(container, cloudDevice)!.textContent).toContain(
        "No apps are approved for agents on this computer yet.",
      ),
    );
    expect(approved).toHaveBeenCalledOnce();
    expect(plugins).toHaveBeenCalledOnce();
    expect(toggle(device(container, cloudDevice)!, "All apps")?.checked).toBe(false);
    expect(container.querySelector('a[href="/settings/devices"]')?.textContent).toBe(
      "Open Devices",
    );
    // Everything is read once: choosing everything and back reads nothing again.
    await act(async () =>
      container.querySelector<HTMLInputElement>('input[value="everything"]')!.click(),
    );
    await act(async () =>
      container.querySelector<HTMLInputElement>('input[value="selected"]')!.click(),
    );
    expect(approved).toHaveBeenCalledOnce();
  });

  it("says under Accounts when no plugins are installed", async () => {
    host = consentHost();
    Object.defineProperty(host.rpc, "plugins.installed.list", {
      value: vi.fn(async () => ({
        ok: true as const,
        data: { engine: { status: "ready" }, plugins: [], cursor: null, local: [] } as never,
      })),
      configurable: true,
    });
    const { container } = await mount(host);
    const accounts = () =>
      container.querySelector('section[aria-labelledby="agent-grant-accounts"]')?.textContent;
    await vi.waitFor(() => expect(accounts()).toContain("No plugins installed."));
    expect(accounts()).toContain(
      "Services you’ve connected. It works with them directly, without opening an app or a browser.",
    );
  });

  it("says when a list could not be read, and reads it again on Try again", async () => {
    host = consentHost();
    const approved = vi
      .fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue({ ok: true, data: { apps: [] } });
    Object.defineProperty(host.rpc, "integration.computer.apps.approved", {
      value: approved,
      configurable: true,
    });
    const { container } = await mount(host);
    await vi.waitFor(() =>
      expect(device(container, cloudDevice)!.textContent).toContain("Couldn’t load this list."),
    );
    await act(async () => buttonNamed(container, "Try again").click());
    await vi.waitFor(() =>
      expect(device(container, cloudDevice)!.textContent).toContain(
        "No apps are approved for agents on this computer yet.",
      ),
    );
  });

  it("turns Tasks on with its plain warning", async () => {
    host = consentHost();
    const { container } = await mount(host);
    const tasks = container.querySelector<HTMLInputElement>(
      '[aria-labelledby="agent-grant-tasks"]',
    )!;
    // Its safety modes say what its tasks can touch, and the safety check is the engine's own.
    expect(container.textContent).toContain(
      "Its tasks run under the engine’s own safety check. Its own direct actions ask you before anything that changes something.",
    );
    expect(container.textContent).toContain(
      "Never asks. It can change anything in your Agent home, and anything else on that computer that your user account can.",
    );
    expect(container.textContent).not.toContain("Opensteer checks each action");
    expect(detail(container, "Tasks")).toBe(
      "Lets it run tasks on Cloud Computer: read and change files and run commands there. The tasks it starts work in your Agent home. In Auto and Full access, they can change files there without asking you, including your agent instructions and skills.",
    );
    await act(async () => tasks.click());
    expect(container.textContent).toContain(
      "This is the most powerful choice. Work it starts can change anything on Cloud Computer that Opensteer can, inside the safety mode below. Opensteer can stop what happens next, but can’t undo what an agent already did.",
    );
  });

  it("approves with exactly the chosen grant, creating the dedicated profile first", async () => {
    host = consentHost();
    const approved = vi.fn(async () => ({
      ok: true as const,
      data: {
        apps: [
          {
            connectionId: approval,
            machineId: macDevice,
            name: "Notes",
            iconPng: null,
            target: {
              kind: "app",
              app: { bundleId: "com.apple.Notes", displayName: "Notes", teamId: "ABCDE12345" },
            },
          },
        ],
      },
    }));
    Object.defineProperty(host.rpc, "integration.computer.apps.approved", {
      value: approved,
      configurable: true,
    });
    Object.defineProperty(host.rpc, "plugins.installed.list", {
      value: vi.fn(async () => ({
        ok: true,
        data: {
          engine: { state: "ready" },
          cursor: null,
          plugins: [{ id: "calendar", slug: "calendar", name: "Calendar", access: "all" }],
          local: [],
        },
      })),
      configurable: true,
    });
    const dispatch = vi.spyOn(host, "dispatch").mockImplementation(async (command) => {
      if (command.type === "browser.profile.create")
        return {
          type: "browser.profile.create",
          profile: { id: created, name: "Grok", homeRunnerId: cloudRunner },
        } as never;
      if (command.type === "connection.authorize")
        return {
          type: "connection.authorize",
          completionPath: `/oauth/mcp/complete?request=${requestId}`,
        } as never;
      throw new Error(`unexpected ${command.type}`);
    });
    const { container, finish } = await mount(host);
    await act(async () => buttonNamed(container, "Show what’s on MacBook Pro").click());
    await vi.waitFor(() => expect(toggle(device(container, macDevice)!, "Notes")).not.toBeNull());
    // The consent says what an app or a phone screen gives the agent, the clipboard included.
    expect(container.textContent).toContain(
      "sees and controls each one you turn on as you would, so it can paste what’s on that device’s clipboard.",
    );
    await act(async () => toggle(device(container, macDevice)!, "Notes")!.click());
    await vi.waitFor(() => expect(toggle(container, "Calendar")).not.toBeNull());
    // Shared at the widest level its owner allows, then narrowed to Read beside its switch.
    await act(async () => toggle(container, "Calendar")!.click());
    const level = container.querySelector<HTMLSelectElement>(
      'select[aria-label="Access for Calendar"]',
    )!;
    expect([...level.options].map((option) => option.textContent)).toEqual([
      "Read",
      "Read and write",
    ]);
    expect(level.value).toBe("read-write");
    await act(async () => {
      level.value = "read";
      level.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () =>
      container.querySelector<HTMLInputElement>('input[value="auto"]')!.click(),
    );
    await act(async () => buttonNamed(container, "Allow").click());
    expect(dispatch.mock.calls.map(([command]) => command.type)).toEqual([
      "browser.profile.create",
      "connection.authorize",
    ]);
    expect(dispatch.mock.calls[0]![0]).toMatchObject({
      input: { name: "Grok", homeRunnerId: cloudRunner },
    });
    expect(dispatch.mock.calls[1]![0]).toMatchObject({
      requestId,
      decision: {
        kind: "approve",
        label: "Grok",
        accessMode: "auto",
        confirmationCode: "123456",
        grant: {
          scope: "selected",
          tasks: false,
          resources: [
            { kind: "browser-profile", profileId: created },
            {
              kind: "computer-app",
              approvalId: approval,
              deviceId: macDevice,
              app: { kind: "mac-app", bundleId: "com.apple.notes", teamId: "ABCDE12345" },
            },
            { kind: "plugin", access: "read", target: { kind: "installed", pluginId: "calendar" } },
          ],
        },
      },
    });
    // Approved on another device: the page where it started finishes it, never this one.
    expect(finish).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Done. “Grok” finishes connecting where it started.");
  });

  it("reuses the created profile when an approval is retried", async () => {
    host = consentHost();
    let authorizeAttempts = 0;
    const dispatch = vi.spyOn(host, "dispatch").mockImplementation(async (command) => {
      if (command.type === "browser.profile.create")
        return {
          type: "browser.profile.create",
          profile: { id: created, name: "Grok", homeRunnerId: cloudRunner },
        } as never;
      if (command.type === "connection.authorize" && ++authorizeAttempts === 1)
        throw new HostClientRequestError({ code: "bad_request", message: "no", status: 400 });
      return {
        type: "connection.authorize",
        completionPath: `/oauth/mcp/complete?request=${requestId}`,
      } as never;
    });
    const { container } = await mount(host);
    await act(async () => buttonNamed(container, "Allow").click());
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "The connection couldn’t be approved. Try again.",
    );
    await act(async () => buttonNamed(container, "Allow").click());
    expect(
      dispatch.mock.calls.filter(([command]) => command.type === "browser.profile.create"),
    ).toHaveLength(1);
    expect(authorizeCalls(dispatch)).toHaveLength(2);
  });

  it("gives everything without creating a profile, and notes what settings also need", async () => {
    host = consentHost();
    const dispatch = vi.spyOn(host, "dispatch");
    const { container } = await mount(host);
    await act(async () =>
      container.querySelector<HTMLInputElement>('input[value="everything"]')!.click(),
    );
    expect(container.querySelector("#agent-grant-devices")).toBeNull();
    expect(container.querySelector(".agent-grant__summary")).toBeNull();
    expect(container.textContent).toContain("Changing your settings also needs Full access.");
    // The fine print says what the choice allows: below Full access it asks first, at Full access
    // it and its tasks can change settings.
    expect(container.textContent).toContain(
      "This connected agent can’t approve its own requests or open your saved passwords or cards, and it asks you before it changes your settings.",
    );
    await act(async () =>
      container.querySelector<HTMLInputElement>('input[value="full-access"]')!.click(),
    );
    expect(container.textContent).toContain(
      "With everything at Full access, it and the tasks it starts can change your settings.",
    );
    expect(container.textContent).not.toContain("or change your settings");
    await act(async () => buttonNamed(container, "Allow").click());
    expect(dispatch.mock.calls.map(([command]) => command.type)).toEqual(["connection.authorize"]);
    expect(dispatch.mock.calls[0]![0]).toMatchObject({
      decision: { grant: { scope: "everything" }, accessMode: "full-access" },
    });
  });

  it("denies without creating anything", async () => {
    host = consentHost();
    const dispatch = vi.spyOn(host, "dispatch");
    const { container } = await mount(host);
    await act(async () => buttonNamed(container, "Deny").click());
    expect(dispatch.mock.calls.map(([command]) => command)).toEqual([
      expect.objectContaining({ type: "connection.authorize", decision: { kind: "deny" } }),
    ]);
  });

  it("says when nothing is chosen, without blocking Allow", async () => {
    host = consentHost();
    const { container } = await mount(host);
    await act(async () =>
      toggle(device(container, cloudDevice)!, "New dedicated profile")!.click(),
    );
    expect(summary(container)).toBe("Nothing is shared yet.");
    expect(container.textContent).toContain(
      "This connected agent can connect, but can’t use anything until you choose something.",
    );
    expect(buttonNamed(container, "Allow").disabled).toBe(false);
  });

  it("asks for Browser on a Device first when no Device can keep a profile", async () => {
    host = consentHost({ homes: [] });
    const { container } = await mount(host);
    expect(summary(container)).toBe("Nothing is shared yet.");
    expect(toggle(container, "New dedicated profile")).toBeNull();
    expect(container.querySelector("#agent-grant-devices")?.parentElement?.textContent).toContain(
      "Turn on Browser on a device first",
    );
  });

  it("lets an older profile placement decide where the new profile lives", async () => {
    host = consentHost({ homes: undefined });
    const { container } = await mount(host);
    // The Home places it: offered on its own computer, with no device named.
    expect(summary(container)).toBe("Shared: New dedicated profile");
    expect(toggle(device(container, cloudDevice)!, "New dedicated profile")?.checked).toBe(true);
    expect(container.textContent).not.toContain("On Cloud Computer");
  });

  it("says the profile waits for its Device when that Device is offline", async () => {
    host = consentHost({ homes: [macRunner], macOnline: false });
    const { container } = await mount(host);
    expect(container.textContent).toContain(
      "None of your devices are online. This connected agent can use its profile once MacBook Pro is back.",
    );
  });

  it("reads the consent again when its verification changed, keeping the choices still offered", async () => {
    host = consentHost();
    const [workMac, homeMac] = [createId("browserSource"), createId("browserSource")];
    const claude = mockConnectedAgents("seeded").connections.find(
      ({ label }) => label === "Claude",
    )!;
    const consent = {
      requestId,
      clientName: "Claude",
      redirectUri: "https://claude.ai/api/mcp/auth_callback",
      resource: "https://home.example/internal/v1/mcp",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      grantsAvailable: true as const,
    };
    const reads = [
      {
        ...consent,
        identity: claude.identity!,
        identityAtConsent: claude.identityAtConsent!,
        verificationSnapshot: "a".repeat(64),
        chromeTabs: [
          { sourceId: workMac, computerName: "Work Mac", paired: true },
          { sourceId: homeMac, computerName: "Home Mac", paired: true },
        ],
      },
      // Read again: the directory stopped vouching for it, and one Chrome is no longer paired.
      {
        ...consent,
        verificationSnapshot: "b".repeat(64),
        chromeTabs: [{ sourceId: workMac, computerName: "Work Mac", paired: true }],
      },
    ];
    let read = 0;
    Object.defineProperty(host.rpc, "connections.authorization.get", {
      value: vi.fn(async () => ({ ok: true, data: reads[Math.min(read++, 1)] })),
      configurable: true,
    });
    const dispatch = vi.spyOn(host, "dispatch").mockImplementation(async (command) => {
      if (command.type === "browser.profile.create")
        return {
          type: "browser.profile.create",
          profile: { id: created, name: "Mine", homeRunnerId: cloudRunner },
        } as never;
      if (authorizeCalls(dispatch).length === 1)
        throw new HostClientRequestError({
          code: "conflict",
          reason: "consent-verification-changed",
          message: "This agent’s verification changed. Review it again.",
          status: 409,
        });
      return { type: "connection.authorize", completionPath: "/oauth/done" } as never;
    });
    const { container, finish } = await mount(host);
    expect(container.querySelector("h1")?.textContent).toBe("Claude");
    // A shared tab is one tab, with what the person already allowed its site in Chrome.
    expect(container.textContent).toContain("read that tab’s own cookies.");
    expect(container.textContent).toContain(
      "In this tab it can use what you already allowed the site in Chrome, such as the camera, microphone, location and notifications.",
    );
    const name = container.querySelector<HTMLInputElement>('input[placeholder="Connection name"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, "Mine");
      name.dispatchEvent(new Event("input", { bubbles: true }));
    });
    for (const label of [
      "Tabs you share from Chrome on Work Mac",
      "Tabs you share from Chrome on Home Mac",
    ])
      await act(async () =>
        container.querySelector<HTMLInputElement>(`[aria-label="${label}"]`)!.click(),
      );
    await act(async () =>
      container.querySelector<HTMLInputElement>('[aria-labelledby="agent-grant-tasks"]')!.click(),
    );
    await act(async () =>
      container.querySelector<HTMLInputElement>('input[value="auto"]')!.click(),
    );

    await act(async () => buttonNamed(container, "Allow").click());
    // The screen is the agent as the Home now presents it, with one line beside Allow.
    expect(container.querySelector("h1")?.textContent).toBe("An agent wants to connect");
    expect(container.textContent).toContain("It calls itself: “Claude”");
    expect(container.querySelector(".form-actions")?.previousElementSibling?.textContent).toBe(
      "This agent’s verification changed. Review it again.",
    );
    expect(container.textContent).not.toContain("Already answered");
    expect(name.value).toBe("Mine");
    expect(
      container.querySelector<HTMLInputElement>(
        '[aria-label="Tabs you share from Chrome on Work Mac"]',
      )!.checked,
    ).toBe(true);
    expect(
      container.querySelector('[aria-label="Tabs you share from Chrome on Home Mac"]'),
    ).toBeNull();
    expect(
      container.querySelector<HTMLInputElement>('[aria-labelledby="agent-grant-tasks"]')!.checked,
    ).toBe(true);
    expect(container.querySelector<HTMLInputElement>('input[value="auto"]')!.checked).toBe(true);

    await act(async () => buttonNamed(container, "Allow").click());
    const [first, second] = authorizeCalls(dispatch) as unknown as {
      decision: { verificationSnapshot: string; label: string; accessMode: string; grant: unknown };
    }[];
    expect(first!.decision.verificationSnapshot).toBe("a".repeat(64));
    expect(second!.decision).toEqual({
      kind: "approve",
      label: "Mine",
      accessMode: "auto",
      verificationSnapshot: "b".repeat(64),
      confirmationCode: "123456",
      grant: {
        scope: "selected",
        tasks: true,
        resources: expect.arrayContaining([
          { kind: "browser-profile", profileId: created },
          { kind: "chrome-tabs", sourceId: workMac },
        ]),
      },
    });
    expect((second!.decision.grant as { resources: unknown[] }).resources).toHaveLength(2);
    // The profile the first attempt created is reused, not made twice.
    expect(
      dispatch.mock.calls.filter(([command]) => command.type === "browser.profile.create"),
    ).toHaveLength(1);
    expect(finish).not.toHaveBeenCalled();
  });

  it("offers every choice, none of them ruled out", async () => {
    host = consentHost();
    const { container } = await mount(host);
    expect(container.textContent).not.toContain("doesn’t allow");
    expect(
      [...container.querySelectorAll<HTMLInputElement>('input[type="radio"]')].some(
        (input) => input.disabled,
      ),
    ).toBe(false);
  });

  it("says a request expired, or was already answered, and never offers Allow", async () => {
    host = consentHost();
    const { container } = await mount(host, "x".repeat(43));
    expect(container.textContent).toContain("This request expired");
    expect(container.textContent).toContain("Start connecting again from the agent.");
    expect(
      [...container.querySelectorAll("button")].some((button) => button.textContent === "Allow"),
    ).toBe(false);
    act(() => root?.unmount());
    host.dispose();

    host = consentHost();
    vi.spyOn(host, "dispatch").mockImplementation(async (command) => {
      if (command.type === "browser.profile.create")
        return {
          type: "browser.profile.create",
          profile: { id: created, name: "Grok", homeRunnerId: cloudRunner },
        } as never;
      throw new HostClientRequestError({ code: "conflict", message: "answered", status: 409 });
    });
    const second = await mount(host);
    await act(async () => buttonNamed(second.container, "Allow").click());
    expect(second.container.textContent).toContain("Already answered");
    expect(second.container.textContent).toContain("You answered this on another device.");
  });

  it("offers Try again when the request could not be read", async () => {
    host = consentHost();
    const get = host.rpc["connections.authorization.get"];
    Object.defineProperty(host.rpc, "connections.authorization.get", {
      value: vi.fn(get).mockRejectedValueOnce(new Error("offline")),
      configurable: true,
    });
    const { container } = await mount(host);
    expect(container.textContent).toContain("Can’t review this request");
    await act(async () => buttonNamed(container, "Try again").click());
    await vi.waitFor(() => expect(container.textContent).toContain("An agent wants to connect"));
  });
});

describe("agent consent launch page", () => {
  it("offers the request to the phone as a code on a computer, and approves nothing", async () => {
    const deploymentId = createId("deployment");
    // The page started this sign-in: it reads its code at once, then waits for an answer.
    const status = async (url: URL, init?: RequestInit) =>
      url.searchParams.get("wait") === "1"
        ? new Promise<Response>((_resolve, reject) =>
            init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)),
          )
        : new Response(
            JSON.stringify({
              status: "waiting",
              code: "482913",
              expiresAt: new Date(Date.now() + 60_000).toISOString(),
            }),
          );
    vi.stubGlobal("fetch", vi.fn(status));
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Chrome/140 Safari/537.36",
    );
    vi.spyOn(navigator, "maxTouchPoints", "get").mockReturnValue(0);
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () =>
      root!.render(<McpAuthorizationLaunch requestId={requestId} deploymentId={deploymentId} />),
    );
    const code = container.querySelector('svg[role="img"]');
    expect(code?.getAttribute("aria-label")).toBe(
      "Code that opens this request in Opensteer on your phone",
    );
    expect(container.textContent).toContain("Or scan with your phone to review it there.");
    expect(container.querySelectorAll("a")).toHaveLength(1);

    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0)",
    );
    await act(async () =>
      root!.render(<McpAuthorizationLaunch requestId={requestId} deploymentId={deploymentId} />),
    );
    expect(container.querySelector('svg[role="img"]')).toBeNull();
  });
});
