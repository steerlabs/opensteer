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
  HostClientRequestError,
} from "@opensteer/client/host";
import { tasksWithOtherAgents } from "@opensteer/client/access";
import { MockHostClient, mockConnectedAgents } from "@opensteer/client/mock";
import type { AgentConnectionConsent } from "@opensteer/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ShellContext } from "../../app-shell.js";
import type { SettingsView } from "../primitives.js";
import { ConnectAgentDialog } from "./connect-agent-dialog.js";
import { ExternalAgentsSection } from "./external-agents.js";
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
let host: MockHostClient | undefined;
afterEach(() => {
  act(() => root?.unmount());
  host?.dispose();
  document.body.replaceChildren();
  document.removeEventListener("click", stayHere);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const view = {
  administrator: true,
  facts: { desktop: true, onThisComputer: true, remote: false },
} as unknown as SettingsView;
const base = "/settings/external-agents";
let path = "";
let search = "";
function Where() {
  const location = useLocation();
  path = location.pathname;
  search = location.search;
  return null;
}

async function mount(client: MockHostClient, at = base, settings: SettingsView = view) {
  const container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  const context = { hostClient: client, snapshot: client.getSnapshot() } as unknown as ShellContext;
  await act(async () =>
    root!.render(
      <MemoryRouter initialEntries={[at]}>
        <ShellContext value={context}>
          <Routes>
            <Route
              path={`${base}/*`}
              element={
                <>
                  <Where />
                  <ExternalAgentsSection client={client} view={settings} />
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

const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
function buttonIn(scope: ParentNode, text: string) {
  const found = [...scope.querySelectorAll<HTMLButtonElement>("button")].find(
    (button) => button.textContent === text || button.getAttribute("aria-label") === text,
  );
  if (!found) throw new Error(`No ${text} button`);
  return found;
}
const copyIn = (scope: ParentNode) => buttonIn(scope, "Copy");
const statusOf = () => dialog()?.querySelector(".connect-status")?.textContent ?? "";
function tab(name: string) {
  const found = [...(dialog()?.querySelectorAll<HTMLButtonElement>('[role="tab"]') ?? [])].find(
    (button) => button.textContent === name,
  );
  if (!found) throw new Error(`No ${name} tab`);
  return found;
}
async function type(field: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
/** Where a networked Home's agents connect: the one address every link and command carries. */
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
    resource: "https://opensteer.example.com/mcp",
    expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
    identity: claude.identity!,
    identityAtConsent: claude.identityAtConsent!,
  };
};
const grok: AgentConnectionConsent = {
  requestId: "g".repeat(43),
  clientName: "Grok",
  redirectUri: "https://grok.com/oauth/callback",
  resource: "https://opensteer.example.com/mcp",
  expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
};
const intents = (dispatch: { mock: { calls: readonly (readonly unknown[])[] } }) =>
  dispatch.mock.calls
    .map(([command]) => command as { type: string; agent?: string })
    .filter(({ type }) => type === "connection.intent.create")
    .map(({ agent }) => agent);
// A link the card opens leaves for the agent's own site or app; the test stays on this page.
function stayHere(event: Event) {
  const link = (event.target as Element | null)?.closest?.("a");
  if (link?.target === "_blank" || link?.getAttribute("href")?.startsWith("cursor:"))
    event.preventDefault();
}
async function openConnect(page: HTMLElement, advanced = true) {
  await vi.waitFor(() => expect(buttonIn(page, "Connect an agent").disabled).toBe(false));
  await act(async () => buttonIn(page, "Connect an agent").click());
  expect(dialog()).not.toBeNull();
  if (advanced) await act(async () => buttonIn(dialog()!, "Another agent").click());
}
async function pick(name: string) {
  await act(async () =>
    [...dialog()!.querySelectorAll<HTMLButtonElement>(".connect-tile")]
      .find((tile) => tile.textContent === name)!
      .click(),
  );
}

describe("Connected agents: the page", () => {
  it("keeps a failed first load visible and recovers on an explicit retry", async () => {
    host = new MockHostClient({ latencyMs: 0, exposure: "networked" });
    Object.defineProperty(host.rpc, "connections.list", {
      value: vi.fn(host.rpc["connections.list"]).mockRejectedValueOnce(new Error("offline")),
      configurable: true,
    });
    const page = await mount(host);
    await vi.waitFor(() =>
      expect(page.textContent).toContain("Couldn't load your connected agents."),
    );
    expect(page.textContent).not.toContain("Connect an agent");
    const retry = [...page.querySelectorAll("button")].find((b) => b.textContent === "Try again")!;
    await act(async () => retry.click());
    await vi.waitFor(() => expect(page.textContent).toContain("Connect an agent"));
    expect(page.textContent).not.toContain("Couldn't load your connected agents.");
  });

  it("offers three ways to connect before the address, with access chosen only on Allow", async () => {
    host = new MockHostClient({ latencyMs: 0, exposure: "networked" });
    const dispatch = vi.spyOn(host, "dispatch");
    const page = await mount(host);
    expect(page.querySelector(".reach-strip")).toBeNull();
    await openConnect(page, false);
    const body = dialog()!;
    expect(body.textContent).not.toContain("What may it use?");
    expect(body.querySelector("[role=switch]")).toBeNull();
    expect(body.querySelector("code")).toBeNull();
    expect(body.querySelectorAll(".connect-providers a")).toHaveLength(1);
    expect(buttonIn(body, "ChatGPT")).toBeDefined();
    expect(body.textContent).toContain("Grok or any other agent");
    expect(body.querySelector("[role=tablist]")).toBeNull();
    await act(async () => buttonIn(body, "Another agent").click());
    await act(async () => tab("URL").click());
    expect(body.querySelector("code")?.textContent).toBe(addressOf(host));
    expect(dispatch).not.toHaveBeenCalled();
    expect(search).toBe("?connect=any");
    await act(async () => buttonIn(body, "Close").click());
    expect(dialog()).toBeNull();
    expect(search).toBe("");
  });

  it("also offers all three choices from a link for Claude", async () => {
    host = new MockHostClient({ latencyMs: 0, exposure: "networked" });
    await mount(host, `${base}?connect=claude`);
    await vi.waitFor(() => expect(dialog()?.textContent).toContain("Another agent"));
    expect(dialog()?.querySelector(".connect-providers a")?.textContent).toBe("Claude");
  });

  it("shows the same Connect URL after the Home moves to a Cloud Computer", async () => {
    host = new MockHostClient({
      latencyMs: 0,
      exposure: "networked",
      throughWebsite: { email: "alex@example.com", homeKind: "cloud-computer" },
    });
    const page = await mount(host);
    await vi.waitFor(() =>
      expect(page.querySelector(".reach-strip")?.textContent).toContain("Connecting…"),
    );
    expect(page.querySelector(".reach-strip button")).toBeNull();
    await act(async () => host!.connectRemoteAccess("https://main.connect.example"));
    await openConnect(page);
    await vi.waitFor(() => expect(dialog()!.querySelector('[role="tablist"]')).not.toBeNull());
    await act(async () => tab("URL").click());
    expect(dialog()!.querySelector("code")?.textContent).toBe("https://main.connect.example/mcp");
    expect(dialog()!.textContent).not.toContain("This Mac only");
  });

  it("says Opensteer can't be reached away from its computer, and connects in place once it can", async () => {
    host = new MockHostClient({ latencyMs: 0 });
    const away = {
      ...view,
      facts: { ...view.facts, onThisComputer: false, remote: true },
    } as unknown as SettingsView;
    const page = await mount(host, base, away);
    await vi.waitFor(() => expect(page.querySelector(".reach-strip")).not.toBeNull());
    expect(page.querySelector(".reach-strip")?.textContent).toContain(
      "Opensteer can’t be reached from other devices",
    );
    await openConnect(page, false);
    const panel = dialog()!.querySelector(".connect-turn-on")!;
    expect(panel.textContent).toContain("Reach Opensteer from anywhere");
    expect(panel.textContent).not.toMatch(/remote access|turn on/iu);
    // Nothing here could be given an address that works.
    expect(dialog()!.querySelector('[role="tablist"]')).toBeNull();
    expect(dialog()!.textContent).not.toContain("127.0.0.1");
    // Once Connect is live, the panel gives way to the ways to connect, in place.
    await act(async () => host!.connectRemoteAccess("https://mac.connect.example"));
    await act(async () => buttonIn(dialog()!, "Another agent").click());
    await vi.waitFor(() => expect(dialog()!.querySelector('[role="tablist"]')).not.toBeNull());
    expect(page.querySelector(".reach-strip")).toBeNull();
    await act(async () => tab("URL").click());
    expect(dialog()!.querySelector("code")?.textContent).toBe("https://mac.connect.example/mcp");
  });

  it("signed out on Opensteer's own computer, connects apps here, offers Sign in, and makes tokens", async () => {
    host = new MockHostClient({ latencyMs: 0 });
    const loopback = "http://127.0.0.1:4315/mcp";
    // An Opensteer that becomes reachable by signing in to an Opensteer account, signed out.
    const read = await host.rpc["personal.remoteAccess.get"]({});
    if (!read.ok) throw new Error("No status");
    const status = { ...read.data, accountIssuer: "https://account.opensteer.invalid" };
    Object.defineProperty(host.rpc, "personal.remoteAccess.get", {
      value: async () => ({ ok: true, data: status }),
      configurable: true,
    });
    const page = await mount(host);
    await vi.waitFor(() => expect(page.querySelector(".reach-strip")).not.toBeNull());
    await openConnect(page);
    // One line above the tabs offers Sign in; the tabs work with this computer's address.
    expect(dialog()!.querySelector(".connect-turn-on")).toBeNull();
    expect(dialog()!.querySelector('[role="tablist"]')).not.toBeNull();
    const banner = dialog()!.querySelector(".connect-reach")!;
    expect(banner.textContent).toContain(
      "Opensteer can’t be reached from other devices. Apps on this Mac can still connect.",
    );
    expect(buttonIn(banner, "Sign in").disabled).toBe(false);
    expect(page.querySelector(".reach-strip")?.textContent).toContain(
      "Sign in to connect an agent from another computer.",
    );
    // Agents that connect from the cloud are locked, with Sign in in their card.
    const locked = [...dialog()!.querySelectorAll(".connect-tile")]
      .filter((tile) => tile.querySelector(".connect-tile__lock"))
      .map((tile) => tile.textContent);
    expect(locked).toEqual(["Claude", "ChatGPT", "Grok"]);
    await pick("Claude");
    expect(dialog()!.textContent).toContain(
      "Claude connects over the internet, so Opensteer must be reachable from anywhere.",
    );
    expect(buttonIn(dialog()!.querySelector(".connect-setup")!, "Sign in")).toBeTruthy();
    expect(dialog()!.querySelector("code")).toBeNull();
    await act(async () => buttonIn(dialog()!, "All agents").click());
    // An agent that runs here gets this computer's address.
    await pick("Claude Code");
    expect(dialog()!.querySelector("code")?.textContent).toBe(claudeCodeAddCommand(loopback));
    for (const [name, value] of [
      ["Prompt", null],
      ["Command", `npx add-mcp '${loopback}' --name opensteer -g`],
      ["URL", loopback],
    ] as const) {
      await act(async () => tab(name).click());
      const code = dialog()!.querySelector("code")?.textContent;
      if (value === null) expect(code).toContain(loopback);
      else expect(code).toBe(value);
    }
    // The address is the one on the URL tab: no second, collapsed copy of it.
    expect(dialog()!.querySelector(".connect-note")).toBeNull();
    await act(async () => tab("Token").click());
    await type(dialog()!.querySelector<HTMLInputElement>(".connect-token input")!, "Local script");
    await act(async () => buttonIn(dialog()!, "Create token").click());
    await vi.waitFor(() => expect(dialog()!.querySelector(".connect-reveal")).not.toBeNull());
    expect(JSON.parse(dialog()!.querySelector("code")!.textContent!).mcpServers.opensteer.url).toBe(
      loopback,
    );
  });

  it("never offers a dead address while Connect heals, and lets the person try again", async () => {
    host = new MockHostClient({ latencyMs: 0 });
    host.connectRemoteAccess("https://mac.connect.example");
    host.setPersonalRemoteReach({ state: "connecting", since: new Date().toISOString() });
    const dispatch = vi.spyOn(host, "dispatch");
    const page = await mount(host);
    await vi.waitFor(() =>
      expect(page.querySelector(".reach-strip")?.textContent).toContain("Connecting…"),
    );
    await openConnect(page);
    await act(async () => tab("Command").click());
    expect(dialog()!.querySelector("code")).toBeNull();
    expect(dialog()!.querySelector(".connect-skeleton")).not.toBeNull();
    await act(async () =>
      host!.setPersonalRemoteReach({
        state: "down",
        since: new Date(Date.now() - 5 * 60_000).toISOString(),
      }),
    );
    await vi.waitFor(() =>
      expect(dialog()!.querySelector(".connect-reach")?.textContent).toContain(
        "Can’t reach Opensteer right now.",
      ),
    );
    await act(async () =>
      buttonIn(dialog()!.querySelector(".connect-reach")!, "Try again").click(),
    );
    const repairs = () =>
      dispatch.mock.calls
        .map(([command]) => command)
        .filter(({ type }) => type === "personal.remoteAccess.request");
    expect(repairs()).toEqual([expect.objectContaining({ intent: { action: "repair" } })]);
    // Admitted is not done: Try again stays busy, here and on the page, until the repair settles.
    const busy = () => buttonIn(dialog()!.querySelector(".connect-reach")!, "Connecting…");
    await vi.waitFor(() => expect(busy().disabled).toBe(true));
    await act(async () => host!.setPersonalRemoteOperationState("running"));
    expect(busy().disabled).toBe(true);
    expect(buttonIn(page.querySelector(".reach-strip")!, "Connecting…").disabled).toBe(true);
    await act(async () => busy().click());
    expect(repairs()).toHaveLength(1);
    await act(async () => host!.setPersonalRemoteOperationState("failed"));
    await vi.waitFor(() =>
      expect(buttonIn(dialog()!.querySelector(".connect-reach")!, "Try again").disabled).toBe(
        false,
      ),
    );
    await act(async () =>
      host!.setPersonalRemoteReach({ state: "live", since: new Date().toISOString() }),
    );
    await vi.waitFor(() =>
      expect(dialog()!.querySelector("code")?.textContent).toBe(
        "npx add-mcp 'https://mac.connect.example/mcp' --name opensteer -g",
      ),
    );
  });

  it("locks agents that connect from the cloud behind an earlier app's private address, and offers Sign in", async () => {
    host = new MockHostClient({ latencyMs: 0 });
    const read = await host.rpc["personal.remoteAccess.get"]({});
    if (!read.ok) throw new Error("No status");
    const status = {
      ...read.data,
      accountIssuer: "https://account.opensteer.invalid",
      access: {
        ...read.data.access,
        generation: 1,
        mode: "private",
        route: { document: { route: { origin: "https://mac.tailnet.example" } } },
      },
    };
    Object.defineProperty(host.rpc, "personal.remoteAccess.get", {
      value: async () => ({ ok: true, data: status }),
      configurable: true,
    });
    const page = await mount(host);
    await vi.waitFor(() => expect(page.textContent).toContain("Connect an agent"));
    expect(page.querySelector(".reach-strip")).toBeNull();
    await openConnect(page);
    const locked = [...dialog()!.querySelectorAll(".connect-tile")]
      .filter((tile) => tile.querySelector(".connect-tile__lock"))
      .map((tile) => tile.textContent);
    expect(locked).toEqual(["Claude", "ChatGPT", "Grok"]);
    await pick("ChatGPT");
    expect(dialog()!.textContent).toContain(
      "ChatGPT connects over the internet, so Opensteer must be reachable from anywhere.",
    );
    expect(buttonIn(dialog()!.querySelector(".connect-setup")!, "Sign in")).toBeTruthy();
    expect(dialog()!.querySelector("code")).toBeNull();
  });
});

describe("Connected agents: connecting one", () => {
  it.each([true, false])(
    "separates copying from opening ChatGPT and resets on return (copied: %s)",
    async (copied) => {
      document.addEventListener("click", stayHere);
      const writeText = vi.fn(async () => {
        if (!copied) throw new Error("blocked");
      });
      vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
      host = new MockHostClient({ latencyMs: 0, exposure: "networked" });
      const dispatch = vi.spyOn(host, "dispatch");
      const page = await mount(host);
      await openConnect(page, false);
      const body = dialog()!;
      await act(async () => buttonIn(body, "ChatGPT").click());
      expect(body.querySelector("[role=tablist]")).toBeNull();
      expect(body.querySelector("code")?.textContent).toBe(addressOf(host));
      expect(body.querySelector(".connect-lead")?.textContent).toBe(
        "Works on the web with ChatGPT Business, Enterprise and Edu.",
      );
      const note = body.querySelector<HTMLDetailsElement>("details.connect-note")!;
      expect(note.open).toBe(false);
      expect(note.querySelector("summary")?.textContent).toBe("Can't find it?");
      expect(note.querySelector("p")?.textContent).toBe(
        "On other plans it depends on ChatGPT. If you don't find it there, use Codex with a ChatGPT plan that includes it.",
      );
      expect(note.querySelector("p + p")?.textContent).toContain("An admin allows");
      expect(note.querySelector('a[href="/settings/ai"]')?.textContent).toBe("Codex");
      expect(body.querySelectorAll(".connect-steps li")).toHaveLength(4);
      expect(body.textContent).toContain("Server URL");
      expect(body.textContent).toContain("Install plugin and Connect");
      expect(body.textContent).toContain(
        "ChatGPT shows its own risk warning; read it. On Opensteer's next page you choose what ChatGPT may use here.",
      );
      expect(writeText).not.toHaveBeenCalled();
      expect(body.querySelector('a[href="https://chatgpt.com/plugins"]')).toBeNull();
      // The first thing to do stands first, then what happens in ChatGPT.
      const shown = body.textContent!;
      const order = ["Copy address", "Then, in ChatGPT:", "In Plugins, choose +", "ChatGPT shows"];
      const places = order.map((words) => shown.indexOf(words));
      expect(places).not.toContain(-1);
      expect(places).toEqual([...places].sort((a, b) => a - b));
      expect(body.textContent).toContain(
        "Name it Opensteer. Under Server URL, paste the address you copied.",
      );
      expect(body.querySelector(".connect-copy button")).toBeNull();
      await act(async () => buttonIn(body, "Copy address").click());
      expect(body.textContent).toContain(
        copied ? "Copied" : "Copy was blocked. Select the address and copy it by hand.",
      );
      expect(body.textContent?.includes("Copied")).toBe(copied);
      expect(body.textContent).not.toContain("Copy address");
      expect(body.querySelector("code")?.textContent).toBe(addressOf(host));
      expect(intents(dispatch)).toEqual([]);
      expect(statusOf()).toBe("");
      const open = [...body.querySelectorAll("a")].find((a) => a.textContent === "Open ChatGPT")!;
      expect(open.href).toBe("https://chatgpt.com/plugins");
      await act(async () => open.click());
      expect(writeText).toHaveBeenCalledExactlyOnceWith(addressOf(host));
      expect(intents(dispatch)).toEqual(["chatgpt"]);
      expect(statusOf()).toBe("Waiting for ChatGPT…");
      expect(body.querySelector("code")?.textContent).toBe(addressOf(host));
      await act(async () => {
        window.dispatchEvent(new Event("focus"));
      });
      expect(body.textContent).toContain("ChatGPT isn’t connected yet.");
      expect(statusOf()).toBe("");
      expect(buttonIn(body, "Copy address")).toBeDefined();
      expect(body.textContent).not.toContain("Open ChatGPT");
      expect(body.querySelectorAll(".connect-steps li")).toHaveLength(4);
    },
  );

  it("shows the connection the Home received on another tab instead of asking to copy again", async () => {
    document.addEventListener("click", stayHere);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText: vi.fn(async () => {}) } });
    const client = new MockHostClient({ latencyMs: 0, exposure: "networked" });
    host = client;
    const context = {
      hostClient: client,
      snapshot: client.getSnapshot(),
    } as unknown as ShellContext;
    const { connections } = mockConnectedAgents("seeded");
    const chat = connections.find((row) => row.label === "ChatGPT")!;
    const other = connections.find((row) => row.label === "Claude")!;
    root = createRoot(document.body.appendChild(document.createElement("div")));
    const render = (connected: boolean) =>
      act(async () =>
        root!.render(
          <MemoryRouter>
            <ShellContext value={context}>
              <ConnectAgentDialog
                client={client}
                connections={connected ? [other, chat] : []}
                initialAgent="chatgpt"
                onClose={vi.fn()}
                reach={{
                  kind: "ready",
                  personal: true,
                  reach: "internet",
                  url: addressOf(client),
                  thisComputer: null,
                }}
                remoteAccess={{} as never}
                repairRunning={false}
                signIns={[]}
              />
            </ShellContext>
          </MemoryRouter>,
        ),
      );
    await render(false);
    await act(async () => buttonIn(dialog()!, "Copy address").click());
    await act(async () =>
      dialog()!.querySelector<HTMLAnchorElement>('a[href="https://chatgpt.com/plugins"]')!.click(),
    );
    await render(true);
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(statusOf()).toBe("“ChatGPT” is connected.");
    expect(dialog()!.textContent).toContain("Open in Agents");
    expect(dialog()!.textContent).not.toContain("Copy address");
  });

  it("uses the same address step for Grok and Zed, which has no site to open", async () => {
    document.addEventListener("click", stayHere);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText: vi.fn(async () => {}) } });
    host = new MockHostClient({ latencyMs: 0, exposure: "networked" });
    await openConnect(await mount(host));
    await pick("Grok");
    expect(dialog()!.textContent).not.toContain("Open Grok");
    await act(async () => buttonIn(dialog()!, "Copy address").click());
    expect(dialog()!.textContent).toContain("Open Grok");
    await act(async () =>
      buttonIn(dialog()!.querySelector(".connect-setup")!, "All agents").click(),
    );
    await pick("Zed");
    await act(async () => buttonIn(dialog()!, "Copy address").click());
    expect(dialog()!.textContent).toContain("Copied");
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(dialog()!.textContent).toContain("Zed isn’t connected yet.");
  });

  it("opens Claude with Opensteer filled in, telling the Home first, then allows it right here", async () => {
    vi.useFakeTimers({ toFake: ["performance", "setInterval", "clearInterval"] });
    document.addEventListener("click", stayHere);
    host = new MockHostClient({ latencyMs: 0, exposure: "networked" });
    const dispatch = vi.spyOn(host, "dispatch");
    const page = await mount(host);
    await openConnect(page, false);
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    const open = dialog()!.querySelector<HTMLAnchorElement>(".connect-providers a")!;
    expect(open.textContent).toBe("Claude");
    expect(open.getAttribute("aria-label")).toBe("Open Claude’s site");
    expect(open.getAttribute("href")).toBe(claudeConnectorLink(addressOf(host)));
    // Nothing is said to be waiting until the person acts.
    expect(statusOf()).toBe("");
    expect(intents(dispatch)).toEqual([]);
    await act(async () => open.click());
    expect(intents(dispatch)).toEqual(["claude"]);
    expect(writeText).not.toHaveBeenCalled();
    expect(statusOf()).toBe("Waiting for Claude…");
    // Its sign-in arrives as the one the person just chose: its consent opens in the dialog.
    await act(async () =>
      host!.arriveSignIn({ consent: verified("c".repeat(43)), code: "137904" }),
    );
    await vi.waitFor(() => expect(dialog()!.querySelector("#agent-consent-code")).not.toBeNull());
    expect(path).toBe(base);
    expect(dialog()!.querySelector("h2.agent-consent__title")?.textContent).toBe(
      "Claude wants in.",
    );
    expect(dialog()!.textContent).toContain("Only allow this if you started it yourself.");
    await type(dialog()!.querySelector<HTMLInputElement>("#agent-consent-code")!, "137904");
    vi.advanceTimersByTime(1_000);
    await act(async () => buttonIn(dialog()!, "Allow").click());
    await vi.waitFor(() => expect(path).toMatch(/^\/settings\/external-agents\/mcn_/u));
    expect(dialog()).toBeNull();
    expect(page.textContent).toContain("May use");
  });

  it.each([
    [
      "Claude Code",
      "claude-code",
      claudeCodeAddCommand,
      "Then open /mcp in Claude Code to sign in.",
    ],
    ["Codex", "codex", codexAddCommand, "Then run codex mcp login opensteer."],
  ] as const)(
    "gives %s its exact command to copy, telling the Home before copying",
    async (name, id, command, after) => {
      host = new MockHostClient({ latencyMs: 0, exposure: "networked" });
      const dispatch = vi.spyOn(host, "dispatch");
      const writeText = vi.fn(async () => undefined);
      vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
      const page = await mount(host);
      await openConnect(page);
      await pick(name);
      expect(dialog()!.querySelector("code")?.textContent).toBe(command(addressOf(host)));
      expect(dialog()!.textContent).toContain(after);
      await act(async () => copyIn(dialog()!).click());
      expect(writeText).toHaveBeenCalledExactlyOnceWith(command(addressOf(host)));
      expect(intents(dispatch)).toEqual([id]);
      const intent = dispatch.mock.calls.findIndex(
        ([sent]) => sent.type === "connection.intent.create",
      );
      expect(dispatch.mock.invocationCallOrder[intent]!).toBeLessThan(
        writeText.mock.invocationCallOrder[0]!,
      );
      await vi.waitFor(() => expect(dialog()!.textContent).toContain("Copied"));
      expect(statusOf()).toBe(`Waiting for ${name}…`);
    },
  );

  it("adds Cursor through its own link, telling the Home first", async () => {
    document.addEventListener("click", stayHere);
    host = new MockHostClient({ latencyMs: 0, exposure: "networked" });
    const dispatch = vi.spyOn(host, "dispatch");
    const page = await mount(host);
    await openConnect(page);
    await pick("Cursor");
    const link = [...dialog()!.querySelectorAll("a")].find(
      (a) => a.textContent === "Add to Cursor",
    )!;
    expect(link.getAttribute("href")).toBe(cursorInstallLink(addressOf(host)));
    await act(async () => link.click());
    expect(intents(dispatch)).toEqual(["cursor"]);
  });

  it("offers a sign-in nobody chose for review in the dialog, and never opens it by itself", async () => {
    host = new MockHostClient({ latencyMs: 0, exposure: "networked" });
    const dispatch = vi.spyOn(host, "dispatch");
    const page = await mount(host);
    await openConnect(page);
    await act(async () => tab("URL").click());
    await act(async () => copyIn(dialog()!).click());
    expect(statusOf()).toBe("Waiting for your agent…");
    // The address alone names no agent: nothing is said to the Home.
    expect(intents(dispatch)).toEqual([]);
    await act(async () =>
      host!.arriveSignIn({
        consent: { ...grok, clientName: "Terminal agent", redirectUri: "http://127.0.0.1:4999/cb" },
        code: "137904",
      }),
    );
    await vi.waitFor(() => expect(statusOf()).toBe("“Terminal agent” is asking to connect.Review"));
    expect(dialog()!.querySelector("#agent-consent-code")).toBeNull();
    await act(async () => buttonIn(dialog()!.querySelector(".connect-status")!, "Review").click());
    await vi.waitFor(() => expect(dialog()!.querySelector("#agent-consent-code")).not.toBeNull());
    // One nobody started here says so before anything is allowed.
    expect(dialog()!.querySelector(".notice--caution")).not.toBeNull();
    expect(path).toBe(base);
  });

  it("tells the person an app reached Opensteer without signing in, and offers a token", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = new Date("2026-12-04T12:00:00.000Z");
    vi.setSystemTime(start);
    host = new MockHostClient({ latencyMs: 0, exposure: "networked" });
    const writeText = vi.fn(async () => undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    const page = await mount(host);
    await openConnect(page);
    await pick("Claude Code");
    vi.setSystemTime(new Date(start.getTime() + 1_000));
    host.recordConnectionAttempt({
      id: "a1",
      at: new Date().toISOString(),
      route: "remote",
      reason: "no-credential",
      agent: "claude-code",
      signInStartedAt: null,
    });
    // Said only once it has had time to sign in: a terminal agent signs in as a second step.
    vi.setSystemTime(new Date(start.getTime() + 50_000));
    await act(async () => copyIn(dialog()!).click());
    await vi.waitFor(() =>
      expect(statusOf()).toBe("Claude Code reached Opensteer, hasn’t signed in yet.Use a token"),
    );
    await act(async () =>
      buttonIn(dialog()!.querySelector(".connect-status")!, "Use a token").click(),
    );
    expect(tab("Token").getAttribute("aria-selected")).toBe("true");
    expect(dialog()!.querySelector<HTMLInputElement>(".connect-token input")?.value).toBe(
      "Claude Code",
    );
  });

  it("keeps the token it made through a tab switch and an arriving sign-in, until Done", async () => {
    document.addEventListener("click", stayHere);
    host = new MockHostClient({ latencyMs: 0, exposure: "networked" });
    const dispatch = host.dispatch.bind(host);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    vi.spyOn(host, "dispatch").mockImplementation(async (command) => {
      if (command.type === "connection.token.create") await held;
      return dispatch(command);
    });
    const page = await mount(host);
    await openConnect(page);
    await pick("Claude");
    // Claude's sign-in is expected from here on.
    await act(async () =>
      [...dialog()!.querySelectorAll("a")].find((a) => a.textContent === "Open Claude")!.click(),
    );
    await act(async () => tab("Token").click());
    await type(dialog()!.querySelector<HTMLInputElement>(".connect-token input")!, "CI script");
    await act(async () => buttonIn(dialog()!, "Create token").click());
    // The person moves on before the Home answers: the token still comes to the dialog.
    await act(async () => tab("Agent").click());
    await act(async () => release());
    await vi.waitFor(() => expect(dialog()!.querySelector(".connect-reveal")).not.toBeNull());
    const token = JSON.parse(dialog()!.querySelector("code")!.textContent!).mcpServers.opensteer
      .headers.Authorization as string;
    // Nothing switches it away: no tabs, and the expected sign-in doesn't open over it.
    expect(dialog()!.querySelector('[role="tablist"]')).toBeNull();
    await act(async () =>
      host!.arriveSignIn({ consent: verified("c".repeat(43)), code: "137904" }),
    );
    await act(async () => undefined);
    expect(dialog()!.querySelector("#agent-consent-code")).toBeNull();
    expect(dialog()!.querySelector("code")!.textContent).toContain(token);
    expect(buttonIn(dialog()!, "Done").className).toContain("btn--primary");
    await act(async () => buttonIn(dialog()!, "Done").click());
    expect(dialog()).toBeNull();
  });

  it("is off with the reason while the company lets no agents connect, also from a link", async () => {
    host = new MockHostClient({ latencyMs: 0, exposure: "networked" });
    host.mockCompany("limited");
    const page = await mount(host);
    const connect = buttonIn(page, "Connect an agent");
    expect(document.getElementById(connect.getAttribute("aria-describedby")!)?.textContent).toBe(
      "Not allowed by Acme.",
    );
    expect(connect.disabled).toBe(true);
    act(() => root?.unmount());
    await mount(host, `${base}?connect=any`);
    expect(dialog()!.querySelector('[role="status"]')?.textContent).toBe("Not allowed by Acme.");
    expect(dialog()!.querySelector('[role="tab"], input')).toBeNull();
  });

  it("keeps a token being made busy through a tab switch, and makes no second one", async () => {
    host = new MockHostClient({ latencyMs: 0, exposure: "networked" });
    const dispatch = host.dispatch.bind(host);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const sent = vi.fn();
    vi.spyOn(host, "dispatch").mockImplementation(async (command) => {
      if (command.type === "connection.token.create") {
        sent(command);
        await held;
      }
      return dispatch(command);
    });
    const page = await mount(host);
    await openConnect(page);
    await act(async () => tab("Token").click());
    await type(dialog()!.querySelector<HTMLInputElement>(".connect-token input")!, "CI script");
    await act(async () => buttonIn(dialog()!, "Create token").click());
    expect(sent).toHaveBeenCalledOnce();
    // Away and back before the Home answers: the same token is still being made.
    await act(async () => tab("Agent").click());
    await act(async () => tab("Token").click());
    const input = dialog()!.querySelector<HTMLInputElement>(".connect-token input")!;
    expect(input.value).toBe("CI script");
    expect(input.disabled).toBe(true);
    const creating = buttonIn(dialog()!, "Creating…");
    expect(creating.getAttribute("aria-disabled")).toBe("true");
    expect(
      [...dialog()!.querySelectorAll<HTMLButtonElement>(".connect-safety [role='radio']")].every(
        (button) => button.disabled,
      ),
    ).toBe(true);
    // Neither an edit nor another press starts a second token.
    await type(input, "Another script");
    await act(async () => creating.click());
    expect(sent).toHaveBeenCalledOnce();
    await act(async () => release());
    await vi.waitFor(() => expect(dialog()!.querySelector(".connect-reveal")).not.toBeNull());
    await act(async () => undefined);
    expect(sent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ label: "CI script" }));
    const token = JSON.parse(dialog()!.querySelector("code")!.textContent!).mcpServers.opensteer
      .headers.Authorization as string;
    expect(token).toMatch(/^Bearer ost_mcp_/u);
    expect(dialog()!.querySelector("code")!.textContent).toContain(token);
  });

  it("keeps the token it made on screen and copyable when the list read after it fails, until Done", async () => {
    host = new MockHostClient({ latencyMs: 0, exposure: "networked" });
    const writeText = vi.fn(async () => undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    // The Home makes the token, then stops answering: every read of the list after it fails.
    let offline = false;
    const list = host.rpc["connections.list"];
    const read = vi.fn(async (...args: Parameters<typeof list>) => {
      if (offline)
        throw new HostClientRequestError({ code: "internal", message: "down", status: 503 });
      return list(...args);
    });
    Object.defineProperty(host.rpc, "connections.list", { value: read, configurable: true });
    const dispatch = host.dispatch.bind(host);
    vi.spyOn(host, "dispatch").mockImplementation(async (command) => {
      if (command.type === "connection.token.create") offline = true;
      return dispatch(command);
    });
    const page = await mount(host);
    await openConnect(page);
    await act(async () => tab("Token").click());
    await type(dialog()!.querySelector<HTMLInputElement>(".connect-token input")!, "CI script");
    const readsBefore = read.mock.calls.length;
    await act(async () => buttonIn(dialog()!, "Create token").click());
    await vi.waitFor(() => expect(dialog()?.querySelector(".connect-reveal")).not.toBeNull());
    // The list read the token set off fails, and the page behind the dialog says so.
    await vi.waitFor(() => expect(read.mock.calls.length).toBeGreaterThan(readsBefore));
    await vi.waitFor(() =>
      expect(page.textContent).toContain("Couldn’t read your connected agents."),
    );
    await act(async () => undefined);
    // The token, shown once, is still there and still copies.
    const reveal = dialog()!.querySelector(".connect-reveal")!;
    const token = JSON.parse(reveal.querySelector("code")!.textContent!).mcpServers.opensteer
      .headers.Authorization as string;
    expect(token).toMatch(/^Bearer ost_mcp_/u);
    expect(dialog()!.closest("fieldset:disabled")).toBeNull();
    expect(copyIn(reveal).disabled).toBe(false);
    await act(async () => copyIn(reveal).click());
    expect(writeText).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(token));
    // Another format of it copies too, and only Done takes it away.
    await act(async () =>
      [...reveal.querySelectorAll<HTMLButtonElement>('[role="radio"]')]
        .find((button) => button.textContent === "Command")!
        .click(),
    );
    expect(dialog()!.querySelector(".connect-reveal code")!.textContent).toContain(token.slice(7));
    expect(search).toContain("connect=");
    await act(async () => buttonIn(dialog()!, "Done").click());
    expect(dialog()).toBeNull();
    expect(search).not.toContain("connect=");
    expect(document.body.textContent).not.toContain(token.slice(7));
  });

  it("explains Tasks once for a token with everything allowed", async () => {
    host = new MockHostClient({ latencyMs: 0, exposure: "networked" });
    const page = await mount(host);
    await openConnect(page);
    await act(async () => tab("Token").click());
    const everything = () => dialog()!.querySelector<HTMLInputElement>('input[value="everything"]');
    await vi.waitFor(() => expect(everything()).not.toBeNull());
    await act(async () => everything()!.click());
    expect(everything()!.checked).toBe(true);
    expect(dialog()!.textContent?.split(tasksWithOtherAgents)).toHaveLength(2);
  });

  it("creates an access token, shows it once, and lists it as a connected agent", async () => {
    host = new MockHostClient({ latencyMs: 0, exposure: "networked" });
    const dispatch = vi.spyOn(host, "dispatch");
    const page = await mount(host);
    await openConnect(page);
    await act(async () => tab("Token").click());
    expect(tab("Token").getAttribute("aria-label")).toBe("Access token");
    // Beside Close, however long what it can use is.
    const create = buttonIn(dialog()!.querySelector(".dialog__footer")!, "Create token");
    expect(create.disabled).toBe(true);
    // Nothing given and asking first by default, as a consent is.
    await vi.waitFor(() =>
      expect(
        dialog()!.querySelector('[aria-label="Before it makes changes"] [aria-checked="true"]')
          ?.textContent,
      ).toBe("Ask me"),
    );
    expect(dialog()!.querySelector('input[role="switch"]:checked')).toBeNull();
    await type(dialog()!.querySelector<HTMLInputElement>(".connect-token input")!, "CI script");
    const pressed = buttonIn(dialog()!, "Create token");
    pressed.focus();
    await act(async () => pressed.click());
    await vi.waitFor(() =>
      expect(dialog()!.querySelector(".connect-reveal"), dialog()!.textContent!).not.toBeNull(),
    );
    // What was pressed is gone, and the token has its keyboard.
    await vi.waitFor(() =>
      expect(document.activeElement).toBe(dialog()!.querySelector(".connect-reveal")),
    );
    const sent = dispatch.mock.calls
      .map(([command]) => command)
      .filter(({ type }) => type === "connection.token.create");
    expect(sent).toEqual([
      expect.objectContaining({
        label: "CI script",
        accessMode: "approval-required",
        grant: { scope: "selected", tasks: false, resources: [] },
      }),
    ]);
    const json = JSON.parse(dialog()!.querySelector("code")!.textContent!);
    const header: string = json.mcpServers.opensteer.headers.Authorization;
    expect(header).toMatch(/^Bearer ost_mcp_[A-Za-z0-9_-]{43}$/u);
    expect(json.mcpServers.opensteer.url).toBe(addressOf(host));
    expect(dialog()!.textContent).toContain("Copy it now. It won’t be shown again.");
    expect(dialog()!.textContent).toContain(
      "Some agents load new MCP servers on your next chat or thread.",
    );
    // A token isn't an agent arriving: the dialog stays on the token until first use.
    expect(dialog()!.textContent).not.toContain("is connected.");
    // Switching to Prompt renders a wrapped chat prompt with the address and Bearer token.
    await act(async () =>
      [...dialog()!.querySelectorAll<HTMLButtonElement>('.connect-reveal [role="radio"]')]
        .find((button) => button.textContent === "Prompt")!
        .click(),
    );
    const promptCode = dialog()!.querySelector(".connect-reveal code")!.textContent!;
    expect(promptCode).toContain(addressOf(host));
    expect(promptCode).toContain(`Authorization: ${header}`);
    // Once the agent authenticates with the token, connected status appears without hiding the token.
    const listed = await host.rpc["connections.list"]({});
    if (!listed.ok) throw new Error("expected connections list");
    const created = listed.data.connections[0]!;
    await act(async () => host!.useConnection(created.id));
    await vi.waitFor(() =>
      expect(dialog()!.querySelector(".connect-reveal .connect-status--done")?.textContent).toBe(
        "“CI script” is connected.",
      ),
    );
    expect(dialog()!.querySelector(".connect-reveal code")!.textContent).toContain(header);
    await act(async () => buttonIn(dialog()!, "Done").click());
    expect(dialog()).toBeNull();
    expect(document.body.textContent).not.toContain(header.slice(7));
    await vi.waitFor(() =>
      expect(page.querySelector(".connected-agents__row .agent-row__name")?.textContent).toBe(
        "CI script",
      ),
    );
    // A token's agent is still who it is: its initial, never a key.
    const mark = page.querySelector(".connected-agents__row .agent-mark")!;
    expect(mark.querySelector(".icon")).toBeNull();
    expect(mark.textContent).toBe("C");
  });
});
