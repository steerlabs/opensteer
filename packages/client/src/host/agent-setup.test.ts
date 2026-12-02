import { describe, expect, it } from "vitest";
import {
  claudeCodeAddCommand,
  claudeConnectorLink,
  codexAddCommand,
  cursorInstallLink,
  externalAgentSetup,
} from "./agent-setup.js";
import { externalAgentGuides } from "./connected-agents.js";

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

  it("gives the agents that have one their setup, and every other guide none", () => {
    expect(
      Object.fromEntries(
        externalAgentGuides.map((guide) => [
          guide.id,
          externalAgentSetup(guide.id, address)?.kind ?? null,
        ]),
      ),
    ).toEqual({
      chatgpt: null,
      claude: "link",
      grok: null,
      perplexity: null,
      mistral: null,
      "claude-code": "command",
      codex: "command",
      cursor: "app-link",
      vscode: null,
      "gemini-cli": null,
      zed: null,
      "devin-local": null,
      other: null,
    });
  });
});
