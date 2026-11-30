// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { mockConnectedAgents, mockSignInStatusFetch } from "@opensteer/client/mock";
import { createId } from "@opensteer/core";
import { MockHostClient } from "@opensteer/client/mock";
import type { AgentConnectionConsent } from "@opensteer/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { McpAuthorization, McpAuthorizationLaunch } from "./mcp-authorization.js";
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
let host: MockHostClient | undefined;
afterEach(() => {
  act(() => root?.unmount());
  host?.dispose();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

function button(container: HTMLElement, text: string) {
  const found = [...container.querySelectorAll("button")].find(
    (candidate) => candidate.textContent === text,
  );
  if (!found) throw new Error(`No button ${text}`);
  return found;
}
async function typeCode(container: HTMLElement, value: string) {
  const field = container.querySelector<HTMLInputElement>("#agent-consent-code")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("signed-in MCP connection consent", () => {
  it.each([390, 1440])(
    "keeps an unverified claim separate and grants eligible Chrome at %d px",
    async (width) => {
      const sourceId = createId("browserSource");
      host = new MockHostClient({
        latencyMs: 0,
        connectionConsent: {
          requestId: "r".repeat(43),
          // The preview, as the Home, cleans the name where the client registers it.
          clientName: "Grok\u202e\nVerified",
          redirectUri: "https://example.agent/callback",
          resource: "https://host.example/internal/v1/mcp",
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          chromeTabs: [{ sourceId, computerName: "Work Mac", paired: true }],
          chromeTabsNeedPairing: true,
          chromeTabsRepairNames: ["Home Mac"],
        },
      });
      vi.spyOn(window, "innerWidth", "get").mockReturnValue(width);
      const container = document.body.appendChild(document.createElement("div"));
      container.style.width = `${width}px`;
      root = createRoot(container);
      await act(async () =>
        root!.render(
          <MemoryRouter>
            <McpAuthorization client={host!} requestId={"r".repeat(43)} />
          </MemoryRouter>,
        ),
      );
      expect(container.querySelector("h1, h2")?.textContent).toBe("An agent wants to connect");
      expect(container.querySelector(".agent-mark")).toBeNull();
      expect(container.querySelector(".agent-who__claim")?.textContent).toBe(
        "It calls itself: “Grok Verified”",
      );
      expect(
        container.querySelector<HTMLInputElement>('input[placeholder="Connection name"]')?.value,
      ).toBe("Grok Verified");
      expect(container.textContent).toContain(
        "To share tabs from Chrome on Home Mac, pair it again.",
      );
      expect(
        container.querySelector('[aria-label="Tabs you share from Chrome on Home Mac"]'),
      ).toBeNull();
      const chrome = container.querySelector<HTMLInputElement>(
        '[aria-label="Tabs you share from Chrome on Work Mac"]',
      )!;
      await act(async () => chrome.click());
      expect(chrome.checked).toBe(true);
      expect(container.textContent).toContain("only while you share it from Chrome’s toolbar");
    },
  );

  it.each([390, 1440])(
    "shows both verified origins and a quiet pairing hint at %d px",
    async (width) => {
      const { identity, identityAtConsent } = mockConnectedAgents("seeded").connections.find(
        ({ label }) => label === "Errand",
      )!;
      host = new MockHostClient({
        latencyMs: 0,
        connectionConsent: {
          requestId: "r".repeat(43),
          clientName: "Untrusted name",
          redirectUri: "https://agentpay.example/callback",
          resource: "https://host.example/internal/v1/mcp",
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          ...(identity ? { identity } : {}),
          ...(identityAtConsent ? { identityAtConsent } : {}),
          chromeTabs: [],
          chromeTabsNeedPairing: true,
        },
      });
      vi.spyOn(window, "innerWidth", "get").mockReturnValue(width);
      const container = document.body.appendChild(document.createElement("div"));
      container.style.width = `${width}px`;
      root = createRoot(container);
      await act(async () =>
        root!.render(
          <MemoryRouter>
            <McpAuthorization client={host!} requestId={"r".repeat(43)} />
          </MemoryRouter>,
        ),
      );
      expect(container.querySelector("h1, h2")?.textContent).toBe("AgentPay");
      expect(container.querySelector(".agent-mark")).not.toBeNull();
      expect(container.textContent).not.toContain("Asked for this");
      expect(container.textContent).toContain(
        "Holds the access: “AgentPay” · https://agentpay.example",
      );
      expect(container.textContent).not.toContain("Untrusted name");
      // The verified name is the heading; the line under it says only that it is verified.
      expect(container.querySelector(".agent-who__name")?.textContent).toBe("Verified");
      expect(container.textContent).not.toContain("Access goes to");
      expect(container.textContent).toContain(
        "To share tabs with a connected agent, pair Chrome again.",
      );
      expect(container.querySelector('[aria-label^="Tabs you share from Chrome"]')).toBeNull();
    },
  );

  it("discards an old approval response after the window receives another request", async () => {
    host = new MockHostClient({ latencyMs: 0, grantsAvailable: false });
    Object.defineProperty(host.rpc, "connections.authorization.get", {
      value: vi.fn(async ({ requestId }: { requestId: string }) => ({
        ok: true,
        data: {
          requestId,
          clientName: "Example",
          redirectUri: "https://example.agent/callback",
          resource: "https://host.example/internal/v1/mcp",
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        },
      })),
      configurable: true,
    });
    let finish:
      ((output: { type: "connection.authorize"; completionPath: string }) => void) | undefined;
    vi.spyOn(host, "dispatch").mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const opened = vi.fn();
    const onClose = vi.fn();
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () =>
      root!.render(
        <McpAuthorization
          client={host!}
          finish={opened}
          requestId={"r".repeat(43)}
          onClose={onClose}
        />,
      ),
    );
    await typeCode(container, "123456");
    await act(async () => button(container, "Allow").click());
    expect(finish).toBeTypeOf("function");
    await act(async () =>
      root!.render(
        <McpAuthorization
          client={host!}
          finish={opened}
          requestId={"s".repeat(43)}
          onClose={onClose}
        />,
      ),
    );
    await act(async () =>
      finish!({
        type: "connection.authorize",
        completionPath: `/oauth/mcp/complete?request=${"r".repeat(43)}`,
      }),
    );
    expect(opened).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain("finishes connecting");
  });
  it("resets the ceiling for a different request in the same client window", async () => {
    host = new MockHostClient({ latencyMs: 0 });
    Object.defineProperty(host.rpc, "connections.authorization.get", {
      value: vi.fn(async ({ requestId }: { requestId: string }) => ({
        ok: true,
        data: {
          requestId,
          clientName: requestId[0] === "r" ? "First agent" : "Second agent",
          redirectUri: "https://example.agent/callback",
          resource: "https://host.example/internal/v1/mcp",
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        },
      })),
      configurable: true,
    });
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () =>
      root!.render(<McpAuthorization client={host!} requestId={"r".repeat(43)} />),
    );
    const ceiling = (mode: string) =>
      container.querySelector<HTMLInputElement>(`input[type="radio"][value="${mode}"]`)!;
    await act(async () => ceiling("full-access").click());
    expect(ceiling("full-access").checked).toBe(true);
    await act(async () =>
      root!.render(<McpAuthorization client={host!} requestId={"s".repeat(43)} />),
    );
    expect(container.textContent).toContain("Second agent");
    expect(ceiling("approval-required").checked).toBe(true);
  });
  it("opens the installed client using request identifiers without granting access", async () => {
    const deploymentId = createId("deployment");
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    // The page reads its own sign-in's code with its browser's cookie, and shows it to type.
    // The first read answers at once; the held one waits for the person, until the page goes.
    const status = vi.fn(async (url: URL, init?: RequestInit) =>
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
            { status: 200, headers: { "content-type": "application/json" } },
          ),
    );
    await act(async () =>
      root!.render(
        <McpAuthorizationLaunch
          requestId={"r".repeat(43)}
          deploymentId={deploymentId}
          fetch={status as unknown as typeof fetch}
        />,
      ),
    );
    expect(container.textContent).toContain("482 913");
    expect(status.mock.calls[0]![1]).toMatchObject({ credentials: "same-origin" });
    const links = [...container.querySelectorAll("a")];
    expect(links).toHaveLength(1);
    expect(links[0]!.getAttribute("href")).toMatch(/^com\.opensteer\.opensteer:/);
    expect(links[0]!.getAttribute("href")).toContain(`deploymentId=${deploymentId}`);
    expect(links[0]!.getAttribute("href")).not.toMatch(/token|code|verifier/);
    expect(container.querySelector("input")).toBeNull();
    // A phone or tablet hands the same request to the mobile app instead,
    // including iPad Safari, which presents itself as a Mac.
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15",
    );
    vi.spyOn(navigator, "maxTouchPoints", "get").mockReturnValue(5);
    await act(async () =>
      root!.render(
        <McpAuthorizationLaunch
          requestId={"s".repeat(43)}
          deploymentId={deploymentId}
          fetch={status as unknown as typeof fetch}
        />,
      ),
    );
    expect(container.querySelector("a")!.getAttribute("href")).toMatch(/^com\.opensteer\.mobile:/);
  });
  it("opens from the desktop app's link with the code to type, and never opens the completion", async () => {
    host = new MockHostClient({
      latencyMs: 0,
      connectionConsent: {
        requestId: "r".repeat(43),
        clientName: "Example",
        redirectUri: "http://127.0.0.1:4999/cb",
        resource: "http://127.0.0.1:4310/internal/v1/mcp",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
      connectionConsentCode: "482913",
    });
    const opened = vi.fn();
    const status = vi.fn();
    const onClose = vi.fn();
    const onConnected = vi.fn();
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    // As the desktop app opens it from `/mcp-authorization` (`onMcpAuthorization`): its own
    // window, never the browser that started the sign-in, so it has no code of its own to read.
    await act(async () =>
      root!.render(
        <McpAuthorization
          client={host!}
          fetch={status as unknown as typeof fetch}
          finish={opened}
          onClose={onClose}
          onConnected={onConnected}
          requestId={"r".repeat(43)}
        />,
      ),
    );
    await vi.waitFor(() => expect(container.querySelector("#agent-consent-code")).not.toBeNull());
    expect(status).not.toHaveBeenCalled();
    const code = container.querySelector<HTMLInputElement>("#agent-consent-code")!;
    expect(code.inputMode).toBe("numeric");
    expect(code.autocomplete).toBe("one-time-code");
    expect(button(container, "Allow").disabled).toBe(true);
    // Pasted as the starting page shows it, in two groups.
    await typeCode(container, "482 913");
    expect(code.value).toBe("482913");
    await act(async () => button(container, "Allow").click());
    expect(container.textContent).toContain(
      "Done. “Example” finishes connecting where it started.",
    );
    expect(opened).not.toHaveBeenCalled();
    // The agent finished signing in where it started: its page is next.
    const listed = await host.rpc["connections.list"]({});
    const created = (listed.ok ? listed.data.connections : []).find(
      ({ clientName }) => clientName === "Example",
    );
    await vi.waitFor(() => expect(onConnected).toHaveBeenCalledWith(created!.id));
    expect(onConnected).toHaveBeenCalledOnce();
    expect(onClose).not.toHaveBeenCalled();
  });
  it("keeps the simple consent on a Home without grants, and defaults to an approval ceiling", async () => {
    host = new MockHostClient({ latencyMs: 0, grantsAvailable: false });
    Object.defineProperty(host.rpc, "connections.authorization.get", {
      value: vi.fn(async () => ({
        ok: true,
        data: {
          requestId: "r".repeat(43),
          clientName: "Example agent",
          redirectUri: "https://example.agent/callback",
          resource: "https://host.example/internal/v1/mcp",
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        },
      })),
      configurable: true,
    });
    const dispatch = vi.spyOn(host, "dispatch").mockRejectedValue(new Error("refused"));
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () =>
      root!.render(<McpAuthorization client={host!} requestId={"r".repeat(43)} />),
    );
    expect(dispatch).not.toHaveBeenCalled();
    expect(container.querySelector("h1, h2")?.textContent).toBe("An agent wants to connect");
    expect(container.textContent).toContain("It calls itself: “Example agent”");
    // Where access goes is said once, as the destination; not again as "Returns to".
    expect(container.textContent).not.toContain("Returns to");
    expect(container.textContent).toContain("Access goes to example.agent.");
    expect(container.textContent).not.toContain("What it can use");
    // The mode reads as it does for a connection: its work never runs with
    // the person's own engine settings.
    expect(container.textContent).not.toContain("a rule you set in the engine");
    expect(container.textContent).toContain("Asks you before anything that changes something.");
    expect(container.querySelector<HTMLInputElement>('input[type="radio"]:checked')!.value).toBe(
      "approval-required",
    );
    await typeCode(container, "123456");
    await act(async () => button(container, "Allow").click());
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "connection.authorize",
        decision: {
          kind: "approve",
          label: "Example agent",
          accessMode: "approval-required",
          confirmationCode: "123456",
        },
      }),
    );
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("approved");
  });
  it("never approves an expired or unreadable request", async () => {
    host = new MockHostClient({ latencyMs: 0 });
    const dispatch = vi.spyOn(host, "dispatch");
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root!.render(<McpAuthorization client={host!} requestId={null} />));
    expect(container.querySelector("button")).toBeNull();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("request is missing");
    expect(dispatch).not.toHaveBeenCalled();
  });
});

