import { OpensteerError } from "@opensteer/core";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import fastify from "fastify";
import WebSocket from "ws";
import { describe, expect, it } from "vitest";
import { HostAuthenticator } from "../identity/auth.js";
import { MediaHub } from "../media/media-hub.js";
import { registerMediaRoutes } from "../media/media-routes.js";

const repoRoot = path.resolve(import.meta.dirname, "../../../..");

function collectProductionTsFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "dist" || entry.name === "dist-integration" || entry.name === "node_modules")
      continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectProductionTsFiles(full));
    } else if (
      entry.name.endsWith(".ts") &&
      !entry.name.includes(".test.") &&
      !entry.name.includes(".test-support.")
    ) {
      results.push(full);
    }
  }
  return results;
}

const forbiddenDisplayStreamPattern =
  /\b(?:attachViewer|attachViewerSocket)\s*\(|\b(?:DisplayStreamHub|MediaHub|NativeMediaProvider)\b|["'`](?:iphone\.display\.[a-zA-Z]+|host\.integrations\.media\.start)["'`]/u;

function findAgentDisplayStreamViolations(
  files: ReadonlyArray<{ readonly file: string; readonly source: string }>,
): string[] {
  return files
    .filter(({ source }) => forbiddenDisplayStreamPattern.test(source))
    .map(({ file }) => file);
}

describe("display streams are opened only by a person's own session (P7, rule 3)", () => {
  it("flags any connected-agent or engine file that opens a display stream", () => {
    expect(
      findAgentDisplayStreamViolations([
        { file: "synthetic-mcp.ts", source: "hub.attachViewer(source, userId, socket)" },
        { file: "synthetic-iphone.ts", source: 'bridge.request("iphone.display.start", ref)' },
        { file: "synthetic-media.ts", source: "hub.attachViewerSocket(socket, identity)" },
        { file: "synthetic-native.ts", source: 'send({ type: "host.integrations.media.start" })' },
        { file: "clean-agent.ts", source: "export const ok = true;" },
      ]),
    ).toEqual([
      "synthetic-mcp.ts",
      "synthetic-iphone.ts",
      "synthetic-media.ts",
      "synthetic-native.ts",
    ]);
  });

  it("forbids every connected-agent, session, engine and agent-tool path from reaching attachViewer or iphone.display.*", () => {
    const agentDirs = [
      path.join(repoRoot, "apps/host/src/mcp"),
      path.join(repoRoot, "apps/host/src/agent-sessions"),
      path.join(repoRoot, "apps/host/src/agents"),
      path.join(repoRoot, "packages/agent-tools/src"),
    ];
    const files = agentDirs.flatMap((dir) =>
      collectProductionTsFiles(dir).map((file) => ({
        file: path.relative(repoRoot, file),
        source: readFileSync(file, "utf8"),
      })),
    );
    expect(files.length).toBeGreaterThan(0);
    expect(findAgentDisplayStreamViolations(files)).toEqual([]);
  });

  it("calls DisplayStreamHub.attachViewer only from computer-use-display-routes behind authenticateSession", () => {
    const hostSrc = path.join(repoRoot, "apps/host/src");
    const callers = collectProductionTsFiles(hostSrc)
      .map((file) => ({
        rel: path.relative(repoRoot, file),
        source: readFileSync(file, "utf8"),
      }))
      .filter(
        ({ rel, source }) =>
          rel !== "apps/host/src/computer-use/display-stream-hub.ts" &&
          /\battachViewer\s*\(/u.test(source),
      )
      .map(({ rel }) => rel);

    expect(callers).toEqual(["apps/host/src/computer-use/computer-use-display-routes.ts"]);

    const routesSource = readFileSync(
      path.join(repoRoot, "apps/host/src/computer-use/computer-use-display-routes.ts"),
      "utf8",
    );
    expect(routesSource).toContain("options.authenticator.authenticateSession");
    expect(routesSource).not.toContain("ConnectionAuthenticator");
    expect(routesSource).not.toContain("RunToolTokenService");
  });

  it("admits native media through only the owner session upgrade path", () => {
    const calls = collectProductionTsFiles(path.join(repoRoot, "apps/host/src"))
      .map((file) => ({ rel: path.relative(repoRoot, file), source: readFileSync(file, "utf8") }))
      .filter(
        ({ rel, source }) =>
          rel !== "apps/host/src/media/media-hub.ts" && /\battachViewerSocket\s*\(/u.test(source),
      );
    expect(calls.map(({ rel }) => rel)).toEqual(["apps/host/src/media/media-routes.ts"]);
    expect(calls[0]?.source).toMatch(/authenticateSession[\s\S]*attachViewerSocket/u);
    expect(calls[0]?.source).not.toMatch(/ConnectionAuthenticator|RunToolTokenService/u);
  });

  it("rejects connected-agent OAuth tokens and non-session Bearer tokens in authenticateSession", async () => {
    const authenticator = new HostAuthenticator({
      publicUrl: new URL("http://127.0.0.1:4000"),
      identity: {
        authenticateNativeAccessToken: async () => {
          throw new OpensteerError({ code: "unauthorized", message: "Not a person session token" });
        },
        requireSession: async () => {
          throw new OpensteerError({ code: "unauthorized", message: "No cookie session" });
        },
        userSessionProfile: async () => {
          throw new Error("Should not resolve a profile for rejected tokens");
        },
      },
    });

    await expect(
      authenticator.authenticateSession(
        { authorization: "Bearer ost_mcp_connected_agent_token" },
        { mutation: true },
      ),
    ).rejects.toMatchObject({ code: "unauthorized" });

    await expect(
      authenticator.authenticateSession(
        { authorization: "Bearer run_tool_capability_jwt" },
        { mutation: true },
      ),
    ).rejects.toMatchObject({ code: "unauthorized" });
  });

  it("rejects connected-agent and Run bearer tokens before a media viewer can subscribe", async () => {
    const authenticator = new HostAuthenticator({
      publicUrl: new URL("http://127.0.0.1"),
      identity: {
        authenticateNativeAccessToken: async () => {
          throw new OpensteerError({ code: "unauthorized", message: "Not a person session token" });
        },
        requireSession: async () => {
          throw new OpensteerError({ code: "unauthorized", message: "No cookie session" });
        },
        userSessionProfile: async () => {
          throw new Error("Should not resolve a profile for rejected tokens");
        },
      },
    });
    const hub = new MediaHub({
      authorizeViewer: async () => {
        throw new Error("Viewer authorization must not run");
      },
      startProducer: async () => {
        throw new Error("Producer must not start");
      },
      stopProducer: async () => {},
    });
    const app = fastify();
    registerMediaRoutes(app, { hub, authenticator });
    const address = await app.listen({ host: "127.0.0.1", port: 0 });
    try {
      for (const token of [
        "ost_mcp_oauth_token",
        "ost_mcp_connected_agent_token",
        "run_tool_capability_jwt",
      ]) {
        const status = await new Promise<number | undefined>((resolve, reject) => {
          const socket = new WebSocket(`${address.replace("http:", "ws:")}/v1/media`, {
            headers: { authorization: `Bearer ${token}` },
          });
          socket.once("error", reject);
          socket.once("open", () => {
            socket.close();
            reject(new Error("An agent bearer opened an owner media viewer"));
          });
          socket.once("unexpected-response", (_request, response) => {
            response.resume();
            resolve(response.statusCode);
          });
        });
        expect(status).toBe(401);
      }
      expect(hub.streamCount).toBe(0);
    } finally {
      await app.close();
    }
  });

  it("documents in docs/architecture.md why display streams are outside any connection's Disconnect set", () => {
    const doc = readFileSync(path.join(repoRoot, "docs/architecture.md"), "utf8");
    expect(doc).toMatch(/display streams are opened only by a person's own session/iu);
    expect(doc).toMatch(/not in any connection's Disconnect set/iu);
  });
});
