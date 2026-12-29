import { describe, expect, it } from "vitest";
import {
  agentSignInLink,
  claudeCodeAddCommand,
  claudeConnectorLink,
  codexAddCommand,
  cursorInstallLink,
  accessTokenSetup,
  addMcpCommand,
  connectAgent,
  connectTiles,
  moreAgents,
  openCodeAddCommand,
  setupCard,
  setupPrompt,
  vscodeAddCommand,
  type ConnectAgentId,
} from "./agent-setup.js";

it("offers only the corresponding chat service when it is not already connected", () => {
  expect(agentSignInLink("codex", ["anthropic"])).toEqual({
    agent: "chatgpt",
    service: "ChatGPT",
    label: "Connect ChatGPT",
  });
  expect(agentSignInLink("claude", ["openai"])).toEqual({
    agent: "claude",
    service: "Claude",
    label: "Connect Claude",
  });
  expect(agentSignInLink("claude", ["anthropic"])).toBeNull();
  expect(agentSignInLink("codex", ["openai"])).toBeNull();
  expect(agentSignInLink("cursor", [])).toBeNull();
});

const address = "https://mac.connect.example/internal/v1/mcp";

describe("the links and commands that add Opensteer to an agent", () => {
  it("builds each one exactly", () => {
    expect(claudeConnectorLink(address)).toBe(
      "https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=Opensteer&connectorUrl=https%3A%2F%2Fmac.connect.example%2Finternal%2Fv1%2Fmcp",
    );
    expect(claudeCodeAddCommand(address)).toBe(
      "claude mcp add --transport http opensteer https://mac.connect.example/internal/v1/mcp --scope user",
    );
    expect(codexAddCommand("http://127.0.0.1:4310/internal/v1/mcp")).toBe(
      "codex mcp add opensteer --url http://127.0.0.1:4310/internal/v1/mcp",
    );
    expect(cursorInstallLink(address)).toBe(
      "cursor://anysphere.cursor-deeplink/mcp/install?name=opensteer&config=eyJ1cmwiOiJodHRwczovL21hYy5jb25uZWN0LmV4YW1wbGUvaW50ZXJuYWwvdjEvbWNwIn0%3D",
    );
    expect(atob("eyJ1cmwiOiJodHRwczovL21hYy5jb25uZWN0LmV4YW1wbGUvaW50ZXJuYWwvdjEvbWNwIn0=")).toBe(
      JSON.stringify({ url: address }),
    );
  });

  it("keeps a command one shell word whatever the address holds, and refuses what is not http", () => {
    expect(claudeCodeAddCommand("https://home.example/a'b c/mcp")).toBe(
      "claude mcp add --transport http opensteer 'https://home.example/a%27b%20c/mcp' --scope user",
    );
    expect(codexAddCommand("https://home.example/$(touch x)")).toBe(
      "codex mcp add opensteer --url 'https://home.example/$(touch%20x)'",
    );
    for (const build of [
      claudeConnectorLink,
      claudeCodeAddCommand,
      codexAddCommand,
      cursorInstallLink,
    ])
      expect(() => build("javascript:alert(1)")).toThrow("http or https");
  });

  it("quotes every new command as one word, and refuses what is not http", () => {
    const url = "https://home.example/a'b c/mcp";
    expect(addMcpCommand(url)).toBe(
      "npx add-mcp 'https://home.example/a%27b%20c/mcp' --name opensteer -g",
    );
    expect(openCodeAddCommand(address)).toBe(
      "opencode mcp add opensteer --url 'https://mac.connect.example/internal/v1/mcp'",
    );
    expect(vscodeAddCommand(address)).toBe(
      `code --add-mcp '{"name":"opensteer","type":"http","url":"https://mac.connect.example/internal/v1/mcp"}'`,
    );
    for (const build of [addMcpCommand, openCodeAddCommand, vscodeAddCommand, setupPrompt])
      expect(() => build("javascript:alert(1)")).toThrow("http or https");
  });

  it("gives a setup prompt with OAuth, access-token fallback and reload guidance", () => {
    const prompt = setupPrompt(address);
    expect(prompt).toContain(address);
    expect(prompt).toContain("OAuth");
    expect(prompt).toContain("access token");
    expect(prompt).toContain("secret prompt");
    expect(prompt).toContain("new thread");
  });

  it("gives an access token as JSON, a prompt, a command and the bare token, and refuses anything else", () => {
    const token = `ost_mcp_${"A".repeat(43)}`;
    const setup = accessTokenSetup(address, token);
    expect(setup.prompt).toContain(address);
    expect(setup.prompt).toContain(`Authorization: Bearer ${token}`);
    expect(setup.prompt).toContain("new thread");
    expect(JSON.parse(setup.json)).toEqual({
      mcpServers: {
        opensteer: { url: address, headers: { Authorization: `Bearer ${token}` } },
      },
    });
    expect(setup.command).toBe(
      `npx add-mcp '${address}' --name opensteer --header 'Authorization: Bearer ${token}' -g`,
    );
    expect(setup.raw).toBe(token);
    expect(() => accessTokenSetup(address, "ost_mcp_x'; rm -rf /")).toThrow("Not an access token");
  });

  it("takes ChatGPT through installing the plugin and connecting", () => {
    const { action, steps, note } = setupCard("chatgpt", address);
    expect(action).toEqual({
      kind: "address",
      value: address,
      open: { label: "Open ChatGPT", href: "https://chatgpt.com/plugins" },
    });
    expect(steps).toEqual([
      "In Plugins, choose +, then Add custom MCP server.",
      "Name it Opensteer. Under Server URL, paste the address you copied.",
      "Choose OAuth. Read the warning and tick the box if you agree.",
      "Choose Create as a plugin, then Install plugin and Connect.",
    ]);
    expect(note).toEqual({
      summary: "Can't find it?",
      body: "An admin allows Create plugins with MCPs in Workspace settings → Permissions & roles.",
    });
  });
  it("gives every tile one action and its instructions, and only Any MCP client a token fallback", () => {
    const ids = [...connectTiles.map(({ id }) => id), ...moreAgents.map(({ id }) => id)];
    expect(new Set(ids).size).toBe(ids.length);
    expect(connectTiles).toHaveLength(12);
    expect(connectTiles.at(-1)?.id).toBe("more");
    expect(connectAgent("more")).toBeNull();
    const kinds = Object.fromEntries(
      ids
        .filter((id) => id !== "more")
        .map((id) => {
          const card = setupCard(id as ConnectAgentId, address);
          expect(card.steps.length, id).toBeGreaterThan(0);
          for (const step of card.steps) expect(step.length, id).toBeGreaterThan(0);
          expect(card.expectsSignIn, id).toBe(id !== "other");
          expect(card.tokenFallback, id).toBe(id === "other");
          return [id, card.action.kind];
        }),
    );
    expect(kinds).toEqual({
      claude: "link",
      chatgpt: "address",
      "claude-code": "command",
      codex: "command",
      cursor: "app-link",
      vscode: "command",
      "gemini-cli": "command",
      grok: "address",
      opencode: "command",
      zed: "address",
      "devin-local": "command",
      perplexity: "address",
      mistral: "address",
      other: "address",
    });
    expect(setupCard("claude", address).action).toEqual({
      kind: "link",
      label: "Open Claude",
      href: claudeConnectorLink(address),
    });
  });
});