const signIn = "q".repeat(43);
function consentFrom(overrides: Partial<AgentConnectionConsent> = {}): AgentConnectionConsent {
  return {
    requestId: signIn,
    clientName: "Example",
    redirectUri: "https://example.agent/callback",
    resource: "https://host.example/internal/v1/mcp",
    expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
    ...overrides,
  };
}
/** Claude, verified by the agent directory, as its consent and the list of sign-ins carry it. */
function claudeSignIn(requestId: string): AgentConnectionConsent {
  const claude = mockConnectedAgents("seeded").connections.find(({ label }) => label === "Claude")!;
  return consentFrom({
    requestId,
    clientName: "Claude",
    redirectUri: "https://claude.ai/api/mcp/auth_callback",
    identity: claude.identity!,
    identityAtConsent: claude.identityAtConsent!,
  });
}
async function render(
  element: React.ReactElement,
  ready = (container: HTMLElement) => !container.textContent?.includes("Loading connection"),
) {
  const container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  await act(async () => root!.render(element));
  await vi.waitFor(() => expect(ready(container)).toBe(true));
  return container;
}

describe("approving a sign-in", () => {
  it("approves in one tap in the browser that started it, and finishes it there", async () => {
    // This page runs on the Home's origin with the cookie the sign-in set: it reads its own code.
    const origin = window.location.origin;
    host = new MockHostClient({
      latencyMs: 0,
      connectionConsent: consentFrom({ resource: `${origin}/internal/v1/mcp` }),
      connectionConsentCode: "482913",
    });
    const finish = vi.fn();
    const dispatch = vi.spyOn(host, "dispatch");
    const container = await render(
      <McpAuthorization
        client={host}
        fetch={mockSignInStatusFetch(host)}
        finish={finish}
        requestId={signIn}
      />,
    );
    expect(container.querySelector("#agent-consent-code")).toBeNull();
    expect(button(container, "Allow").disabled).toBe(false);
    await act(async () => button(container, "Allow").click());
    expect(dispatch.mock.calls.at(-1)![0]).toMatchObject({
      type: "connection.authorize",
      decision: { kind: "approve", confirmationCode: "482913" },
    });
    expect(finish).toHaveBeenCalledExactlyOnceWith(
      `${origin}/oauth/mcp/complete?request=${signIn}`,
    );
    expect(container.textContent).toContain("Approved. Finishing the connection…");
  });

  it("says a wrong code doesn't match, then approves with the right one", async () => {
    host = new MockHostClient({
      latencyMs: 0,
      connectionConsent: consentFrom(),
      connectionConsentCode: "482913",
    });
    const finish = vi.fn();
    const container = await render(
      <McpAuthorization client={host} finish={finish} requestId={signIn} />,
    );
    await typeCode(container, "111111");
    await act(async () => button(container, "Allow").click());
    expect(container.querySelector(".agent-consent__code-field [role='alert']")?.textContent).toBe(
      "That code doesn’t match. Check the page where you started and try again.",
    );
    expect(container.querySelector("#agent-consent-code")!.getAttribute("aria-invalid")).toBe(
      "true",
    );
    // Typing again clears what was said about the last code.
    await typeCode(container, "482913");
    expect(container.querySelector(".agent-consent__code-field [role='alert']")).toBeNull();
    await act(async () => button(container, "Allow").click());
    expect(container.textContent).toContain(
      "Done. “Example” finishes connecting where it started.",
    );
    expect(finish).not.toHaveBeenCalled();
  });

  it("says the sign-in ended after too many wrong codes, and offers nothing to approve", async () => {
    host = new MockHostClient({
      latencyMs: 0,
      connectionConsent: consentFrom(),
      connectionConsentCode: "482913",
    });
    const container = await render(<McpAuthorization client={host} requestId={signIn} />);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await typeCode(container, `00000${attempt}`);
      await act(async () => button(container, "Allow").click());
    }
    expect(container.textContent).toContain("This request expired");
    expect(container.textContent).toContain(
      "Too many wrong codes. Start connecting again from the agent.",
    );
    expect(container.querySelector("button")).toBeNull();
  });

  it("says a sign-in that expired while it was open expired", async () => {
    host = new MockHostClient({ latencyMs: 0, connectionConsent: consentFrom() });
    const { HostClientRequestError } = await import("@opensteer/client/host");
    const real = host.dispatch.bind(host);
    vi.spyOn(host, "dispatch").mockImplementation(async (command) => {
      if (command.type !== "connection.authorize") return real(command);
      throw new HostClientRequestError({
        code: "not_found",
        reason: "consent-expired",
        message: "This agent connection request expired. Start again from the agent.",
        status: 404,
      });
    });
    const container = await render(<McpAuthorization client={host} requestId={signIn} />);
    await typeCode(container, "482913");
    await act(async () => button(container, "Allow").click());
    expect(container.textContent).toContain("This request expired");
    expect(container.textContent).toContain("Start connecting again from the agent.");
    expect(container.textContent).not.toContain("Too many wrong codes");
  });

  it("denies without a code, and opens nothing", async () => {
    host = new MockHostClient({
      latencyMs: 0,
      connectionConsent: consentFrom(),
      connectionConsentCode: "482913",
    });
    const finish = vi.fn();
    const dispatch = vi.spyOn(host, "dispatch");
    const container = await render(
      <McpAuthorization client={host} finish={finish} requestId={signIn} />,
    );
    expect(button(container, "Allow").disabled).toBe(true);
    await act(async () => button(container, "Deny").click());
    expect(dispatch.mock.calls.at(-1)![0]).toMatchObject({
      type: "connection.authorize",
      decision: { kind: "deny" },
    });
    expect(JSON.stringify(dispatch.mock.calls.at(-1)![0])).not.toContain("confirmationCode");
    expect(container.textContent).toContain("Denied. “Example” isn’t connected.");
    expect(finish).not.toHaveBeenCalled();
  });

  it("says when the person just started connecting it, in place of the warning", async () => {
    host = new MockHostClient({ latencyMs: 0 });
    await host.dispatch({
      type: "connection.intent.create",
      agent: "claude",
      idempotencyKey: "intent",
    });
    host.arriveSignIn({ consent: claudeSignIn(signIn), code: "482913" });
    const container = await render(<McpAuthorization client={host} requestId={signIn} />, (page) =>
      Boolean(page.querySelector(".agent-consent__expected")),
    );
    expect(container.querySelector(".agent-consent__expected")?.textContent).toBe(
      "You started connecting Claude a moment ago.",
    );
    expect(container.querySelector(".agent-consent__warning")).toBeNull();
    // Expected or not, it still needs the code.
    expect(container.querySelector("#agent-consent-code")).not.toBeNull();
    expect(container.querySelector(".notice--warn")).toBeNull();
  });

  it("warns when two sign-ins say they are the same agent, and goes by the code", async () => {
    host = new MockHostClient({ latencyMs: 0 });
    await host.dispatch({
      type: "connection.intent.create",
      agent: "claude",
      idempotencyKey: "intent",
    });
    host.arriveSignIn({ consent: claudeSignIn(signIn), code: "482913" });
    host.arriveSignIn({ consent: claudeSignIn("p".repeat(43)), code: "137904" });
    const container = await render(<McpAuthorization client={host} requestId={signIn} />, (page) =>
      Boolean(page.querySelector(".notice--warn")),
    );
    expect(container.querySelector(".notice--warn")?.textContent).toBe(
      "2 sign-ins for Claude are waiting. Enter the code shown where you started.",
    );
    // Neither is the one the person chose: with two, a card that looks right proves nothing.
    expect(container.querySelector(".agent-consent__expected")).toBeNull();
    expect(container.querySelector(".agent-consent__warning")?.textContent).toBe(
      "You didn’t start connecting Claude from Opensteer. Only allow it if you started it yourself.",
    );
  });
});

