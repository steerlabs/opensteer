import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  readMcpServerCommand,
  startMcpServerSignIn,
  startMcpServerSignInCommand,
} from "./mcp-servers.js";
import type { HarnessAuthenticationResult, HarnessAuthenticationStart } from "./types.js";

const signal = new AbortController().signal;
const page = (port = 4100) =>
  `https://service.example/authorize?state=s&redirect_uri=${encodeURIComponent(`http://127.0.0.1:${port}/callback`)}`;
const pending = (started: HarnessAuthenticationStart) => {
  if (started.status !== "pending") throw new Error("The sign-in did not wait for the person");
  return started;
};
const cleanups: (() => void)[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0)) cleanup();
});

/** The page an engine serves for the browser to come back to. */
async function callbackPage(status: number) {
  const visited: string[] = [];
  const server = createServer((request, response) => {
    visited.push(request.url!);
    response.writeHead(status).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => server.close());
  return { port: (server.address() as AddressInfo).port, visited };
}

describe("signing in to an MCP server", () => {
  const start = async (options: { page?: string } = {}) => {
    const engine = Promise.withResolvers<HarnessAuthenticationResult>();
    const close = vi.fn(async () => undefined);
    const started = await startMcpServerSignIn({
      close,
      ended: () => engine.promise,
      page: options.page ?? page(),
      title: "service",
    });
    return { close, engine, started: pending(started) };
  };

  it("ends as the engine says it did, and lets the engine go", async () => {
    const { close, engine, started } = await start();
    expect(started.challenge).toMatchObject({ authorizationUrl: page(), kind: "browser-code" });
    expect(close).not.toHaveBeenCalled();
    engine.resolve({ status: "ready" });
    expect(await started.result).toEqual({ status: "ready" });
    expect(close).toHaveBeenCalledOnce();
  });

  it("ends when it is canceled, the engine is lost, or nobody finishes it", async () => {
    const canceled = await start();
    await canceled.started.cancel();
    expect(await canceled.started.result).toMatchObject({ detail: "The sign-in was canceled" });

    const lost = await start();
    lost.engine.reject(new Error("exited"));
    expect(await lost.started.result).toMatchObject({
      detail: "The sign-in to service stopped before it finished",
    });

    vi.useFakeTimers();
    const ignored = await start();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(await ignored.started.result).toMatchObject({ status: "failed" });
    for (const { close } of [canceled, lost, ignored]) expect(close).toHaveBeenCalledOnce();
  });

  it("hands the engine the address pasted on another device, and only that sign-in's", async () => {
    const callback = await callbackPage(200);
    const { engine, started } = await start({ page: page(callback.port) });
    const address = (query: string) => `http://localhost:${callback.port}/callback?${query}`;
    await expect(started.submit!("not-an-address")).rejects.toThrow("Paste the complete");
    await expect(started.submit!(address("code=1&state=old"))).rejects.toThrow("does not belong");
    expect(callback.visited).toEqual([]);
    await started.submit!(address("code=1&state=s"));
    expect(callback.visited).toEqual(["/callback?code=1&state=s"]);
    engine.resolve({ status: "ready" });
    expect(await started.result).toEqual({ status: "ready" });
  });

  it("is over once the engine turns the right address away", async () => {
    const { port } = await callbackPage(400);
    const { close, started } = await start({ page: page(port) });
    await started.submit!(`http://127.0.0.1:${port}/callback?error=access_denied&state=s`);
    expect(await started.result).toEqual({
      detail: "service did not accept the sign-in",
      status: "failed",
    });
    expect(close).toHaveBeenCalledOnce();
  });

  it("is over when the engine took the address and nothing came of it", async () => {
    const { port } = await callbackPage(200);
    const { started } = await start({ page: page(port) });
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    await started.submit!(`http://127.0.0.1:${port}/callback?error=access_denied&state=s`);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await started.result).toMatchObject({ detail: "service did not accept the sign-in" });
  });

  it("sends a browser only to a web page", async () => {
    for (const address of [
      "javascript:alert(1)",
      "file:///etc/passwd",
      `https://service.example/authorize?scope=${"x".repeat(2_048)}`,
    ]) {
      const close = vi.fn();
      await expect(
        startMcpServerSignIn({
          close,
          ended: () => new Promise(() => undefined),
          page: address,
          title: "service",
        }),
      ).rejects.toThrow("can’t open");
      expect(close).toHaveBeenCalledOnce();
    }
    // Nothing to paste where the browser doesn't come back to this computer.
    const elsewhere = await start({
      page: "https://service.example/authorize?state=s&redirect_uri=https%3A%2F%2Fservice.example%2Fdone",
    });
    expect(elsewhere.started.submit).toBeUndefined();
    await elsewhere.started.cancel();
  });
});

