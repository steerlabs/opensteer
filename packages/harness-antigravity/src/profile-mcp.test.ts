import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  antigravitySessionMetadata,
  filterDuplicateProfileMcpServers,
  parseAntigravityHttpPortFromLog,
  readAntigravityProfileMcpNames,
  waitForAntigravityProfileMcpServers,
} from "./profile-mcp.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.allSettled(
    temporaryDirectories.splice(0).map((dir) => rm(dir, { force: true, recursive: true })),
  );
});

describe("Antigravity profile MCP deduplication & readiness", () => {
  it("reads enabled MCP servers from profile mcp_config.json and enabled plugins, deduplicating session servers", async () => {
    const profile = await mkdtemp(join(tmpdir(), "opensteer-antigravity-mcp-"));
    temporaryDirectories.push(profile);
    const configDir = join(profile, "config");
    const pluginsDir = join(configDir, "plugins");
    await mkdir(join(pluginsDir, "enabled-plugin", ".antigravity-plugin"), { recursive: true });
    await mkdir(join(pluginsDir, "disabled-plugin", ".gemini-plugin"), { recursive: true });
    await mkdir(join(pluginsDir, "override-enabled"), { recursive: true });

    await writeFile(
      join(configDir, "mcp_config.json"),
      JSON.stringify({
        mcpServers: {
          disabledOne: { disabled: true },
          github: {},
          linear: { disabled: false },
        },
      }),
    );
    await writeFile(
      join(configDir, "config.json"),
      JSON.stringify({
        plugins: {
          "disabled-plugin": { enabled: false },
          "override-enabled": { enabled: true },
        },
      }),
    );
    await writeFile(
      join(pluginsDir, "enabled-plugin", ".antigravity-plugin", "plugin.json"),
      JSON.stringify({ disabled: false }),
    );
    await writeFile(
      join(pluginsDir, "enabled-plugin", "mcp_config.json"),
      JSON.stringify({ mcpServers: { docs: {}, skip: { disabled: true } } }),
    );
    await writeFile(
      join(pluginsDir, "disabled-plugin", ".gemini-plugin", "plugin.json"),
      JSON.stringify({ disabled: false }),
    );
    await writeFile(
      join(pluginsDir, "disabled-plugin", "mcp_config.json"),
      JSON.stringify({ mcpServers: { secret: {} } }),
    );
    await writeFile(
      join(pluginsDir, "override-enabled", "plugin.json"),
      `\uFEFF${JSON.stringify({ disabled: true })}`,
    );
    await writeFile(
      join(pluginsDir, "override-enabled", "mcp_config.json"),
      JSON.stringify({ mcpServers: { jira: {} } }),
    );

    const names = await readAntigravityProfileMcpNames(profile);
    expect([...names].sort()).toEqual([
      "enabled-plugin_docs",
      "github",
      "linear",
      "override-enabled_jira",
    ]);

    const filtered = filterDuplicateProfileMcpServers(
      [
        { headers: [], name: "opensteer", type: "http", url: "http://127.0.0.1:9999/mcp" },
        { headers: [], name: "github", type: "http", url: "http://127.0.0.1:8888/mcp" },
        {
          headers: [],
          name: "enabled-plugin_docs",
          type: "http",
          url: "http://127.0.0.1:7777/mcp",
        },
      ],
      names,
    );
    expect(filtered.map((server) => server.name)).toEqual(["opensteer"]);
  });

  it("attaches eagerMcpServers metadata only on Antigravity >= 1.5.26 when Opensteer MCP is present", () => {
    const servers = [
      { headers: [], name: "opensteer", type: "http" as const, url: "http://127.0.0.1/mcp" },
    ];
    expect(
      antigravitySessionMetadata(
        { agentInfo: { name: "Antigravity ACP Server", version: "1.5.26" } },
        servers,
      ),
    ).toEqual({ antigravity: { eagerMcpServers: ["opensteer"] } });
    expect(
      antigravitySessionMetadata(
        { agentInfo: { name: "Antigravity ACP Server", version: "1.5.31" } },
        servers,
      ),
    ).toEqual({ antigravity: { eagerMcpServers: ["opensteer"] } });
    expect(
      antigravitySessionMetadata(
        { agentInfo: { name: "Antigravity ACP Server", version: "1.5.25" } },
        servers,
      ),
    ).toBeUndefined();
    expect(
      antigravitySessionMetadata(
        { agentInfo: { name: "Antigravity ACP Server", version: "1.5.31" } },
        [],
      ),
    ).toBeUndefined();
  });

  it("extracts the HTTP port from the ACP log and polls GetMcpServerStates until profile MCPs are ready", async () => {
    expect(
      parseAntigravityHttpPortFromLog(
        "I0101 12:00:00.000 1 server.go:99] Language server listening on random port at 54321 for HTTP\n",
      ),
    ).toBe(54321);
    expect(parseAntigravityHttpPortFromLog("no port here")).toBeUndefined();

    const profile = await mkdtemp(join(tmpdir(), "opensteer-antigravity-mcp-wait-"));
    temporaryDirectories.push(profile);
    const configDir = join(profile, "config");
    await mkdir(configDir, { recursive: true });
    await writeFile(
      join(configDir, "mcp_config.json"),
      JSON.stringify({ mcpServers: { github: {}, sentry: {} } }),
    );
    const logFile = join(profile, "acp.log");

    let polls = 0;
    const server = createServer((req, res) => {
      if (req.url !== "/exa.language_server_pb.LanguageServerService/GetMcpServerStates") {
        res.statusCode = 404;
        res.end();
        return;
      }
      polls += 1;
      const states =
        polls < 2
          ? [
              { spec: { serverName: "github" }, status: "MCP_SERVER_STATUS_STARTING" },
              { spec: { serverName: "sentry" }, status: "MCP_SERVER_STATUS_READY" },
            ]
          : [
              { spec: { serverName: "github" }, status: "MCP_SERVER_STATUS_READY" },
              { spec: { serverName: "sentry" }, status: "MCP_SERVER_STATUS_ERROR" },
            ];
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ states }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP address");

    try {
      await writeFile(
        logFile,
        `I0101 12:00:00.000 1 server.go:42] Language server listening on random port at ${address.port} for HTTP\n`,
      );
      const ready = await waitForAntigravityProfileMcpServers({
        logFile,
        pollScheduleMs: [10, 10],
        profileDirectory: profile,
        timeoutMs: 2_000,
      });
      expect(ready).toBe(true);
      expect(polls).toBe(2);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("aborts GetMcpServerStates readiness wait immediately when cancelled", async () => {
    const profile = await mkdtemp(join(tmpdir(), "opensteer-antigravity-mcp-abort-"));
    temporaryDirectories.push(profile);
    const controller = new AbortController();
    controller.abort(new Error("cancelled"));
    await expect(
      waitForAntigravityProfileMcpServers({
        expectedServerNames: ["github"],
        logFile: join(profile, "missing.log"),
        profileDirectory: profile,
        signal: controller.signal,
        timeoutMs: 5_000,
      }),
    ).resolves.toBe(false);
  });
});