describe("the page that started a sign-in, signed out", () => {
  const deploymentId = createId("deployment");

  it("shows its code large, waits, and finishes by itself once answered on another device", async () => {
    host = new MockHostClient({
      latencyMs: 0,
      connectionConsent: consentFrom(),
      connectionConsentCode: "482913",
    });
    const finish = vi.fn();
    const container = await render(
      <McpAuthorizationLaunch
        deploymentId={deploymentId}
        fetch={mockSignInStatusFetch(host)}
        finish={finish}
        requestId={signIn}
      />,
      (page) => Boolean(page.querySelector(".agent-consent__code-value")),
    );
    expect(container.querySelector(".agent-consent__code-value")?.textContent).toBe("482 913");
    expect(container.textContent).toContain(
      "When Opensteer asks for a code to approve this agent, enter this one.",
    );
    expect(container.querySelector(".agent-consent__status")?.textContent).toBe(
      "Waiting for you to approve in Opensteer…",
    );
    expect(container.querySelector("input")).toBeNull();
    // The person approves on their phone, typing the code.
    await act(async () => {
      await host!.dispatch({
        type: "connection.authorize",
        requestId: signIn,
        idempotencyKey: "phone",
        decision: {
          kind: "approve",
          label: "Example",
          accessMode: "approval-required",
          confirmationCode: "482913",
        },
      });
    });
    await vi.waitFor(() =>
      expect(finish).toHaveBeenCalledExactlyOnceWith(
        `${window.location.origin}/oauth/mcp/complete?request=${signIn}`,
      ),
    );
    expect(container.textContent).toContain("Answered in Opensteer. Returning to the agent…");
    expect(container.querySelector(".agent-consent__code-value")).toBeNull();
    expect(container.querySelector("a")).toBeNull();
  });

  it("says the sign-in ended when it expired or too many wrong codes ended it", async () => {
    host = new MockHostClient({
      latencyMs: 0,
      connectionConsent: consentFrom(),
      connectionConsentCode: "482913",
    });
    const finish = vi.fn();
    const container = await render(
      <McpAuthorizationLaunch
        deploymentId={deploymentId}
        fetch={mockSignInStatusFetch(host)}
        finish={finish}
        requestId={signIn}
      />,
      (page) => Boolean(page.querySelector(".agent-consent__code-value")),
    );
    await act(async () => {
      for (let attempt = 0; attempt < 5; attempt += 1)
        await host!
          .dispatch({
            type: "connection.authorize",
            requestId: signIn,
            idempotencyKey: `wrong-${attempt}`,
            decision: {
              kind: "approve",
              label: "Example",
              accessMode: "approval-required",
              confirmationCode: "000000",
            },
          })
          .catch(() => undefined);
    });
    await vi.waitFor(() =>
      expect(container.querySelector("h1")?.textContent).toBe("This sign-in ended"),
    );
    expect(container.textContent).toContain(
      "It expired, or too many wrong codes were entered. Start connecting again from the agent.",
    );
    expect(container.querySelector(".agent-consent__code-value")).toBeNull();
    expect(container.querySelector("a")).toBeNull();
    expect(finish).not.toHaveBeenCalled();
  });
});