const command = (script: string) => ({
  args: ["-e", script],
  cwd: tmpdir(),
  environment: { PATH: process.env.PATH ?? "" },
  executable: process.execPath,
});

describe("an engine's own sign-in command", () => {
  /** Prints its page as the real ones do, in pieces and colors, then waits for the browser. */
  const engine = (exitCode: number) =>
    command(`
      const server = require("node:http").createServer((request, response) => {
        response.end();
        console.log("done");
        process.exitCode = ${exitCode};
        server.close();
      }).listen(0, "127.0.0.1", () => {
        const back = encodeURIComponent("http://127.0.0.1:" + server.address().port + "/callback");
        process.stderr.write("Docs: https://service.example/docs \\nOpen \\x1b[4mhttps://service.example/authorize?state=s&redirect_");
        setTimeout(() => process.stderr.write("uri=" + back + "\\x1b[0m\\n"), 50);
      });
    `);
  const finish = async (exitCode: number) => {
    const started = pending(await startMcpServerSignInCommand(engine(exitCode), "service", signal));
    if (started.challenge.kind !== "browser-code") throw new Error("No page");
    const back = new URL(
      new URL(started.challenge.authorizationUrl).searchParams.get("redirect_uri")!,
    );
    back.search = "code=1&state=s";
    await started.submit!(back.href);
    return started.result;
  };

  it("opens the page it prints and ends with it", async () => {
    expect(await finish(0)).toEqual({ status: "ready" });
    expect(await finish(1)).toEqual({
      detail: "service did not accept the sign-in",
      status: "failed",
    });
  });

  it("stops the command when the sign-in is canceled", async () => {
    const started = pending(await startMcpServerSignInCommand(engine(0), "service", signal));
    await started.cancel();
    expect(await started.result).toMatchObject({ detail: "The sign-in was canceled" });
  });

  it("is ready when there is nothing to do, and says why it can't begin", async () => {
    expect(
      await startMcpServerSignInCommand(command("console.log('in')"), "service", signal),
    ).toEqual({ status: "ready" });
    await expect(
      startMcpServerSignInCommand(
        command(
          "console.log('Checking'); console.error('service offers no OAuth\\n'); process.exit(1)",
        ),
        "service",
        signal,
      ),
    ).rejects.toThrow("Couldn’t start the sign-in to service: service offers no OAuth");
  });
});

describe("what an engine's command says of its servers", () => {
  const schema = z.object({ servers: z.array(z.string()) });

  it("is read even where a server that is down fails the command", async () => {
    const answer = command(`console.log('{"servers":["a"]}'); process.exit(1)`);
    expect(await readMcpServerCommand(answer, schema, signal)).toEqual({ servers: ["a"] });
  });

  it("is an error with the command's reason where it says nothing of them", async () => {
    await expect(
      readMcpServerCommand(
        command(`console.error("unknown command 'mcp'"); process.exit(2)`),
        schema,
        signal,
      ),
    ).rejects.toThrow("The MCP servers could not be read: unknown command 'mcp'");
    await expect(
      readMcpServerCommand(command(`console.log('{"list":[]}')`), schema, signal),
    ).rejects.toThrow("The MCP servers could not be read");
  });
});
