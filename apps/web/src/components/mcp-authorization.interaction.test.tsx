// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { mockConnectedAgents, mockSignInStatusFetch } from "@opensteer/client/mock";
import { everythingAgentGrant, createId } from "@opensteer/core";
import { MockHostClient } from "@opensteer/client/mock";
import type { AgentConnectionConsent } from "@opensteer/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentConsent, McpAuthorization, McpAuthorizationLaunch } from "./mcp-authorization.js";
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
let host: MockHostClient | undefined;
afterEach(() => {
  act(() => root?.unmount());
  host?.dispose();
  vi.useRealTimers();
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
  it.each([390, 1440])("keeps an unverified claim separate at %d px", async (width) => {
    host = new MockHostClient({
      latencyMs: 0,
      connectionConsent: {
        requestId: "r".repeat(43),
        // The preview, as the Home, cleans the name where the client registers it.
        clientName: "Grok\u202e\nVerified",
        redirectUri: "https://example.agent/callback",
        resource: "https://host.example/internal/v1/mcp",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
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
  });

  it("lets an agent only be denied while the company takes none, and says so", async () => {
    host = new MockHostClient({
      latencyMs: 0,
      connectionConsent: {
        requestId: "r".repeat(43),
        clientName: "Grok",
        redirectUri: "https://example.agent/callback",
        resource: "https://host.example/internal/v1/mcp",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
    });
    host.mockCompany("limited");
    const container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
    await act(async () =>
      root!.render(
        <MemoryRouter>
          <McpAuthorization client={host!} requestId={"r".repeat(43)} />
        </MemoryRouter>,
      ),
    );
    await typeCode(container, "482913");
    expect(container.querySelector(".inline-failure")?.textContent).toBe("Not allowed by Acme.");
    expect(button(container, "Allow").disabled).toBe(true);
    expect(button(container, "Deny").disabled).toBe(false);
  });

  it.each([320, 390, 1440])("shows both verified origins at %d px", async (width) => {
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
    const everything = () => container.querySelector<HTMLInputElement>('input[value="everything"]');
    await vi.waitFor(() => expect(everything()).not.toBeNull());
    await act(async () => everything()!.click());
    expect(container.textContent).toContain(
      "It sees the app and clicks and types there as you. In a browser, that’s every site you’re signed in to. On a phone, it sees the whole screen and taps as you, in every app.",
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
  });

  it("discards an old approval response after the window receives another request", async () => {
    host = new MockHostClient({ latencyMs: 0 });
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
    const dispatch = host.dispatch.bind(host);
    vi.spyOn(host, "dispatch").mockImplementation((command) =>
      command.type === "connection.authorize"
        ? new Promise((resolve) => {
            finish = resolve as never;
          })
        : dispatch(command),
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
    await vi.waitFor(() => expect(button(container, "Allow").disabled).toBe(false));
    await act(async () => button(container, "Allow").click());
    // Its new dedicated profile is made first.
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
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
      container.querySelector<HTMLElement>(
        `[role="radiogroup"][aria-label="Before it makes changes"] [data-value="${mode}"]`,
      );
    await vi.waitFor(() => expect(ceiling("full-access")).not.toBeNull());
    await act(async () => ceiling("full-access")!.click());
    expect(ceiling("full-access")!.getAttribute("aria-checked")).toBe("true");
    await act(async () =>
      root!.render(<McpAuthorization client={host!} requestId={"s".repeat(43)} />),
    );
    expect(container.textContent).toContain("Second agent");
    await vi.waitFor(() =>
      expect(ceiling("approval-required")?.getAttribute("aria-checked")).toBe("true"),
    );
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
  it("keeps Opensteer open and finishes in the signed-in agent tab", async () => {
    const origin = window.location.origin;
    host = new MockHostClient({
      latencyMs: 0,
      connectionConsent: consentFrom({ resource: `${origin}/internal/v1/mcp` }),
      connectionConsentCode: "482913",
    });
    const fetch = mockSignInStatusFetch(host);
    const finish = vi.fn();
    const assign = vi.spyOn(window.location, "assign").mockImplementation(() => {});
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    const dispatch = vi.spyOn(host, "dispatch");
    const container = await render(
      <>
        <McpAuthorization client={host} requestId={signIn} fetch={fetch} finish={finish} />
        <section id="app">
          <AgentConsent client={host} requestId={signIn} fetch={fetch} />
        </section>
      </>,
    );
    const app = container.querySelector<HTMLElement>("#app")!;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await act(async () => button(app, "Allow").click());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6000);
    });
    expect(open).not.toHaveBeenCalled();
    expect(app.querySelector("a")).toBeNull();
    expect(assign).not.toHaveBeenCalled();
    expect(finish).toHaveBeenCalledExactlyOnceWith(
      `${origin}/oauth/mcp/complete?request=${signIn}`,
    );
    expect(
      dispatch.mock.calls.filter(([action]) => action.type === "connection.authorize"),
    ).toHaveLength(1);
    expect(container.querySelector("button")).toBeNull();
  });

  it.each(["arrives", "approved with one second left", "denied"])(
    "offers a manual finish only while an approved connection is missing (%s)",
    async (outcome) => {
      const origin = window.location.origin;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      host = new MockHostClient({
        latencyMs: 0,
        connectionConsent: consentFrom({
          clientName: "ChatGPT",
          resource: `${origin}/internal/v1/mcp`,
          expiresAt: new Date(Date.now() + 10_000).toISOString(),
        }),
        connectionConsentCode: "482913",
      });
      const open = vi.spyOn(window, "open").mockReturnValue(null);
      const container = await render(
        <AgentConsent
          client={host}
          requestId={signIn}
          fetch={mockSignInStatusFetch(host)}
          variant="embedded"
        />,
      );
      // A browser may take a while to return, even though the Home already has the decision.
      const list = host.rpc["connections.list"];
      const gate = Promise.withResolvers<void>();
      Object.defineProperty(host.rpc, "connections.list", {
        configurable: true,
        value: async () => {
          await gate.promise;
          return list({});
        },
      });
      if (outcome === "approved with one second left") {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(9000);
        });
      }
      await act(async () => button(container, outcome === "denied" ? "Deny" : "Allow").click());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(4999);
      });
      expect(container.textContent).not.toContain("This request expired");
      expect(container.querySelector("a")).toBeNull();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(open).not.toHaveBeenCalled();
      if (outcome !== "denied") {
        const link = container.querySelector("a");
        expect(link?.href).toBe(`${origin}/oauth/mcp/complete?request=${signIn}`);
        expect(link?.target).toBe("_blank");
        expect(link?.textContent).toContain("Finish in");
        expect(link?.textContent).toContain("ChatGPT");
        expect(container.textContent).not.toContain("Done.");
        // The old deadline no longer applies, even if the list is slow to return.
        await act(async () => {
          await vi.advanceTimersByTimeAsync(5001);
        });
        expect(container.querySelector("a")).toBe(link);
      }
      await act(async () => gate.resolve());
      expect(container.querySelector("a")).toBeNull();
    },
  );

  it("retires an open form as soon as another tab answers, including after Back", async () => {
    host = new MockHostClient({ latencyMs: 0, connectionConsent: consentFrom() });
    const container = await render(<AgentConsent client={host} requestId={signIn} />);
    expect(button(container, "Allow")).toBeDefined();
    await act(async () => {
      await host!.dispatch({
        type: "connection.authorize",
        requestId: signIn,
        idempotencyKey: "elsewhere",
        decision: { kind: "deny" },
      });
    });
    expect(container.textContent).toContain("Already answered");
    expect(container.querySelector("input,button")).toBeNull();
    await act(async () =>
      root!.render(<AgentConsent key="back" client={host!} requestId={signIn} />),
    );
    expect(container.textContent).toContain("Already answered");
    expect(container.querySelector("input,button")).toBeNull();
  });

  it("checks a form restored from the browser cache before another answer", async () => {
    host = new MockHostClient({ latencyMs: 0, connectionConsent: consentFrom() });
    const container = await render(<AgentConsent client={host} requestId={signIn} />);
    expect(button(container, "Allow")).toBeDefined();
    Object.defineProperty(host.rpc, "connections.authorization.get", {
      configurable: true,
      value: async () => ({
        ok: false,
        error: { code: "not_found", reason: "consent-answered", message: "Answered" },
      }),
    });
    await act(async () => {
      window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
    });
    expect(container.textContent).toContain("Already answered");
    expect(container.querySelector("input,button")).toBeNull();
  });

  it("retires the form at expiry without waiting for another click", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    host = new MockHostClient({
      latencyMs: 0,
      connectionConsent: consentFrom({ expiresAt: new Date(Date.now() + 5000).toISOString() }),
    });
    const container = await render(<AgentConsent client={host} requestId={signIn} />);
    expect(button(container, "Allow")).toBeDefined();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5001);
    });
    expect(container.textContent).toContain("This request expired");
    expect(container.querySelector("input,button")).toBeNull();
  });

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
    // Expected or not, it still needs the code.
    expect(container.querySelector("#agent-consent-code")).not.toBeNull();
    expect(container.querySelector(".notice--caution")).toBeNull();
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
      Boolean(page.querySelector(".notice--caution")),
    );
    // Neither is the one the person chose: with two, a card that looks right proves nothing.
    expect(container.querySelector(".agent-consent__expected")).toBeNull();
    expect(
      [...container.querySelectorAll(".notice--caution")].map((notice) => notice.textContent),
    ).toEqual([
      "You didn’t start connecting Claude from Opensteer. Only allow it if you started it yourself.",
      "2 sign-ins for Claude are waiting. Enter the code shown where you started.",
    ]);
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
          grant: everythingAgentGrant,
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
              grant: everythingAgentGrant,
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
