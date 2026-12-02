// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import {
  claudeCodeAddCommand,
  claudeConnectorLink,
  codexAddCommand,
  cursorInstallLink,
  externalAgentsReach,
} from "@opensteer/client/host";
import { MockHostClient, mockConnectedAgents } from "@opensteer/client/mock";
import type { AgentConnectionConsent } from "@opensteer/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ShellContext } from "../../app-shell.js";
import type { SettingsView } from "../primitives.js";
import { ExternalAgentsSection } from "./external-agents.js";
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
let host: MockHostClient | undefined;
afterEach(() => {
  act(() => root?.unmount());
  host?.dispose();
  document.body.replaceChildren();
});

const view = {
  administrator: true,
  facts: { desktop: true, onThisComputer: true, remote: false },
} as unknown as SettingsView;

async function mount(client: MockHostClient) {
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const context = { hostClient: client, snapshot: client.getSnapshot() } as unknown as ShellContext;
  await act(async () =>
    root!.render(
      <MemoryRouter>
        <ShellContext value={context}>
          <ExternalAgentsSection client={client} view={view} />
        </ShellContext>
      </MemoryRouter>,
    ),
  );
  return container;
}

function copyIn(scope: Element) {
  const found = [...scope.querySelectorAll("button")].find((b) => b.textContent === "Copy");
  if (!found) throw new Error("No Copy button");
  return found;
}

function button(label: string) {
  const found = document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  if (!found) throw new Error(`No ${label} button`);
  return found;
}

describe("Connected agents: adding an agent", () => {
  it("keeps a failed first load visible and recovers on an explicit retry", async () => {
    host = new MockHostClient({ latencyMs: 0 });
    Object.defineProperty(host.rpc, "connections.list", {
      value: vi.fn(host.rpc["connections.list"]).mockRejectedValueOnce(new Error("offline")),
      configurable: true,
    });
    const page = await mount(host);
    await vi.waitFor(() =>
      expect(page.textContent).toContain("Couldn't load your connected agents."),
    );
    expect(button("Add Another agent").disabled).toBe(true);
    const retry = [...page.querySelectorAll("button")].find((b) => b.textContent === "Try again")!;
    await act(async () => retry.click());
    await vi.waitFor(() => expect(button("Add Another agent").disabled).toBe(false));
    expect(page.textContent).not.toContain("Couldn't load your connected agents.");
  });

  it("waits for the initial connection list before taking the setup baseline", async () => {
    host = new MockHostClient({ latencyMs: 0 });
    let finish:
      | ((value: Awaited<ReturnType<NonNullable<typeof host>["rpc"]["connections.list"]>>) => void)
      | undefined;
    Object.defineProperty(host.rpc, "connections.list", {
      value: vi.fn(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      ),
      configurable: true,
    });
    const page = await mount(host);
    await vi.waitFor(() => expect(page.textContent).toContain("Turn on Remote access first"));
    expect(button("Add Another agent").disabled).toBe(true);
    await act(async () => finish!({ ok: true, data: { connections: [] } }));
    expect(button("Add Another agent").disabled).toBe(false);
    await act(async () => button("Add Another agent").click());
    await act(async () => copyIn(document.querySelector('[role="dialog"]')!).click());
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      "Waiting for Another agent to ask…",
    );
  });

  it("asks for Remote access before cloud agents, and shows a connection approved while setting up", async () => {
    host = new MockHostClient({
      latencyMs: 0,
      connectionConsent: {
        requestId: "r".repeat(43),
        clientName: "Terminal agent",
        redirectUri: "http://127.0.0.1:4999/cb",
        resource: "http://127.0.0.1:4315/internal/v1/mcp",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
    });
    const dispatch = vi.spyOn(host, "dispatch");
    const page = await mount(host);
    await vi.waitFor(() => expect(page.textContent).toContain("Turn on Remote access first"));
    expect(button("Add ChatGPT").disabled).toBe(true);
    expect(button("Add Perplexity").disabled).toBe(true);
    expect(button("Add Claude Code").disabled).toBe(false);
    await act(async () => button("Add Another agent").click());
    const dialog = document.querySelector('[role="dialog"]')!;
    // A Personal Host reached on its own computer offers its loopback address.
    expect(dialog.textContent).toContain("http://127.0.0.1:4315/internal/v1/mcp");
    // Nothing is said to be waiting until the person copies the address.
    expect(dialog.querySelector('[role="status"]')?.textContent).toBe("");
    await act(async () => copyIn(dialog).click());
    expect(dialog.textContent).toContain("Waiting for Another agent to ask…");
    // "Another agent" names no agent in the directory: nothing is said to the Home.
    expect(
      dispatch.mock.calls.some(([command]) => command.type === "connection.intent.create"),
    ).toBe(false);
    await act(async () => {
      await host!.dispatch({
        type: "connection.authorize",
        requestId: "r".repeat(43),
        idempotencyKey: "consent",
        decision: {
          kind: "approve",
          label: "Terminal agent",
          accessMode: "approval-required",
        },
      });
    });
    await vi.waitFor(() => expect(dialog.textContent).toContain("“Terminal agent” is connected."));
  });
});

