// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { mockConnectedAgents, mockSignInStatusFetch } from "@opensteer/client/mock";
import { everythingAgentGrant, createId } from "@opensteer/core";
import { MockHostClient } from "@opensteer/client/mock";
import { sessionExchangePath, type AgentConnectionConsent } from "@opensteer/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { returnToPlace } from "../account/sign-in-stands.js";
import { App } from "../app.js";
import { AgentConsent, McpAuthorization, McpAuthorizationLaunch } from "./mcp-authorization.js";
vi.mock("../app-routes.js", () => ({ AppRoutes: () => <main>The workspace</main> }));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
let host: MockHostClient | undefined;
beforeEach(
  () => void vi.useFakeTimers({ toFake: ["performance", "setInterval", "clearInterval"] }),
);
afterEach(() => {
  act(() => root?.unmount());
  host?.dispose();
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

async function allow(container: HTMLElement) {
  vi.advanceTimersByTime(1_000);
  await act(async () => button(container, "Allow").click());
}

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
    expect(container.querySelector("h1, h2")?.textContent).toBe("An agent wants in.");
    expect(container.querySelector(".agent-mark")).toBeNull();
    expect(container.querySelector(".agent-who__claim")?.textContent).toBe(
      "It calls itself: “Grok Verified”",
    );
    expect(container.querySelector('input[placeholder="Connection name"]')).toBeNull();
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
    expect(button(container, "Not now").disabled).toBe(false);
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
    expect(container.querySelector("h1, h2")?.textContent).toBe("AgentPay wants in.");
    expect(container.querySelector(".agent-mark")).not.toBeNull();
    expect(container.textContent).not.toContain("Asked for this");
    expect(container.textContent).toContain("Access would go to: https://agentpay.example");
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
    await allow(container);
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
    await allow(container);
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
  it.each([
    { redirectUri: "http://127.0.0.1:4999/cb", place: "browser", show: true },
    { redirectUri: "http://localhost:4999/cb", place: "browser", show: true },
    { redirectUri: "https://example.agent/callback", place: "browser", show: false },
    { redirectUri: "http://localhost:4999/cb", place: "code", show: false },
    { redirectUri: "http://localhost:4999/cb", place: "app", show: false },
  ])("explains where $redirectUri finishes in the $place", async ({ redirectUri, place, show }) => {
    host = new MockHostClient({
      latencyMs: 0,
      connectionConsent: consentFrom({
        redirectUri,
        resource: place === "code" ? "https://host.example/mcp" : window.location.origin + "/mcp",
      }),
      connectionConsentCode: "482913",
    });
    const container = await render(
      <McpAuthorization
        client={host}
        fetch={mockSignInStatusFetch(host)}
        finish={vi.fn()}
        onClose={place === "app" ? vi.fn() : undefined}
        requestId={signIn}
      />,
    );
    if (place === "code") await typeCode(container, "482913");
    else expect(container.textContent).toContain("482 913");
    const actions = button(container, "Allow").closest(".form-actions");
    if (show) {
      const note = actions?.previousElementSibling;
      expect(note?.textContent).toBe(
        "Press Allow on the computer “Example” runs on. If that’s another one, open the link there.",
      );
      expect(note?.querySelector("bdi")?.textContent).toBe("Example");
    } else {
      expect(container.textContent).not.toContain("Press Allow on the computer");
    }
  });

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
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "performance", "setInterval", "clearInterval"],
    });
    // The clocks just started again, and so does the second.
    await act(async () => button(app, "Allow").click());
    expect(finish).not.toHaveBeenCalled();
    await allow(app);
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
      vi.useFakeTimers({
        toFake: [
          "setTimeout",
          "clearTimeout",
          "Date",
          "performance",
          "setInterval",
          "clearInterval",
        ],
      });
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
          await vi.advanceTimersByTimeAsync(8000);
        });
      }
      if (outcome === "denied") await act(async () => button(container, "Not now").click());
      else await allow(container);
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
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance", "setInterval", "clearInterval"],
    });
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
    vi.advanceTimersByTime(800);
    await act(async () => button(container, "Allow").click());
    expect(dispatch).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "connection.authorize" }),
    );
    vi.advanceTimersByTime(300);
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

  it("keeps Connect in Opensteer and finishes an approval in the tab the agent opened", async () => {
    const origin = window.location.origin;
    host = new MockHostClient({
      latencyMs: 0,
      connectionConsent: consentFrom({ resource: origin + "/mcp" }),
      connectionConsentCode: "482913",
    });
    const original = vi.fn();
    const connected = vi.fn();
    const fetch = mockSignInStatusFetch(host);
    const page = await render(
      <>
        <McpAuthorization client={host} fetch={fetch} finish={original} requestId={signIn} />
        <div id="inside">
          <AgentConsent
            variant="embedded"
            client={host}
            requestId={signIn}
            fetch={fetch}
            onConnected={connected}
          />
        </div>
      </>,
    );
    const insidePage = page.querySelector<HTMLElement>("#inside")!;
    expect(insidePage.textContent).toContain("482 913");
    await allow(insidePage);
    await vi.waitFor(() => expect(connected).toHaveBeenCalledOnce());
    expect(original).toHaveBeenCalledExactlyOnceWith(
      origin + "/oauth/mcp/complete?request=" + signIn,
    );
    expect(page.querySelectorAll(".form-actions")).toHaveLength(0);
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
    await allow(container);
    expect(container.querySelector(".agent-consent__code-field [role='alert']")?.textContent).toBe(
      "That code doesn’t match. Check the page where you started and try again.",
    );
    expect(container.querySelector("#agent-consent-code")!.getAttribute("aria-invalid")).toBe(
      "true",
    );
    // Typing again clears what was said about the last code.
    await typeCode(container, "482913");
    expect(container.querySelector(".agent-consent__code-field [role='alert']")).toBeNull();
    await allow(container);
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
      await allow(container);
    }
    expect(container.textContent).toContain("This request expired");
    expect(container.textContent).toContain(
      "Too many wrong codes. Start connecting again from the agent.",
    );
    expect(container.querySelector("button")).toBeNull();
  });

  it("removes the Allow button when the request expires without another press", async () => {
    vi.useFakeTimers();
    try {
      host = new MockHostClient({ latencyMs: 0, connectionConsent: consentFrom() });
      const dispatch = vi.spyOn(host, "dispatch");
      const page = await render(<AgentConsent client={host} requestId={signIn} />);
      expect(button(page, "Allow")).toBeDefined();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10 * 60_000);
      });
      expect(page.textContent).toContain("This request expired");
      expect(page.querySelector(".form-actions")).toBeNull();
      expect(dispatch).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: "connection.authorize" }),
      );
    } finally {
      vi.useRealTimers();
    }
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
    await allow(container);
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
    await act(async () => button(container, "Not now").click());
    expect(dispatch.mock.calls.at(-1)![0]).toMatchObject({
      type: "connection.authorize",
      decision: { kind: "deny" },
    });
    expect(JSON.stringify(dispatch.mock.calls.at(-1)![0])).not.toContain("confirmationCode");
    expect(container.textContent).toContain("Denied. “Example” isn’t connected.");
    expect(finish).not.toHaveBeenCalled();
  });

  it("still asks the person to check a verified request that they just started", async () => {
    host = new MockHostClient({ latencyMs: 0 });
    await host.dispatch({
      type: "connection.intent.create",
      agent: "claude",
      idempotencyKey: "intent",
    });
    host.arriveSignIn({ consent: claudeSignIn(signIn), code: "482913" });
    const container = await render(<McpAuthorization client={host} requestId={signIn} />);
    expect(container.textContent).toContain("Only allow this if you started it yourself.");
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
      "Opensteer couldn’t match this request to one you started. Only allow this if you started it yourself.",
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
      "The Opensteer app asks for this code when you approve. Only enter it on your own devices.",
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

describe("an agent opens its request in a signed-out browser", () => {
  const connect = "https://connect-0b9a7c1e-6d43-4f0a-9c51-3a2e8f1d7b64.opensteer.test";
  const portal = "https://app.opensteer.test";
  const deploymentId = createId("deployment");
  const path = `/mcp-authorization?request=${signIn}&deploymentId=${deploymentId}`;
  const browser = (window as unknown as { happyDOM: { setURL(url: string): void } }).happyDOM;
  const original = window.location.href;

  afterEach(() => {
    window.sessionStorage.clear();
    window.localStorage.clear();
    vi.unstubAllGlobals();
    browser.setURL(original);
  });

  async function open({
    origin = connect,
    stands = false,
    moved = false,
    own = false,
    setup = false,
    request = path,
  } = {}) {
    browser.setURL(origin + request);
    if (moved)
      window.sessionStorage.setItem("opensteer.left-to-sign-in", JSON.stringify([Date.now(), ""]));
    const client = (host = new MockHostClient({
      latencyMs: 0,
      connectionConsent: consentFrom({ resource: origin + "/mcp" }),
      connectionConsentCode: "482913",
    }));
    const signedIn = client.getSnapshot();
    const snapshot = vi.spyOn(client, "getSnapshot").mockReturnValue({
      ...signedIn,
      session: "authentication-required",
      user: null,
      identityConfig: {
        ...signedIn.identityConfig!,
        setupState: setup ? "required" : "complete",
        machineOwner: own,
        homeKind: own ? "mac" : "cloud-computer",
        portalOrigin: own ? null : portal,
        oidcProviders: own ? [] : [{ id: "opensteer-account", label: "Account", type: "oidc" }],
      },
    });
    const replace = vi.spyOn(window.location, "replace").mockImplementation(() => {});
    const assign = vi.spyOn(window.location, "assign").mockImplementation(() => {});
    const dispatch = vi.spyOn(client, "dispatch");
    const status = vi.fn(mockSignInStatusFetch(client));
    const standing = vi.fn(async () => Response.json({ stands }));
    vi.stubGlobal("fetch", (url: URL | string, init: RequestInit) =>
      new URL(url).pathname === sessionExchangePath ? standing() : status(url, init),
    );
    const page = await render(<App hostClient={client} />);
    async function back(signedOut = false) {
      await act(async () => root!.unmount());
      window.history.replaceState(null, "", "/");
      returnToPlace();
      expect(window.location.href).toBe(origin + path);
      if (!signedOut) snapshot.mockReturnValue(signedIn);
      return render(<App hostClient={client} />);
    }
    return { page, client, replace, assign, dispatch, standing, status, back };
  }

  it("continues once through the website to the permission page for this request", async () => {
    const { replace, back, dispatch, status, assign } = await open({
      stands: true,
      request: path + "&view=extra#here",
    });
    expect(replace).toHaveBeenCalledExactlyOnceWith(`${portal}/auth/sign-in?silent=1`);
    expect(assign).not.toHaveBeenCalled();
    expect(status).not.toHaveBeenCalled();
    const page = await back();
    await vi.waitFor(() => expect(button(page, "Allow")).toBeDefined());
    expect(page.textContent).toContain("Example");
    expect(page.querySelector("#agent-consent-code")).toBeNull();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("stays on the request when a silent sign-in returns signed out", async () => {
    const { back, replace } = await open({ stands: true });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 61_000);
    const page = await back(true);
    expect(page.textContent).toContain("Sign in here");
    expect(replace).toHaveBeenCalledOnce();
  });

  it.each(["Continue", "Sign in another way"])(
    "keeps a waiting request through a move and a second return with %s",
    async (way) => {
      const { page, back, replace, status, dispatch } = await open({ stands: true, moved: true });
      expect(page.textContent).toContain("Opensteer moved to another computer");
      expect(status).not.toHaveBeenCalled();
      expect(replace).not.toHaveBeenCalled();
      await act(async () => button(page, way).click());
      if (way === "Sign in another way")
        await act(async () => button(page, "Continue with Google").click());
      expect(replace).toHaveBeenCalledOnce();
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(Date.now() + 61_000);
      const returned = await back(true);
      expect(returned.textContent).toContain("Review the agent in Opensteer");
      expect(replace).toHaveBeenCalledOnce();
      expect(dispatch).not.toHaveBeenCalled();
    },
  );

  it("checks for a move while the agent's page is open before signing in here", async () => {
    const { page, back, standing, replace, dispatch } = await open();
    standing.mockResolvedValueOnce(Response.json({ stands: true }));
    await act(async () => button(page, "Sign in here").click());
    expect(page.textContent).toContain("Opensteer moved to another computer");
    expect(replace).not.toHaveBeenCalled();
    await act(async () => button(page, "Continue").click());
    expect(replace).toHaveBeenCalledExactlyOnceWith(`${portal}/auth/sign-in?silent=1`);
    expect(button(await back(), "Allow")).toBeDefined();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("asks once for up to four seconds after Sign in here, then offers the providers", async () => {
    const { page, standing, replace } = await open();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    standing.mockImplementation(() => new Promise<Response>(() => {}));
    await act(async () => button(page, "Sign in here").click());
    expect(button(page, "Sign in here").disabled).toBe(true);
    expect(button(page, "Sign in here").querySelector(".spinner")).not.toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4000);
    });
    expect(page.textContent).toContain("Continue with Google");
    expect(page.textContent).not.toContain("ended");
    expect(standing).toHaveBeenCalledTimes(2);
    expect(replace).not.toHaveBeenCalled();
  });

  it("shows the code, app and phone, then finishes when answered on the phone", async () => {
    const { page, client, assign, dispatch, status } = await open();
    expect(page.textContent).toContain("Review the agent in Opensteer");
    expect(page.textContent).toContain(
      "An agent wants to connect. Open the Opensteer app on this computer, or sign in here, to choose what it can do. Nothing is allowed until you say so.",
    );
    expect(page.textContent).not.toContain("Example");
    expect(page.textContent).toContain("482 913");
    expect(page.querySelector("a")?.textContent).toBe("Open Opensteer");
    expect(page.querySelector(".agent-consent__qr svg")).not.toBeNull();
    expect(page.querySelector("button")?.textContent).toBe("Sign in here");
    expect(
      [
        ...page.querySelectorAll(
          "h1, a, button, .agent-consent__code-value, [role=status], svg[role=img]",
        ),
      ].map((element) => element.textContent),
    ).toEqual([
      "Review the agent in Opensteer",
      "Open Opensteer",
      "Sign in here",
      "482 913",
      "Waiting for you to approve in Opensteer…",
      "",
    ]);
    expect(status.mock.calls[0]?.[1]).toMatchObject({ credentials: "same-origin" });
    expect(dispatch).not.toHaveBeenCalled();
    await act(async () => {
      await client.dispatch({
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
    expect(assign).toHaveBeenCalledExactlyOnceWith(
      `${connect}/oauth/mcp/complete?request=${signIn}`,
    );
    expect(page.textContent).toContain("Answered in Opensteer");
    expect(page.querySelector("button")).toBeNull();
  });

  it.each([false, true])(
    "returns from the chosen provider to this request (expired %s)",
    async (expired) => {
      const { page, replace, back, dispatch } = await open({ request: path + "&view=extra#here" });
      await act(async () => button(page, "Sign in here").click());
      await act(async () => button(page, "Continue with Apple").click());
      expect(replace).toHaveBeenCalledExactlyOnceWith(`${portal}/auth/sign-in?provider=apple`);
      if (expired) {
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(Date.now() + 11 * 60_000);
      }
      const returned = await back();
      expect(dispatch).not.toHaveBeenCalled();
      if (expired) {
        expect(returned.textContent).toContain("This request expired");
        expect(returned.textContent).toContain("Start connecting again from the agent.");
        expect(returned.querySelector("button")).toBeNull();
      } else {
        expect(button(returned, "Allow")).toBeDefined();
        expect(returned.textContent).toContain("Example");
        expect(returned.querySelector("#agent-consent-code")).toBeNull();
        await allow(returned);
        expect(dispatch).toHaveBeenCalledWith(
          expect.objectContaining({
            type: "connection.authorize",
            requestId: signIn,
            decision: expect.objectContaining({ kind: "approve", confirmationCode: "482913" }),
          }),
        );
      }
    },
  );

  it("uses the Cloud Computer’s own sign-in at its direct address", async () => {
    const { page, replace, back, assign } = await open({ origin: "https://alex.opensteer.cloud" });
    expect(assign).not.toHaveBeenCalled();
    await act(async () => button(page, "Sign in here").click());
    expect(replace).toHaveBeenCalledExactlyOnceWith("https://identity.example.test/authorize");
    expect(button(await back(), "Allow")).toBeDefined();
  });

  it("keeps the app handoff alone on the person's own computer", async () => {
    const { page, standing } = await open({ own: true, origin: "http://127.0.0.1:4315" });
    expect(page.textContent).toContain("482 913");
    expect(page.textContent).toContain(
      "An agent wants to connect. Open the Opensteer app on this computer to choose what it can do. Nothing is allowed until you say so.",
    );
    expect(page.textContent!.indexOf("Open Opensteer")).toBeLessThan(
      page.textContent!.indexOf("482 913"),
    );
    expect(page.querySelector("button")).toBeNull();
    expect(standing).not.toHaveBeenCalled();
  });

  it("keeps setup first while the Home needs an owner", async () => {
    const { page, standing, status } = await open({ own: true, setup: true });
    expect(page.textContent).toContain("First run");
    expect(standing).not.toHaveBeenCalled();
    expect(status).not.toHaveBeenCalled();
  });

  it("keeps an invalid target on the invalid request page", async () => {
    const { page, replace, assign, status } = await open({ request: path + "!", stands: true });
    expect(page.textContent).toContain("This connection request is invalid.");
    expect(status).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
    expect(assign).not.toHaveBeenCalled();
  });

  it("shows the usual account refusal without reading the request", async () => {
    const { page, standing, status } = await open({ request: "/auth/error?error=another_account" });
    expect(page.textContent).toContain("This Opensteer belongs to a different account");
    expect(page.textContent).not.toContain("482 913");
    expect(standing).not.toHaveBeenCalled();
    expect(status).not.toHaveBeenCalled();
  });
});
