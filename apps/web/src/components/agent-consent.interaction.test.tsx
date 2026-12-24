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
    readonly homes?: readonly string[];
    readonly macOnline?: boolean;
  } = {},
) {
  const client = new MockHostClient({
    latencyMs: 0,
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
        browserProfileHomes: [...(options.homes ?? [cloudRunner, macRunner])],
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
  await vi.waitFor(() => expect(container.textContent).not.toMatch(/Loading/u));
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
const toggle = (scope: ParentNode, label: string) =>
  scope.querySelector<HTMLInputElement>(`input[role="switch"][aria-label="${label}"]`);
const modes = (container: HTMLElement) =>
  container.querySelector<HTMLElement>(
    '[role="radiogroup"][aria-label="Before it makes changes"]',
  )!;
const chosenMode = (container: HTMLElement) =>
  modes(container).querySelector<HTMLElement>('[aria-checked="true"]')!.dataset.value;
const pickMode = (container: HTMLElement, mode: string) =>
  act(async () => modes(container).querySelector<HTMLElement>(`[data-value="${mode}"]`)!.click());
/** Opens a plugin's row and turns it on, as given as its owner lets it be. */
async function give(container: HTMLElement, plugin: string) {
  const row = [...container.querySelectorAll<HTMLElement>(".rule-fold")].find((fold) =>
    fold.querySelector("button")?.textContent?.includes(plugin),
  )!;
  await act(async () => row.querySelector("button")!.click());
  await act(async () => row.querySelector<HTMLInputElement>('input[role="switch"]')!.click());
}
const authorizeCalls = (dispatch: {
  readonly mock: { readonly calls: readonly (readonly unknown[])[] };
}) =>
  dispatch.mock.calls
    .map((call) => call[0] as { readonly type: string })
    .filter(({ type }) => type === "connection.authorize");

describe("agent consent", () => {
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
    expect(container.querySelector(".notice--caution")?.textContent).toBe(
      "You didn’t start connecting “Grok” from Opensteer. Only allow it if you started it yourself.",
    );
    expect(container.textContent).not.toContain("Returns to");
    const checked = [
      ...container.querySelectorAll<HTMLInputElement>('input[type="radio"]:checked'),
    ];
    expect(checked.map((input) => input.value)).toEqual(["selected"]);
    expect(chosenMode(container)).toBe("approval-required");
    const on = [...container.querySelectorAll<HTMLInputElement>('input[role="switch"]:checked')];
    expect(on.map((input) => input.getAttribute("aria-label"))).toEqual(["New dedicated profile"]);
    expect(container.textContent).toContain(
      "This connected agent can’t approve its own requests, open your saved passwords or cards, or change your settings, except to turn off something you shared with it.",
    );
  });

  it("says when what it can use could not be read, and allows nothing until it is", async () => {
    host = consentHost();
    const get = host.rpc["access.get"];
    Object.defineProperty(host.rpc, "access.get", {
      value: vi.fn(get).mockRejectedValueOnce(new Error("offline")),
      configurable: true,
    });
    const { container } = await mount(host);
    await vi.waitFor(() => expect(buttonNamed(container, "Try again")).toBeTruthy());
    expect(buttonNamed(container, "Allow").disabled).toBe(true);
    await act(async () => buttonNamed(container, "Try again").click());
    await vi.waitFor(() => expect(buttonNamed(container, "Allow").disabled).toBe(false));
  });

  it("approves with exactly the chosen grant, creating the dedicated profile first", async () => {
    host = consentHost();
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
    // A profile says what it opens up: every site signed in there.
    expect(container.textContent).toContain(
      "Browser profile. It can use every site you’re signed in to there.",
    );
    await act(async () => toggle(container, "Shopping")!.click());
    await give(container, "Linear");
    await pickMode(container, "full-access");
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
        accessMode: "full-access",
        confirmationCode: "123456",
        grant: {
          scope: "selected",
          tasks: false,
          resources: expect.arrayContaining([
            { kind: "browser-profile", profileId: created },
            { kind: "browser-profile", profileId: shopping },
            expect.objectContaining({
              kind: "plugin",
              target: { kind: "installed", pluginId: "plg_linear" },
            }),
          ]),
        },
      },
    });
    // Approved on another device: the page where it started finishes it, never this one.
    expect(finish).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Done. “Grok” finishes connecting where it started.");
  });

  it("gives nothing of a plugin whose tools were all unticked", async () => {
    host = consentHost({ homes: [] });
    const dispatch = vi.spyOn(host, "dispatch").mockResolvedValue({
      type: "connection.authorize",
      completionPath: `/oauth/mcp/complete?request=${requestId}`,
    } as never);
    const { container } = await mount(host);
    await give(container, "Linear");
    await act(async () => buttonNamed(container, "Specific tools").click());
    await act(async () => buttonNamed(container, "Clear all").click());
    const boxes = [...container.querySelectorAll<HTMLInputElement>(".rule-check input")];
    expect(boxes.length).toBeGreaterThan(1);
    expect(boxes.some(({ checked }) => checked)).toBe(false);
    expect(toggle(container, "Use Linear")!.checked).toBe(false);
    expect(container.textContent).toContain("No tools are picked, so the agent can’t use it.");
    await act(async () => buttonNamed(container, "Allow").click());
    expect(dispatch.mock.calls[0]![0]).toMatchObject({
      decision: { kind: "approve", grant: { scope: "selected", tasks: false, resources: [] } },
    });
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
    expect(container.querySelector('input[role="switch"]')).toBeNull();
    // The fine print says what the choice allows: below Full access it asks first, at Full access
    // it and its tasks can change settings.
    expect(container.textContent).toContain(
      "This connected agent can’t approve its own requests or open your saved passwords or cards, and it asks you before it changes your settings.",
    );
    await pickMode(container, "full-access");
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

  it("lets it connect with nothing chosen", async () => {
    host = consentHost();
    const { container } = await mount(host);
    await act(async () => toggle(container, "New dedicated profile")!.click());
    expect(container.querySelector('input[role="switch"]:checked')).toBeNull();
    expect(buttonNamed(container, "Allow").disabled).toBe(false);
  });

  it("offers no new profile when no device can keep one", async () => {
    host = consentHost({ homes: [] });
    const { container } = await mount(host);
    expect(toggle(container, "New dedicated profile")).toBeNull();
    expect(container.querySelector('input[role="switch"]:checked')).toBeNull();
  });

  it("says when the device a new profile would be kept on is offline", async () => {
    host = consentHost({ homes: [macRunner], macOnline: false });
    const { container } = await mount(host);
    const keep = toggle(container, "New dedicated profile")!.closest(".card__row");
    expect(keep?.textContent).toContain("MacBook Pro is offline.");
  });

  it("reads the consent again when its verification changed, keeping the person’s choices", async () => {
    host = consentHost();
    const claude = mockConnectedAgents("seeded").connections.find(
      ({ label }) => label === "Claude",
    )!;
    const consent = {
      requestId,
      clientName: "Claude",
      redirectUri: "https://claude.ai/api/mcp/auth_callback",
      resource: "https://home.example/internal/v1/mcp",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };
    const reads = [
      {
        ...consent,
        identity: claude.identity!,
        identityAtConsent: claude.identityAtConsent!,
        verificationSnapshot: "a".repeat(64),
      },
      // Read again: the directory stopped vouching for it.
      {
        ...consent,
        verificationSnapshot: "b".repeat(64),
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
    const name = container.querySelector<HTMLInputElement>('input[placeholder="Connection name"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, "Mine");
      name.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => toggle(container, "Tasks")!.click());
    await pickMode(container, "full-access");

    await act(async () => buttonNamed(container, "Allow").click());
    // The screen is the agent as the Home now presents it, with one line beside Allow.
    expect(container.querySelector("h1")?.textContent).toBe("An agent wants to connect");
    expect(container.textContent).toContain("It calls itself: “Claude”");
    expect(container.querySelector(".form-actions")?.previousElementSibling?.textContent).toBe(
      "This agent’s verification changed. Review it again.",
    );
    expect(container.textContent).not.toContain("Already answered");
    expect(name.value).toBe("Mine");
    expect(toggle(container, "Tasks")!.checked).toBe(true);
    expect(chosenMode(container)).toBe("full-access");

    await act(async () => buttonNamed(container, "Allow").click());
    const [first, second] = authorizeCalls(dispatch) as unknown as {
      decision: { verificationSnapshot: string; label: string; accessMode: string; grant: unknown };
    }[];
    expect(first!.decision.verificationSnapshot).toBe("a".repeat(64));
    expect(second!.decision).toEqual({
      kind: "approve",
      label: "Mine",
      accessMode: "full-access",
      verificationSnapshot: "b".repeat(64),
      confirmationCode: "123456",
      grant: {
        scope: "selected",
        tasks: true,
        resources: expect.arrayContaining([{ kind: "browser-profile", profileId: created }]),
      },
    });
    expect((second!.decision.grant as { resources: unknown[] }).resources).toHaveLength(1);
    // The profile the first attempt created is reused, not made twice.
    expect(
      dispatch.mock.calls.filter(([command]) => command.type === "browser.profile.create"),
    ).toHaveLength(1);
    expect(finish).not.toHaveBeenCalled();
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