const base = "/settings/external-agents";
let path = "";
function Where() {
  path = useLocation().pathname;
  return null;
}
async function mountAt(client: MockHostClient) {
  const container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  const context = { hostClient: client, snapshot: client.getSnapshot() } as unknown as ShellContext;
  await act(async () =>
    root!.render(
      <MemoryRouter initialEntries={[base]}>
        <ShellContext value={context}>
          <Routes>
            <Route
              path={`${base}/*`}
              element={
                <>
                  <Where />
                  <ExternalAgentsSection client={client} view={view} />
                </>
              }
            />
          </Routes>
        </ShellContext>
      </MemoryRouter>,
    ),
  );
  return container;
}
function rows(container: HTMLElement, heading: string) {
  const section = [...container.querySelectorAll("section")].find(
    (element) => element.querySelector("h2")?.textContent === heading,
  );
  return [...(section?.querySelectorAll(".connected-agents__row") ?? [])].map((row) => [
    row.querySelector(".card__row-title")?.textContent,
    row.querySelector(".card__row-detail")?.textContent,
  ]);
}
/** Where a networked Home's guides point: the one address every link and command carries. */
function addressOf(client: MockHostClient) {
  const reach = externalAgentsReach({
    identity: client.getSnapshot().identityConfig ?? null,
    remote: { status: null, error: null },
  });
  if (reach.kind !== "ready") throw new Error("Not reachable");
  return reach.url;
}
const verified = (requestId: string, clientName = "Claude"): AgentConnectionConsent => {
  const claude = mockConnectedAgents("seeded").connections.find(({ label }) => label === "Claude")!;
  return {
    requestId,
    clientName,
    redirectUri: "https://claude.ai/api/mcp/auth_callback",
    resource: "https://opensteer.example.com/internal/v1/mcp",
    expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
    identity: claude.identity!,
    identityAtConsent: claude.identityAtConsent!,
  };
};
const grok: AgentConnectionConsent = {
  requestId: "g".repeat(43),
  clientName: "Grok",
  redirectUri: "https://grok.com/oauth/callback",
  resource: "https://opensteer.example.com/internal/v1/mcp",
  expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
};
const intents = (dispatch: { mock: { calls: readonly (readonly unknown[])[] } }) =>
  dispatch.mock.calls
    .map(([command]) => command as { type: string; agent?: string })
    .filter(({ type }) => type === "connection.intent.create")
    .map(({ agent }) => agent);
// A link the guide opens leaves for the agent's own site; the test stays on this page.
const stayHere = (event: Event) => {
  if ((event.target as Element | null)?.closest?.("a[target='_blank']")) event.preventDefault();
};

