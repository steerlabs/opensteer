import type { HostApiCommandInput, HostApiCommandOutput, McpServer } from "@opensteer/protocol";
import { describe, expect, it, vi } from "vitest";
import {
  mcpServersNote,
  mcpServersOf,
  mcpServersSummary,
  offersMcpServers,
} from "./mcp-servers.js";

const server = (title: string, status: McpServer["status"], extra: Partial<McpServer> = {}) =>
  ({ name: title, status, title, ...extra }) satisfies McpServer;

function computer(first: readonly McpServer[]) {
  let now = 1_000_000;
  let servers = first;
  const answers: PromiseWithResolvers<void>[] = [];
  let held = false;
  const list = vi.fn(async () => {
    const answer = servers;
    if (held) {
      const waiting = Promise.withResolvers<void>();
      answers.push(waiting);
      await waiting.promise;
    }
    return { data: { servers: [...answer] }, ok: true as const };
  });
  const dispatch = vi.fn(async (command: HostApiCommandInput): Promise<HostApiCommandOutput> => {
    if (command.type !== "harness.mcpServer.set") throw new Error("Unexpected command");
    return { enabled: command.enabled, type: command.type };
  });
  const client = { dispatch, rpc: { "harness.mcpServers.list": list } } as unknown as Parameters<
    typeof mcpServersOf
  >[0];
  const account = { environmentId: "environment", harnessInstanceId: "account" };
  const mcp = mcpServersOf(client, account, () => now);
  return {
    account,
    answers,
    client,
    dispatch,
    hold: () => (held = true),
    later: (ms: number) => (now += ms),
    list,
    mcp,
    now: (next: readonly McpServer[]) => (servers = next),
    shown: () => mcp.getSnapshot().servers?.map(({ status, title }) => `${title}: ${status}`),
  };
}

