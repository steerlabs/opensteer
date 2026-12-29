import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { OpensteerError } from "@opensteer/core";
import type { HarnessMcpServer } from "@opensteer/harness";
import { afterEach, describe, expect, it, vi } from "vitest";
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

describe("a list one server holds back", () => {
  afterEach(() => void vi.useRealTimers());

  /** As measured: the whole list waits for every server, a question by name only for its own. */
  const holding = (
    after: Readonly<Record<string, number>>,
    options: {
      /** Codex ends by itself after this long. */
      readonly ends?: number;
      readonly entries?: Readonly<Record<string, Record<string, unknown>>>;
      readonly plugin?: string;
      readonly set?: Readonly<Record<string, unknown>>;
    } = {},
  ) => {
    vi.useFakeTimers();
    const names = Object.keys(after);
    const asked: string[] = [];
    const request = (
      method: string,
      params: Readonly<Record<string, unknown>>,
      timeoutMs = Number.POSITIVE_INFINITY,
    ): Promise<unknown> => {
      if (method === "config/read") {
        const servers = names
          .filter((name) => name !== options.plugin)
          .map((name) => [name, options.set?.[name] ?? {}]);
        return Promise.resolve({ config: { mcp_servers: Object.fromEntries(servers) } });
      }
      const one = typeof params.serverName === "string" ? params.serverName : undefined;
      asked.push(one ?? "all");
      const wanted = one === undefined ? names : [one];
      const ready = Math.max(...wanted.map((name) => after[name] ?? 0));
      return new Promise((resolve, reject) => {
        if (options.ends !== undefined) {
          setTimeout(() => reject(new Error("Codex ended")), options.ends);
        }
        if (ready <= timeoutMs) {
          const data = wanted.map((name) =>
            server(name, options.entries?.[name] ?? { serverInfo: { name } }),
          );
          setTimeout(() => resolve({ data, nextCursor: null }), ready);
        } else {
          const error = new OpensteerError({ code: "timeout", message: `${method} timed out` });
          setTimeout(() => reject(error), timeoutMs);
        }
      });
    };
    return { asked, request };
  };
  const never = Number.POSITIVE_INFINITY;
  const listed = async (
    client: ReturnType<typeof holding>,
    input: {
      readonly late?: (whole: Promise<readonly HarnessMcpServer[]>) => void;
      readonly off?: readonly string[];
      readonly version?: string;
    } = {},
  ) => {
    const from = Date.now();
    const request = { off: [], ownNames, version: "0.178.0", ...input };
    const answer = listCodexMcpServers(client, request)
      .then((servers) => servers.map(({ name, status, detail }) => [name, status, detail]))
      .catch((error: unknown) => String(error))
      .then((result) => ({ result, seconds: (Date.now() - from) / 1_000 }));
    await vi.runAllTimersAsync();
    return answer;
  };

  it("shows the others, and says which one did not answer", async () => {
    const client = holding(
      {
        fast: 40,
        slow: 8_000,
        silent: never,
        unused: never,
        "company.docs": 40,
        service: 40,
        disabled: never,
        opensteer: 40,
      },
      {
        entries: { service: { authStatus: "notLoggedIn", toolsError: "expired" } },
        set: { disabled: { enabled: false } },
      },
    );
    expect(await listed(client, { off: ["unused", "company.docs"] })).toEqual({
      result: [
        ["fast", "on", undefined],
        ["slow", "on", undefined],
        ["silent", "failed", "It didn't answer within 10 seconds"],
        ["unused", "off", undefined],
        // Codex cannot leave this one out, so it runs.
        ["company.docs", "on", undefined],
        ["service", "sign-in", undefined],
      ],
      seconds: 13,
    });
    expect(client.asked).toEqual(["all", "fast", "slow", "silent", "company.docs", "service"]);
  });

  it("hands on the whole list where the answer came before it", async () => {
    const late = vi.fn<(whole: Promise<readonly HarnessMcpServer[]>) => void>();
    const client = holding({ fast: 40, slow: 15_000 });
    expect(await listed(client, { late })).toEqual({
      result: [
        ["fast", "on", undefined],
        ["slow", "failed", "It didn't answer within 10 seconds"],
      ],
      seconds: 13,
    });
    expect(late).toHaveBeenCalledOnce();
    expect((await late.mock.calls[0]![0]).map(({ name, status }) => [name, status])).toEqual([
      ["fast", "on"],
      ["slow", "on"],
    ]);

    // One that never answers holds it back for as long as the question for all may take.
    const given = vi.fn((whole: Promise<readonly HarnessMcpServer[]>) => {
      whole.catch(() => undefined);
    });
    const held = holding({ fast: 40, silent: never });
    const from = Date.now();
    await listed(held, { late: given });
    await expect(given.mock.calls[0]![0]).rejects.toThrow("timed out");
    expect(Date.now() - from).toBe(35_000);

    const soon = vi.fn();
    await listed(holding({ fast: 40, brought: 8_000 }, { plugin: "brought" }), { late: soon });
    expect(soon).not.toHaveBeenCalled();
  });

  it("starts no server twice when the list comes soon", async () => {
    const client = holding({ fast: 40, usual: 2_000 });
    expect(await listed(client)).toMatchObject({ seconds: 2 });
    expect(client.asked).toEqual(["all"]);
  });

  it("does not leave out a plugin's server for being slow", async () => {
    const client = holding({ fast: 40, brought: 8_000 }, { plugin: "brought" });
    expect(await listed(client)).toMatchObject({
      result: [
        ["fast", "on", undefined],
        ["brought", "on", undefined],
      ],
      seconds: 8,
    });
  });

  it("fails at once when Codex ends meanwhile", async () => {
    const client = holding({ fast: 40, brought: never }, { ends: 4_000, plugin: "brought" });
    expect(await listed(client)).toEqual({ result: "Error: Codex ended", seconds: 4 });
  });

  it("waits for the whole list when it cannot ask by name", async () => {
    const old = holding({ fast: 40, silent: never });
    expect(await listed(old, { version: "0.158.0" })).toEqual({
      result: expect.stringContaining("timed out"),
      seconds: 35,
    });
    expect(old.asked).toEqual(["all"]);

    // Every named server is turned off, and a plugin's is slow.
    const nothing = holding(
      { disabled: 0, brought: 20_000 },
      { entries: { disabled: {} }, plugin: "brought" },
    );
    expect(await listed(nothing)).toEqual({ result: [["brought", "on", undefined]], seconds: 20 });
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
