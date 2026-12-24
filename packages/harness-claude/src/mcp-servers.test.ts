import type { McpServerStatus } from "@anthropic-ai/claude-agent-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  listClaudeMcpServers,
  signInToClaudeMcpServer,
  type ClaudeMcpServerControl,
} from "./mcp-servers.js";

const page =
  "https://service.example/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A4100%2Fcb&state=2";

/** A Claude whose servers say what each reading of them lists, the last one from then on. */
function claude(...readings: (readonly McpServerStatus[])[]) {
  let reading = 0;
  return {
    authenticate: vi.fn(async (): Promise<string | undefined> => page),
    close: vi.fn(),
    status: vi.fn(async () => readings[Math.min(reading++, readings.length - 1)]!),
  } satisfies ClaudeMcpServerControl;
}
const signal = new AbortController().signal;
const ownNames = new Set(["opensteer"]);

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("the servers Claude loads", () => {
  it("says of each what can be done about it, by the name the person knows", async () => {
    const control = claude([
      { name: "cueframe", scope: "user", status: "connected" },
      { name: "plugin:posthog:posthog", scope: "dynamic", status: "needs-auth" },
      { error: "Connection closed", name: "codex", status: "failed" },
      { name: "claude.ai Claude Docs", scope: "claudeai", status: "connected" },
      // Claude offers every connector there is; this person never connected Gmail.
      { name: "claude.ai Gmail", scope: "claudeai", status: "needs-auth" },
      // Turned off in Claude itself, and Opensteer's own.
      { name: "retired", status: "disabled" },
      { name: "opensteer", status: "failed" },
    ]);
    expect(
      await listClaudeMcpServers(control, { off: ["plugin:vercel:vercel"], ownNames, signal }),
    ).toEqual([
      { name: "cueframe", status: "on", title: "cueframe" },
      {
        name: "plugin:posthog:posthog",
        origin: "Claude plugin",
        status: "sign-in",
        title: "posthog",
      },
      { detail: "Connection closed", name: "codex", status: "failed", title: "codex" },
      { name: "claude.ai Claude Docs", origin: "claude.ai", status: "on", title: "Claude Docs" },
      { name: "plugin:vercel:vercel", origin: "Claude plugin", status: "off", title: "vercel" },
    ]);
  });

  it("waits for servers that are still starting, and answers at once when there are none", async () => {
    const control = claude(
      [{ name: "slow", status: "pending" }],
      [{ name: "slow", status: "connected" }],
    );
    const listing = listClaudeMcpServers(control, { off: [], ownNames, signal });
    await vi.advanceTimersByTimeAsync(500);
    expect(await listing).toEqual([{ name: "slow", status: "on", title: "slow" }]);
    expect(await listClaudeMcpServers(claude([]), { off: [], ownNames, signal })).toEqual([]);
  });

  it("does not wait forever for one that never answers", async () => {
    const control = claude([
      { name: "stuck", status: "pending" },
      { name: "fine", status: "connected" },
    ]);
    const listing = listClaudeMcpServers(control, { off: [], ownNames, signal });
    await vi.advanceTimersByTimeAsync(21_000);
    expect(await listing).toEqual([
      { detail: "It didn't answer in time", name: "stuck", status: "failed", title: "stuck" },
      { name: "fine", status: "on", title: "fine" },
    ]);
  });
});

describe("signing in to one of them", () => {
  const needsSignIn = [{ name: "service", status: "needs-auth" }] as const;
  const signedIn = [{ name: "service", status: "connected" }] as const;
  const pending = async (control: ClaudeMcpServerControl) => {
    const started = await signInToClaudeMcpServer(control, "service", signal);
    if (started.status !== "pending") throw new Error("The sign-in did not wait for the person");
    return started;
  };

  it("finishes by itself when the browser reaches this computer", async () => {
    const control = claude(needsSignIn, needsSignIn, signedIn);
    const started = await pending(control);
    expect(started.challenge).toMatchObject({ authorizationUrl: page, kind: "browser-code" });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await started.result).toEqual({ status: "ready" });
    expect(control.close).toHaveBeenCalledOnce();
  });

  it("waits for the server to stop connecting before it begins", async () => {
    const control = claude([{ name: "service", status: "pending" }], needsSignIn);
    const starting = signInToClaudeMcpServer(control, "service", signal);
    await vi.advanceTimersByTimeAsync(0);
    expect(control.authenticate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(500);
    expect((await starting).status).toBe("pending");
  });

  it("is ready at once when another program already signed in", async () => {
    const control = claude(signedIn);
    expect(await signInToClaudeMcpServer(control, "service", signal)).toEqual({ status: "ready" });
    expect(control.authenticate).not.toHaveBeenCalled();
    expect(control.close).toHaveBeenCalledOnce();
  });

  it("ends Claude however the sign-in ends", async () => {
    const gone = claude([]);
    await expect(signInToClaudeMcpServer(gone, "plugin:a:service", signal)).rejects.toThrow(
      "no longer has an MCP server named service",
    );
    expect(gone.close).toHaveBeenCalledOnce();

    const refused = claude(needsSignIn);
    refused.authenticate.mockRejectedValueOnce(new Error("no registration"));
    await expect(signInToClaudeMcpServer(refused, "service", signal)).rejects.toThrow();
    expect(refused.close).toHaveBeenCalledOnce();

    const canceled = claude(needsSignIn);
    const canceling = await pending(canceled);
    await canceling.cancel();
    expect(await canceling.result).toEqual({
      detail: "The sign-in was canceled",
      status: "failed",
    });
    expect(canceled.close).toHaveBeenCalledOnce();

    const crashed = claude(needsSignIn);
    const crashing = await pending(crashed);
    crashed.status.mockRejectedValue(new Error("process exited"));
    await vi.advanceTimersByTimeAsync(500);
    expect(await crashing.result).toEqual({
      detail: "The sign-in to service stopped before it finished",
      status: "failed",
    });

    const ignored = claude(needsSignIn);
    const ignoring = await pending(ignored);
    await vi.advanceTimersByTimeAsync(10 * 60_000 + 1_000);
    expect(await ignoring.result).toMatchObject({ status: "failed" });
    expect(ignored.close).toHaveBeenCalledOnce();
  });
});
