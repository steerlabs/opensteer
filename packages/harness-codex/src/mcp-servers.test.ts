import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { CodexMcpSignIns, listCodexMcpServers, signInToCodexMcpServer } from "./mcp-servers.js";

const ownNames = new Set(["codex_apps", "opensteer"]);
const server = (name: string, entry: Record<string, unknown> = {}) => ({
  authStatus: "unsupported",
  name,
  pluginId: null,
  serverInfo: null,
  tools: {},
  toolsError: null,
  ...entry,
});
const answering = (...pages: unknown[]) => ({
  request: vi.fn(async () => pages.shift()),
});

describe("the servers Codex loads", () => {
  it("says of each what can be done about it", async () => {
    const client = answering({
      data: [
        server("gcloud", { serverInfo: { name: "gcloud" } }),
        // Works without a sign-in, though Codex says there is none.
        server("cueframe", { authStatus: "notLoggedIn", tools: { render: {} } }),
        server("posthog", { authStatus: "notLoggedIn", toolsError: "MCP startup failed: expired" }),
        server("broken", { toolsError: "MCP startup failed: No such file" }),
        // Turned off in the person's own config.toml.
        server("computer-use"),
        server("vercel", { serverInfo: { name: "vercel" } }),
        server("cua_repl", { pluginId: "computer@openai", serverInfo: { name: "rmcp" } }),
        server("company.docs", { serverInfo: { name: "docs" } }),
        server("codex_apps", { serverInfo: { name: "apps" } }),
        null,
      ],
      nextCursor: null,
    });
    const off = ["vercel", "removed", "cua_repl", "company.docs"];
    expect(await listCodexMcpServers(client, { off, ownNames })).toEqual([
      { name: "gcloud", status: "on", title: "gcloud" },
      { name: "cueframe", status: "on", title: "cueframe" },
      { name: "posthog", status: "sign-in", title: "posthog" },
      { detail: "No such file", name: "broken", status: "failed", title: "broken" },
      { name: "vercel", status: "off", title: "vercel" },
      { fixed: true, name: "cua_repl", origin: "Codex plugin", status: "on", title: "cua_repl" },
      { fixed: true, name: "company.docs", status: "on", title: "company.docs" },
    ]);
  });

  it("reads every page, and refuses an answer that is no list", async () => {
    const client = answering(
      { data: [server("a", { serverInfo: {} })], nextCursor: "next" },
      { data: [server("b", { serverInfo: {} })] },
    );
    const servers = await listCodexMcpServers(client, { off: [], ownNames });
    expect(servers.map(({ name }) => name)).toEqual(["a", "b"]);
    expect(client.request).toHaveBeenLastCalledWith(
      "mcpServerStatus/list",
      { cursor: "next", detail: "toolsAndAuthOnly" },
      expect.any(Number),
    );
    await expect(listCodexMcpServers(answering({}), { off: [], ownNames })).rejects.toThrow(
      "invalid list",
    );
  });
});

describe("signing in to one of them", () => {
  const page = (port: number) =>
    `https://service.example/authorize?response_type=code&client_id=c&state=expected-state&redirect_uri=${encodeURIComponent(`http://127.0.0.1:${port}/callback`)}`;
  const start = async (options: { port?: number; loginId?: string } = {}) => {
    const signIns = new CodexMcpSignIns();
    const lost = Promise.withResolvers<never>();
    const close = vi.fn(async () => undefined);
    const started = await signInToCodexMcpServer(
      answering({ authorizationUrl: page(options.port ?? 4100), loginId: options.loginId }),
      { close, lost: lost.promise, name: "service", signIns },
    );
    if (started.status !== "pending") throw new Error("The sign-in did not wait for the person");
    return { close, lost, signIns, started };
  };
  const completed = "mcpServer/oauthLogin/completed";

  it("ends as Codex says it did", async () => {
    const { close, signIns, started } = await start({ loginId: "login" });
    signIns.heard(completed, { loginId: "earlier", name: "service", success: false });
    signIns.heard(completed, { loginId: "login", name: "service", success: true });
    expect(await started.result).toEqual({ status: "ready" });
    expect(close).toHaveBeenCalledOnce();

    const refused = await start();
    refused.signIns.heard(completed, { error: "access denied", name: "service", success: false });
    expect(await refused.started.result).toEqual({ detail: "access denied", status: "failed" });
  });

  it("hears an end that comes before its page is known", async () => {
    const signIns = new CodexMcpSignIns();
    signIns.heard(completed, { loginId: "login", name: "service", success: true });
    const started = await signInToCodexMcpServer(
      answering({ authorizationUrl: page(4100), loginId: "login" }),
      {
        close: async () => undefined,
        lost: new Promise<never>(() => undefined),
        name: "service",
        signIns,
      },
    );
    expect(started.status === "pending" && (await started.result)).toEqual({ status: "ready" });
  });

  it("hands Codex the address pasted on another device, and only that sign-in's", async () => {
    const visited: string[] = [];
    const callback = createServer((request, response) => {
      visited.push(request.url!);
      response.end("ok");
    });
    await new Promise<void>((resolve) => callback.listen(0, "127.0.0.1", resolve));
    const { port } = callback.address() as AddressInfo;
    try {
      const { started } = await start({ port });
      await expect(
        started.submit!(`http://127.0.0.1:${port}/callback?code=1&state=other`),
      ).rejects.toThrow();
      expect(visited).toEqual([]);
      await started.submit!(`http://127.0.0.1:${port}/callback?code=1&state=expected-state`);
      expect(visited).toEqual(["/callback?code=1&state=expected-state"]);
      await started.cancel();
    } finally {
      callback.close();
    }
  });

  it("closes Codex however the sign-in ends", async () => {
    const canceled = await start();
    await canceled.started.cancel();
    expect(await canceled.started.result).toEqual({
      detail: "The sign-in was canceled",
      status: "failed",
    });
    expect(canceled.close).toHaveBeenCalledOnce();

    const crashed = await start();
    crashed.lost.reject(new Error("exited"));
    expect(await crashed.started.result).toEqual({
      detail: "The sign-in to service stopped before it finished",
      status: "failed",
    });

    const close = vi.fn(async () => undefined);
    await expect(
      signInToCodexMcpServer(answering({}), {
        close,
        lost: new Promise<never>(() => undefined),
        name: "service",
        signIns: new CodexMcpSignIns(),
      }),
    ).rejects.toThrow("could not start the sign-in to service");
    expect(close).toHaveBeenCalledOnce();
  });
});