describe("an account's MCP servers", () => {
  it("lists what needs a hand first and what was never signed in to last", async () => {
    const { mcp, shown } = computer([
      server("posthog", "sign-in"),
      server("Linear", "on"),
      server("codex", "failed", { detail: "Connection closed" }),
      server("cueframe", "off"),
    ]);
    expect(mcp.getSnapshot()).toMatchObject({ reading: false, servers: null });
    await mcp.read();
    expect(shown()).toEqual(["codex: failed", "cueframe: off", "Linear: on", "posthog: sign-in"]);
    expect(mcpServersSummary(mcp.getSnapshot().servers)).toBe("1 on · 1 failed");
  });

  it("says little while closed, and nothing of servers nobody signed in to", () => {
    expect(mcpServersSummary(null)).toBeNull();
    expect(mcpServersSummary([])).toBeNull();
    expect(mcpServersSummary([server("a", "sign-in")])).toBe("None on");
    expect(mcpServersSummary([server("a", "on"), server("b", "sign-in")])).toBe("1 on");
  });

  it("are an account's only where its engine loads the person's own", () => {
    const environment = (mcpServers?: string[]) =>
      ({
        connected: true,
        harnessDrivers: [{ driverKind: "grok", mcpServers, readiness: "ready" }],
      }) as unknown as Parameters<typeof offersMcpServers>[0];
    const account = (stateKind: "ambient" | "isolated") =>
      ({ driverKind: "grok", enabled: true, stateKind }) as Parameters<typeof offersMcpServers>[1];
    expect(offersMcpServers(environment(["ambient"]), account("ambient"))).toBe(true);
    expect(offersMcpServers(environment(["ambient"]), account("isolated"))).toBe(false);
    expect(offersMcpServers(environment(), account("ambient"))).toBe(false);
  });

  it("offers no list for an account of the company's, nor for one it rules out", () => {
    const environment = {
      connected: true,
      harnessDrivers: [{ driverKind: "claude", mcpServers: ["ambient", "isolated"] }],
    } as unknown as Parameters<typeof offersMcpServers>[0];
    const account = { driverKind: "claude", enabled: true, stateKind: "isolated" } as Parameters<
      typeof offersMcpServers
    >[1];
    expect(offersMcpServers(environment, account)).toBe(true);
    // Nothing in it is the person's, and nothing runs on what the company rules out.
    for (const more of [{ company: { required: true } }, { refused: "Not allowed by Acme." }])
      expect(offersMcpServers(environment, { ...account, ...more })).toBe(false);
  });

  it("says why no more can be turned on where the company allows only its own plugins", () => {
    const servers = [server("Linear", "on")];
    expect(mcpServersNote("Claude", servers, null)).toBe(
      "From your Claude setup on this computer. A change applies from each task’s next message.",
    );
    expect(mcpServersNote("Claude", servers, "Not allowed by Acme.")).toBe(
      "From your Claude setup on this computer. No more can be turned on here. Not allowed by Acme.",
    );
  });

  it("starts the servers only when someone looks, and not again right after", async () => {
    const { account, client, later, list, mcp } = computer([server("a", "on")]);
    mcp.look();
    mcp.look();
    await mcp.read();
    expect(list).toHaveBeenCalledOnce();
    mcp.look();
    expect(list).toHaveBeenCalledOnce();
    // The page was left and opened again: the list is there at once, and looked at anew once old.
    expect(mcpServersOf(client, account)).toBe(mcp);
    later(31_000);
    mcp.look();
    expect(list).toHaveBeenCalledTimes(2);
  });

  it("shows what has answered, and adds what came late to a slow answer", async () => {
    const { answers, hold, later, list, mcp, now, shown } = computer([
      server("beta", "failed"),
      server("alpha", "on"),
    ]);
    hold();
    const reading = mcp.read();
    now([server("alpha", "on"), server("beta", "on"), server("gamma", "on")]);
    later(13_000);
    answers[0]!.resolve();
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    expect(shown()).toEqual(["beta: failed", "alpha: on"]);
    expect(mcp.getSnapshot().reading).toBe(true);

    later(13_000);
    answers[1]!.resolve();
    await reading;
    expect(shown()).toEqual(["beta: on", "alpha: on", "gamma: on"]);
    expect(mcp.getSnapshot().reading).toBe(false);
    expect(list).toHaveBeenCalledTimes(2);
  });

  it("switches at once, moves no row, and asks what a server turned on is really like", async () => {
    const { dispatch, list, mcp, now, shown } = computer([
      server("alpha", "on"),
      server("beta", "on"),
      server("gamma", "sign-in"),
    ]);
    await mcp.read();
    const off = mcp.setEnabled("beta", false);
    expect(shown()).toEqual(["alpha: on", "beta: off", "gamma: sign-in"]);
    expect(mcp.getSnapshot().saving).toEqual(new Set(["beta"]));
    await off;
    expect(mcp.getSnapshot().saving.size).toBe(0);
    expect(dispatch.mock.lastCall?.[0]).toMatchObject({
      enabled: false,
      mcpServer: "beta",
      type: "harness.mcpServer.set",
    });
    expect(list).toHaveBeenCalledOnce();

    now([server("gamma", "sign-in"), server("beta", "failed"), server("alpha", "on")]);
    await mcp.setEnabled("beta", true);
    expect(list).toHaveBeenCalledTimes(2);
    expect(shown()).toEqual(["alpha: on", "beta: failed", "gamma: sign-in"]);
  });

  it("puts a switch back when it could not be saved, and says so", async () => {
    const { dispatch, mcp, shown } = computer([server("alpha", "on")]);
    await mcp.read();
    dispatch.mockRejectedValueOnce(new Error("socket closed"));
    await expect(mcp.setEnabled("alpha", false)).rejects.toThrow();
    expect(shown()).toEqual(["alpha: on"]);
    expect(mcp.getSnapshot().saving.size).toBe(0);
  });

  it("keeps a choice made while an older reading was still on its way", async () => {
    const { answers, hold, mcp, shown } = computer([
      server("alpha", "on"),
      server("beta", "sign-in"),
    ]);
    await mcp.read();
    hold();
    const reading = mcp.read();
    await mcp.setEnabled("alpha", false);
    mcp.signedIn("beta");
    answers[0]!.resolve();
    await reading;
    expect(shown()).toEqual(["alpha: off", "beta: on"]);
  });

  it.each(["before", "after"] as const)(
    "keeps a choice still being saved, though a reading begun since comes back %s it is",
    async (order) => {
      const { answers, dispatch, hold, mcp, shown } = computer([
        server("alpha", "on"),
        server("beta", "failed"),
      ]);
      await mcp.read();
      const save = Promise.withResolvers<HostApiCommandOutput>();
      dispatch.mockReturnValueOnce(save.promise);
      const switching = mcp.setEnabled("alpha", false);
      hold();
      // Asked before the choice reached the computer, which still says what was.
      const reading = mcp.read();
      const saved = async () => {
        save.resolve({ enabled: false, type: "harness.mcpServer.set" });
        await switching;
      };
      const read = async () => {
        answers[0]!.resolve();
        await reading;
      };
      for (const step of order === "before" ? [read, saved] : [saved, read]) await step();
      expect(shown()).toEqual(["beta: failed", "alpha: off"]);
    },
  );

  it("keeps what it found when a later reading fails", async () => {
    const { list, mcp, shown } = computer([server("alpha", "on")]);
    await mcp.read();
    list.mockRejectedValueOnce(new Error("offline"));
    await mcp.read();
    expect(shown()).toEqual(["alpha: on"]);
    expect(mcp.getSnapshot().error).toBeTruthy();
    await mcp.read();
    expect(mcp.getSnapshot().error).toBeNull();
  });

  it("lets a failed server show as signed in without its old trouble", async () => {
    const { mcp } = computer([server("alpha", "failed", { detail: "expired" })]);
    await mcp.read();
    mcp.signedIn("alpha");
    expect(mcp.getSnapshot().servers).toEqual([server("alpha", "on")]);
  });
});
