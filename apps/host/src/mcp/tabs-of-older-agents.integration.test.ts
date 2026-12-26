import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { afterEach, expect, it } from "vitest";
import { startBrowserRuntime } from "../browser/browser-runtime.test-support.js";
import {
  connectCallerMachine,
  createMachineAccessDatabase,
  dispatchCallerRun,
  startPrivateMachineHost,
  waitForValue,
} from "../runtime/private-machine-host.test-support.js";
import { hostInternalRoutePaths } from "../server/internal-routes.js";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

// Remove after 31 March 2027, with the old form in tab_open and tab_close.
it.skipIf(!process.env.OPENSTEER_TEST_DATABASE_URL)(
  "opens and closes tabs for an agent that learnt the tools from a Runner of 0.1.219",
  async () => {
    const database = await createMachineAccessDatabase(process.env.OPENSTEER_TEST_DATABASE_URL!);
    cleanups.push(() => database.drop());
    const host = await startPrivateMachineHost(database.url);
    cleanups.push(() => host.close());
    const caller = await connectCallerMachine(host, {
      name: "Older Mac",
      environmentId: host.ownerEnvironmentId,
      token: host.hostingRunnerEnrollmentToken,
      browser: {
        runtimeId: "older-agent-tabs",
        wireVersion: 2,
        cdpBoundary: 1,
        sharedControl: 1,
        tabRestoreVersion: 1,
        surfaceState: 1,
      },
    });
    cleanups.push(() => caller.close());
    const run = await dispatchCallerRun(host, caller, { key: "older-agent", title: "Older agent" });
    const client = new Client({ name: "older-agent", version: "1" });
    const authorization = `Bearer ${run.toolsToken}`;
    await client.connect(
      new StreamableHTTPClientTransport(new URL(hostInternalRoutePaths.mcp, host.origin), {
        requestInit: { headers: { authorization } },
      }) as unknown as Transport,
    );
    cleanups.push(() => client.close());
    const runtime = await startBrowserRuntime(host.hostPort, "older-agent-main", {
      primary: caller.primary,
      agentReady: true,
      targetedStreaming: true,
      personalTabs: true,
      surfaceState: true,
      uniqueTabs: true,
      tabCommands: true,
    });
    cleanups.push(() => runtime.close());
    await waitForValue(async () => (host.runtime.browser.available ? true : undefined));

    type Answer = { isError?: boolean; structuredContent?: Record<string, unknown> };
    const direct = async (name: string, input: Record<string, unknown>) =>
      (await client.callTool({ name, arguments: input })) as Answer;
    // `opensteer.callTool` in a script: the Runner sends the input on as it is.
    const script = async (name: string, input: Record<string, unknown>) => {
      const response = await fetch(new URL(hostInternalRoutePaths.agentTools, host.origin), {
        method: "POST",
        headers: { authorization, "content-type": "application/json" },
        body: JSON.stringify({ callId: randomUUID(), name, input }),
      });
      return (await response.json()) as Answer;
    };
    const page = { kind: "page", url: "about:blank", guest: true };
    for (const call of [direct, script]) {
      const opened = await call("tab_open", { target: page });
      expect(opened.isError, JSON.stringify(opened)).not.toBe(true);
      expect(opened.structuredContent).toMatchObject({ tab: { kind: "page", profile: null } });
      // They said Guest themselves.
      expect(opened.structuredContent).not.toHaveProperty("next");
      const { tabId } = opened.structuredContent!.tab as { tabId: string };
      const closed = await call("tab_close", { tabIds: [tabId] });
      expect(closed.structuredContent).toMatchObject({ closed: [tabId], failed: [] });
    }
    const { tools } = await client.listTools();
    const shown = tools.filter(({ name }) => ["tab_open", "tab_close"].includes(name));
    expect(shown).toHaveLength(2);
    expect(JSON.stringify(shown.map(({ inputSchema }) => inputSchema))).not.toMatch(
      /"target"|"tabIds"/u,
    );
  },
  60_000,
);