describe("Connected agents: sign-ins waiting to connect", () => {
  afterEach(() => document.removeEventListener("click", stayHere));

  it("lists each sign-in waiting for an answer, live, and opens its consent", async () => {
    host = new MockHostClient({
      latencyMs: 0,
      exposure: "networked",
      connectionConsent: grok,
      connectionConsentCode: "482913",
    });
    const page = await mountAt(host);
    await vi.waitFor(() => expect(rows(page, "Waiting to connect")).toHaveLength(1));
    expect(rows(page, "Waiting to connect")).toEqual([
      ["“Grok”", "https://grok.com · asked just now"],
    ]);
    // A sign-in arriving while the page is open is listed at once; one not expected never opens.
    await act(async () =>
      host!.arriveSignIn({ consent: verified("c".repeat(43)), code: "137904" }),
    );
    expect(rows(page, "Waiting to connect")).toEqual([
      ["“Grok”", "https://grok.com · asked just now"],
      ["Claude", "https://claude.ai · asked just now"],
    ]);
    expect(path).toBe(base);
    await act(async () =>
      page.querySelector<HTMLAnchorElement>(`a[href="${base}/waiting/${"g".repeat(43)}"]`)!.click(),
    );
    expect(path).toBe(`${base}/waiting/${"g".repeat(43)}`);
    await vi.waitFor(() => expect(page.querySelector("#agent-consent-code")).not.toBeNull());
    expect(page.querySelector("h1")?.textContent).toBe("An agent wants to connect");
    expect(page.querySelector(".connected-agent__back")?.textContent).toBe("Connected agents");
    const field = page.querySelector<HTMLInputElement>("#agent-consent-code")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        field,
        "482913",
      );
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () =>
      [...page.querySelectorAll("button")].find((b) => b.textContent === "Allow")!.click(),
    );
    // Approved here for a sign-in a browser started: its page is next once it has signed in.
    const listed = await host.rpc["connections.list"]({});
    const connection = (listed.ok ? listed.data.connections : []).find(
      ({ clientName }) => clientName === "Grok",
    )!;
    await vi.waitFor(() => expect(path).toBe(`${base}/${connection.id}`));
    // Answered, it is no longer waiting.
    await act(async () => page.querySelector<HTMLAnchorElement>(".connected-agent__back")!.click());
    await vi.waitFor(() =>
      expect(rows(page, "Waiting to connect")).toEqual([
        ["Claude", "https://claude.ai · asked just now"],
      ]),
    );
  });

  it("opens Claude with Opensteer filled in, telling the Home first, then its sign-in's consent", async () => {
    document.addEventListener("click", stayHere);
    host = new MockHostClient({ latencyMs: 0, exposure: "networked" });
    const dispatch = vi.spyOn(host, "dispatch");
    const page = await mountAt(host);
    await vi.waitFor(() => expect(button("Add Claude").disabled).toBe(false));
    await act(async () => button("Add Claude").click());
    const dialog = document.querySelector('[role="dialog"]')!;
    const open = [...dialog.querySelectorAll("a")].find((a) => a.textContent === "Open Claude")!;
    expect(open.getAttribute("href")).toBe(claudeConnectorLink(addressOf(host)));
    expect(dialog.textContent).toContain("Open Claude with Opensteer filled in.");
    expect(dialog.textContent).toContain("In Claude, click Add");
    expect(intents(dispatch)).toEqual([]);
    await act(async () => open.click());
    expect(intents(dispatch)).toEqual(["claude"]);
    expect(dialog.textContent).toContain("Waiting for Claude to ask…");
    // Its sign-in arrives, as the one the person just chose: it opens straight into the consent.
    await act(async () =>
      host!.arriveSignIn({ consent: verified("c".repeat(43)), code: "137904" }),
    );
    await vi.waitFor(() => expect(path).toBe(`${base}/waiting/${"c".repeat(43)}`));
    await vi.waitFor(() =>
      expect(page.querySelector(".agent-consent__expected")?.textContent).toBe(
        "You started connecting Claude a moment ago.",
      ),
    );
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it.each([
    ["Claude Code", "claude-code", claudeCodeAddCommand, "Then run claude mcp login opensteer"],
    ["Codex", "codex", codexAddCommand, "Then run codex mcp login opensteer"],
  ] as const)(
    "gives %s its exact command to copy, telling the Home before copying",
    async (name, id, command, after) => {
      host = new MockHostClient({ latencyMs: 0, exposure: "networked" });
      const dispatch = vi.spyOn(host, "dispatch");
      const writeText = vi.fn(async () => undefined);
      vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
      await mountAt(host);
      await vi.waitFor(() => expect(button(`Add ${name}`).disabled).toBe(false));
      await act(async () => button(`Add ${name}`).click());
      const dialog = document.querySelector('[role="dialog"]')!;
      expect(dialog.querySelector("code")?.textContent).toBe(command(addressOf(host)));
      expect(dialog.textContent).toContain("Run this in your terminal.");
      expect(dialog.textContent).toContain(after);
      await act(async () => copyIn(dialog).click());
      expect(writeText).toHaveBeenCalledExactlyOnceWith(command(addressOf(host)));
      expect(intents(dispatch)).toEqual([id]);
      const intent = dispatch.mock.calls.findIndex(
        ([sent]) => sent.type === "connection.intent.create",
      );
      expect(dispatch.mock.invocationCallOrder[intent]!).toBeLessThan(
        writeText.mock.invocationCallOrder[0]!,
      );
      await vi.waitFor(() => expect(dialog.textContent).toContain("Copied"));
      expect(dialog.textContent).toContain(`Waiting for ${name} to ask…`);
      vi.unstubAllGlobals();
    },
  );

  it("gives Cursor its install link to copy, and opens nothing itself", async () => {
    host = new MockHostClient({ latencyMs: 0, exposure: "networked" });
    const dispatch = vi.spyOn(host, "dispatch");
    const writeText = vi.fn(async () => undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    await mountAt(host);
    await vi.waitFor(() => expect(button("Add Cursor").disabled).toBe(false));
    await act(async () => button("Add Cursor").click());
    const dialog = document.querySelector('[role="dialog"]')!;
    const link = cursorInstallLink(addressOf(host));
    expect(dialog.querySelector("code")?.textContent).toBe(link);
    expect(dialog.querySelector('a[href^="cursor:"]')).toBeNull();
    expect(dialog.textContent).toContain(
      "Paste it into your browser’s address bar, then let it open Cursor.",
    );
    await act(async () => copyIn(dialog).click());
    expect(writeText).toHaveBeenCalledExactlyOnceWith(link);
    expect(intents(dispatch)).toEqual(["cursor"]);
    vi.unstubAllGlobals();
  });

  it("offers a sign-in nobody chose for review while setting up, and never opens it by itself", async () => {
    host = new MockHostClient({ latencyMs: 0, exposure: "networked" });
    await mountAt(host);
    await vi.waitFor(() => expect(button("Add Another agent").disabled).toBe(false));
    await act(async () => button("Add Another agent").click());
    const dialog = document.querySelector('[role="dialog"]')!;
    await act(async () => copyIn(dialog).click());
    await act(async () =>
      host!.arriveSignIn({
        consent: { ...grok, clientName: "Terminal agent", redirectUri: "http://127.0.0.1:4999/cb" },
        code: "137904",
      }),
    );
    const status = dialog.querySelector('[role="status"]')!;
    expect(status.textContent).toBe("“Terminal agent” is asking to connect.Review");
    expect(path).toBe(base);
    await act(async () =>
      [...status.querySelectorAll("button")].find((b) => b.textContent === "Review")!.click(),
    );
    expect(path).toBe(`${base}/waiting/${"g".repeat(43)}`);
  });
});
