import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  ModelSelectionSchema,
  type AgentGrant,
  type ThreadAccessMode,
  type ThreadId,
} from "@opensteer/core";
import type { ShellSessionId } from "@opensteer/protocol";
import { AgentConnectionStore } from "@opensteer/database";
import { cloneTestDatabase } from "@opensteer/database/test-support/database";
import { testReadyHarnessCatalog } from "@opensteer/database/test-support/store";
import {
  commandFace,
  commandResourceKey,
  commandRow,
  commandTable,
  type CommandResource,
  type CommandRow,
} from "@opensteer/protocol/command-table";
import { OpensteerError, createId } from "@opensteer/core";
import { agentTools } from "@opensteer/agent-tools";
import { CommandService } from "@opensteer/orchestration";
import type { HostApiCommand } from "@opensteer/protocol";
import expectedRows from "../../../../packages/protocol/src/command-table.rows.json" with { type: "json" };
import { AdministrationService } from "../administration/administration-service.js";
import type { AgentCaller } from "../mcp/agent-caller.js";
import { ThreadService } from "../threads/thread-service.js";
import { TriggerService } from "../triggers/trigger-service.js";
import { TabService } from "../tabs/tab-service.js";
import { CommandTools } from "../mcp/handlers/commands.js";
import { startBrowserRuntime } from "../browser/browser-runtime.test-support.js";
import { publishSandbox } from "../plugins/plugin-publish.test-support.js";
import { agentCommandAdmission, agentCommandScope, dispatchCommand } from "./dispatch.js";
import type { CommandRegistry } from "./registry.js";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  connectionCredentialPrefix,
  credentialHash,
} from "../mcp/connections/connection-authenticator.js";
import { mcpResourcePath } from "../mcp/connections/connection-oauth.js";
import { connectTargetMachine } from "../runtime/machine-access-protocol.test-support.js";
import {
  configurePersonalRemoteAccess,
  connectCallerMachine,
  dispatchCallerRun,
  enrollmentToken,
  rejectRunsExcept,
  acceptCallerRun,
  startPrivateMachineHost,
  waitForExecute,
  type CallerRun,
} from "../runtime/private-machine-host.test-support.js";
import { RunFileRelay } from "../agents/run-file-relay.js";
import { hostInternalRoutePaths } from "../server/internal-routes.js";
import {
  createInProcessHomeFilesTransport,
  testNativeFsHelperBinary,
} from "../threads/home-files.test-support.js";
import type { HomeFilesTransport } from "../threads/rooted-file-reader.js";
import { testRpcData, testRpcRequest } from "../server/test-host-api-request.js";

/**
 * Parity with today's tools, recorded, then frozen (D0a). For each command an agent can send
 * today through a tool, the real tool, as it ships, is called by each kind of caller, and what
 * happened is recorded: allowed, refused (with its code) or asked. The door's answer for the same
 * command and caller must correspond, or the difference is named below for the lead to approve.
 * Run with OPENSTEER_RECORD_TOOL_PARITY=1 to write the fixture; after the tools are gone the
 * fixture is the record the door is held to.
 */
const fixturePath = new URL("./tool-parity.fixture.json", import.meta.url);

/** The plugin engine's fixture npm registry and files, which live outside this package's source. */
interface PluginFixture {
  pluginFixtureFiles(revision: number): { readonly path: string; readonly content: string }[];
  pluginFixtureRegistry(
    waiting?: () => void,
    catalogFiles?: readonly { readonly path: string; readonly content: string }[],
  ): Promise<{ readonly origin: string; readonly address: string; close(): Promise<void> }>;
}
const pluginFixture = () =>
  import(
    fileURLToPath(new URL("../../../../scripts/plugin-engine/fixture.ts", import.meta.url))
  ) as Promise<PluginFixture>;

type Caller = "own-full" | "own-supervised" | "everything" | "selected-covering" | "selected-not";
type Outcome = "allowed" | "asked" | "not_found" | `refused:${string}`;
/** What the door answers, or why it could not read the command at all. */
type Door = "now" | "ask" | "not_found" | "forbidden" | `invalid:${string}`;

/** Differences the door makes on purpose, each with why; anything else fails. */
const decided: Readonly<Record<string, string>> = {
  "trigger.cancel / everything":
    "differs from the tool at f4d789f84: the tool is not on a connection's surface today; the design gives a connection the same table cut to its grant (brief C2)",
  "trigger.status.set (archive) / everything":
    "differs from the tool at f4d789f84: the tool is not on a connection's surface today; the design gives a connection the same table cut to its grant (brief C2)",
  "trigger.status.set (pause) / everything":
    "differs from the tool at f4d789f84: the tool is not on a connection's surface today; the design gives a connection the same table cut to its grant (brief C2)",
  "trigger.update (name) / everything":
    "differs from the tool at f4d789f84: the tool is not on a connection's surface today; the design gives a connection the same table cut to its grant (brief C2)",
  "execution.preferences.remember (lower) / everything":
    "differs from the tool at f4d789f84: the tool is not on a connection's surface today; the design gives a connection the same table cut to its grant (brief C2)",
  "harness.rename / everything":
    "differs from the tool at f4d789f84: the tool is not on a connection's surface today; the design gives a connection the same table cut to its grant (brief C2)",
  "machine.rename / everything":
    "differs from the tool at f4d789f84: the tool is not on a connection's surface today; the design gives a connection the same table cut to its grant (brief C2)",
  "thread.done.set / everything":
    "differs from the tool at f4d789f84: the tool is not on a connection's surface today; the design gives a connection the same table cut to its grant (brief C2)",
  "thread.done.set / selected-covering":
    "differs from the tool at f4d789f84: the tool is not on a connection's surface today; the design gives a connection the same table cut to its grant (brief C2)",
  "thread.rename / everything":
    "differs from the tool at f4d789f84: the tool is not on a connection's surface today; the design gives a connection the same table cut to its grant (brief C2)",
  "thread.execution.update / selected-covering":
    "differs from the tool at f4d789f84: the tool is not on a connection's surface today; the design gives a connection the same table cut to its grant (brief C2)",
  "thread.rename / selected-covering":
    "differs from the tool at f4d789f84: the tool is not on a connection's surface today; the design gives a connection the same table cut to its grant (brief C2)",
  "trigger.create / selected-covering":
    "differs from the tool at f4d789f84: the tool is not on a connection's surface today; the design gives a connection the same table cut to its grant (brief C2)",
  "tab.open (guest) / everything":
    "differs from the tool at f4d789f84: the tool is not on a connection's surface today; the design gives a connection the same table cut to its grant (brief C2)",
  "tab.open (profile) / everything":
    "differs from the tool at f4d789f84: the tool is not on a connection's surface today; the design gives a connection the same table cut to its grant (brief C2)",
  "tab.close (the person's tab) / everything":
    "differs from the tool at f4d789f84: the tool is not on a connection's surface today; the design gives a connection the same table cut to its grant (brief C2)",
  "thread.input.cancel / everything":
    "Connections can list the queue. Its mutation actions are unavailable to them. A change goes through the command rule.",
  "thread.input.cancel / selected-covering":
    "Connections can list the queue. Its mutation actions are unavailable to them. A change goes through the command rule.",
  "thread.input.move / everything":
    "Connections can list the queue. Its mutation actions are unavailable to them. A change goes through the command rule.",
  "thread.input.move / selected-covering":
    "Connections can list the queue. Its mutation actions are unavailable to them. A change goes through the command rule.",
  "thread.input.steer / everything":
    "Connections can list the queue. Its mutation actions are unavailable to them. A change goes through the command rule.",
  "thread.input.steer / selected-covering":
    "Connections can list the queue. Its mutation actions are unavailable to them. A change goes through the command rule.",
  "thread.inputQueue.resume / selected-covering":
    "differs from the tool at f4d789f84: the tool is not on a connection's surface today; the design gives a connection the same table cut to its grant (brief C2)",
  "request.respond / selected-covering":
    "differs from the tool at f4d789f84: the tool is not on a connection's surface today; the design gives a connection the same table cut to its grant (brief C2)",
  "node.stop / everything":
    "differs from the tool at f4d789f84: the tool is not on a connection's surface today; the design gives a connection the same table cut to its grant (brief C2)",
  "node.stop / selected-covering":
    "differs from the tool at f4d789f84: the tool is not on a connection's surface today; the design gives a connection the same table cut to its grant (brief C2)",
  "assignment.cancel / everything":
    "differs from the tool at f4d789f84: the tool is not on a connection's surface today; the design gives a connection the same table cut to its grant (brief C2)",
  "plugins.share.grant / own-full":
    "the test's Home has no address other people can reach: the grant was admitted and then refused there (conflict)",
  "plugins.remove / everything":
    "differs from the tool at f4d789f84: the tool is not on a connection's surface today; the design gives a connection the same table cut to its grant (brief C2)",
  "plugins.workflow.start / everything":
    "A workflow runs under the starting connection. The legacy tool was unavailable to connected agents.",
  "plugins.workflow.stop / everything":
    "differs from the tool at f4d789f84: the tool is not on a connection's surface today; the design gives a connection the same table cut to its grant (brief C2)",
  "plugins.install / everything":
    "A catalog install creates a plugin in the connection's lineage. The legacy tool was unavailable to connected agents.",
  "tab.organize (into a new group) / everything":
    "differs from the tool at f4d789f84: the tool is not on a connection's surface today; the design gives a connection the same table cut to its grant (brief C2)",
  "tab.group.update (rename) / everything":
    "differs from the tool at f4d789f84: the tool is not on a connection's surface today; the design gives a connection the same table cut to its grant (brief C2)",
  "tab.open (profile) / own-full":
    "the test's browser runtime opens guest pages but not a profile's: the open was admitted and failed in the browser (\"The browser could not open this page\")",
  "tab.close (the person's tab) / own-supervised":
    "D3, accepted: a Supervised agent is asked about tabs it did not open; today's tab_close lets it close the person's tab",
  // Recorded before A5 removes the administration tools (lead, item 1).
  "harness.enabled.set (disable) / everything":
    "differs from the tool at f4d789f84: the tool is not on a connection's surface today; the design gives a connection the same table cut to its grant (brief C2)",
  "harness.enabled.set (enable) / everything":
    "differs from the tool at f4d789f84: the tool is not on a connection's surface today; the design gives a connection the same table cut to its grant (brief C2)",
  "harness.default.set / everything":
    "differs from the tool at f4d789f84: the tool is not on a connection's surface today; the design gives a connection the same table cut to its grant (brief C2)",
  "harness.model.configure / everything":
    "differs from the tool at f4d789f84: the tool is not on a connection's surface today; the design gives a connection the same table cut to its grant (brief C2)",
  "execution.preferences.remember (selection) / everything":
    "differs from the tool at f4d789f84: the tool is not on a connection's surface today; the design gives a connection the same table cut to its grant (brief C2)",
  "machine.access.session.stop / everything":
    "differs from the tool at f4d789f84: the tool is not on a connection's surface today; the design gives a connection the same table cut to its grant (brief C2)",
  "machine.revoke / own-full":
    "differs from the tool at f4d789f84: removing a device requires human approval even at Full access",
  "browser.profile.rename / everything":
    "differs from the tool at f4d789f84: the tool is not on a connection's surface today; the design gives a connection the same table cut to its grant (brief C2)",
  "browser.history.remove / everything":
    "differs from the tool at f4d789f84: the tool is not on a connection's surface today; the design gives a connection the same table cut to its grant (brief C2)",
  "browser.history.clear / everything":
    "differs from the tool at f4d789f84: the tool is not on a connection's surface today; the design gives a connection the same table cut to its grant (brief C2)",
  "browser.site.remove / everything":
    "differs from the tool at f4d789f84: the tool is not on a connection's surface today; the design gives a connection the same table cut to its grant (brief C2)",
  "browser.profile.delete / everything":
    "differs from the tool at f4d789f84: the tool is not on a connection's surface today; the design gives a connection the same table cut to its grant (brief C2)",
};

/** Commands an agent runs now that no tool performs today, each with why; a scenario fails. */
const withoutTool: Readonly<Record<string, string>> = {
  "thread.stop.recheck": "only the command door asks for proof of a previous stop",
  "thread.backgroundWork.stop": "the stop tool ends the task too",
  "channel.connection.status.set":
    "the messaging bridge tools were removed at 5766f3613; a chat account is another connection (X13)",
  "access.set": "no legacy tool changes what agents may use; access_request asks for it",
  "ui.publish": "the command door stages interface previews",
  "plugins.publish": "the canonical publication command has no legacy tool of the same shape",
  "plugins.connection.set": "plugin bindings are configured through the command door",
  "plugins.server.start":
    "opensteer_plugin_start sends this command through the door itself: there is no other tool path to compare",
  "plugins.server.install": "only the canonical command installs a server",
  "plugins.server.uninstall": "only the canonical command removes a server",
  "plugins.server.stop":
    "opensteer_plugin_stop sends this command through the door itself: there is no other tool path to compare",
  "viewer.quietTasks.update":
    "only opensteer_command sends it, with readback through opensteer_state settings",
  "thread.chat.set": "only opensteer_command sends it, with readback through opensteer_task_read",
  "thread.group.set":
    "only opensteer_command sends it, with readback through opensteer_task_read; opensteer_task_create starts a task in a group",
  "task.group.create":
    "only opensteer_command sends it, with readback through opensteer_state settings",
  "task.group.rename":
    "only opensteer_command sends it, with readback through opensteer_state settings",
  "task.group.delete":
    "only opensteer_command sends it, with readback through opensteer_state settings",
  "trigger.secrets.set":
    "no legacy tool sets automation secrets; added directly through opensteer_command",
  "plugins.hosted.exec": "Only the command door offers live app maintenance.",
  "plugins.hosted.inspect":
    "The command reads release diagnostics directly. There is no legacy tool.",
  "plugins.hosted.deploy":
    "no legacy tool publishes a plugin to the cloud; the canonical command has no tool of the same shape",
  "plugins.hosted.cancel":
    "no legacy tool cancels a plugin's cloud publish; the canonical command has no tool of the same shape",
  "plugins.hosted.remove":
    "no legacy tool removes a plugin's cloud copy; the canonical command has no tool of the same shape",
  "device.exit.enable": "Native setup through the command door only.",
  "browser.exit.set": "Browser-wide exit selection through the command door only.",
  "browser.session.close":
    "only opensteer_command sends it: it waited for an agent handler until the step column went (Stage 6)",
  "browser.session.start":
    "only opensteer_command sends it: it waited for an agent handler until the step column went (Stage 6)",
  "browser.source.rename":
    "only opensteer_command sends it: it waited for an agent handler until the step column went (Stage 6)",
  "browser.source.revoke":
    "only opensteer_command sends it: it waited for an agent handler until the step column went (Stage 6)",
  "browser.sign-in.copy": "no legacy tool copies sign-ins; only opensteer_command sends it",
  "connection.remove":
    "only opensteer_command sends it: it waited for an agent handler until the step column went (Stage 6)",
  "connection.revoke":
    "only opensteer_command sends it: it waited for an agent handler until the step column went (Stage 6)",
  "connection.update":
    "only opensteer_command sends it: it waited for an agent handler until the step column went (Stage 6)",
  "harness.authentication.cancel":
    "only opensteer_command sends it: it waited for an agent handler until the step column went (Stage 6)",
  "harness.authentication.logout":
    "only opensteer_command sends it: it waited for an agent handler until the step column went (Stage 6)",
  "harness.create":
    "only opensteer_command sends it: it waited for an agent handler until the step column went (Stage 6)",
  "harness.delete":
    "only opensteer_command sends it: it waited for an agent handler until the step column went (Stage 6)",
  "harness.update":
    "only opensteer_command sends it: it waited for an agent handler until the step column went (Stage 6)",
  "harness.extraModels.set":
    "only opensteer_command sets extra model IDs for an account. No legacy tool edits that list.",
  "harness.automaticUpdates.set":
    "only opensteer_command sends it: no tool changes a computer's automatic engine updates",
  "machine.keepAwake.set":
    "only opensteer_command sends it: it was part of machine.access.update, which no tool sent either",
  "plugins.update":
    "only opensteer_command takes the catalog's newer version: the older updates ran by themselves",
  "skill.enabled.set":
    "only opensteer_command sends it: it was settings.plugin.enabled.set, which no tool sent either",
  "computer.session.stop":
    "only opensteer_command sends it: it waited for an agent handler until the step column went (Stage 6)",
  "iphone.screen.detach":
    "only opensteer_command sends it: it waited for an agent handler until the step column went (Stage 6)",
  "phone.screen.detach":
    "only opensteer_command sends it: no tool turns a phone's screen control off, as for iphone.screen.detach",
  "personal.remoteAccess.request":
    "only opensteer_command sends it: it waited for an agent handler until the step column went (Stage 6)",
  "plugin.authorization.cancel":
    "only opensteer_command sends it: it waited for an agent handler until the step column went (Stage 6)",
  "plugin.oauthApp.remove":
    "only opensteer_command sends it: it waited for an agent handler until the step column went (Stage 6)",
  "plugins.account.update": "Agent account metadata edits use opensteer_command.",
  "plugins.account.remove":
    "only opensteer_command sends it: it waited for an agent handler until the step column went (Stage 6)",
  "plugins.account.unlink":
    "only opensteer_command sends it: it waited for an agent handler until the step column went (Stage 6)",
  "plugins.webhook.removal.confirm":
    "only opensteer_command sends it: it waited for an agent handler until the step column went (Stage 6)",
  "plugins.webhook.setup.complete":
    "only opensteer_command sends it: it waited for an agent handler until the step column went (Stage 6)",
  "runner.enrollment.retire":
    "only opensteer_command sends it: it waited for an agent handler until the step column went (Stage 6)",
  "session.revoke":
    "only opensteer_command sends it: it waited for an agent handler until the step column went (Stage 6)",
  "settings.aiSetup.finish":
    "only opensteer_command sends it, with readback through opensteer_state settings",
  "settings.idleCompaction.set":
    "only opensteer_command sends it: it waited for an agent handler until the step column went (Stage 6)",
  "settings.usageLimitRecovery.set":
    "only opensteer_command sends it, with readback through opensteer_state settings",
  "tab.group.close":
    "only opensteer_command sends it: it waited for an agent handler until the step column went (Stage 6)",
  "tab.reopen":
    "only opensteer_command sends it: it waited for an agent handler until the step column went (Stage 6)",
  "thread.access.update":
    "only opensteer_command sends it: it waited for an agent handler until the step column went (Stage 6)",
  "thread.limitRecovery.set":
    "only opensteer_command sends it: schedules or cancels a task's usage-limit auto-resume",
  "browser.profile.create":
    "no tool makes a profile: access_request opens a browser.access Request for the person (and holds the Run's call for their answer); the door's own answers are held below",
};
/**
 * Commands an agent runs now that a tool performs and the recording does not cover yet, each with its tool;
 * owed before this branch is trial-merged (the lead's item 2). The list only shrinks.
 */
const owed: Readonly<Record<string, string>> = {
  // Owed, not seeded: a public-mode Home needs Connect (an Opensteer account link and a route from
  // the account service) or a hostname that resolves to a public address, and this test has
  // neither. With a fixture origin given to the plugin service before its engine started, the
  // engine's leased pass over webhook sources still wrote no subscription to remove (probe, 15 s).
  "plugins.webhook.remove": "opensteer_plugin_resource_update",
};

/** The door's answer as the tool would have it: now runs, ask puts it to the person. */
function corresponds(tool: Outcome, door: Door): boolean {
  if (door.startsWith("invalid:")) return false;
  if (tool === "allowed") return door === "now";
  // Legacy tools concealed caller policy as well as unreachable targets.
  if (door === "forbidden")
    return (
      tool === "not_found" || tool === "refused:not_offered" || tool === "refused:access_denied"
    );
  if (tool === "not_found") return door === "not_found";
  // A tool this caller is not offered is not there for it: the door may also say not found.
  if (tool === "refused:not_offered") return door === "ask" || door === "not_found";
  // Where a tool refused or asked, the door asks: no command is refused for being an agent's.
  return door === "ask";
}

/**
 * The Home, its computer, the five callers and every scenario, set up once for the tests below;
 * each test runs one scenario for the five callers and holds it to the frozen record.
 */
async function setUpParity() {
  const database = await cloneTestDatabase("host");
  const close: (() => Promise<unknown>)[] = [];
  const closeAll = async () => {
    for (const step of close) await step().catch(() => undefined);
    await database.drop?.();
  };
  try {
    // Plugins build against the engine's fixture registry and install from its catalog.
    const { pluginFixtureFiles, pluginFixtureRegistry } = await pluginFixture();
    const registry = await pluginFixtureRegistry(undefined, pluginFixtureFiles(1));
    close.unshift(() => registry.close());
    // A sandbox's source is read from a folder in Agent home, over the hosting computer's files.
    const relay = new RunFileRelay();
    let homeFiles: HomeFilesTransport;
    const host = await startPrivateMachineHost(database.url, {
      logger: false,
      homeFilesTransport: {
        relay,
        requestHomeFile: (...args) => homeFiles.requestHomeFile(...args),
      },
      pluginCatalog: { url: `${registry.origin}/catalog` },
      pluginEngine: {
        npmRegistry: registry.origin,
        selfOrigin: { origin: "https://api.fixture.invalid", address: registry.address },
      },
    });
    close.unshift(() => host.close());
    homeFiles = createInProcessHomeFilesTransport({
      relay,
      runnerId: host.agentHome.computerId,
      agentHomePath: host.agentHome.path,
      helperBinary: testNativeFsHelperBinary,
    }).transport;
    const machine = await connectCallerMachine(host, {
      name: "Parity computer",
      token: host.hostingRunnerEnrollmentToken,
      modelSettings: true,
      // Its engine steers a running turn, so a waiting message can be steered into one.
      steers: true,
      browser: {
        runtimeId: "browser-runtime-integration",
        wireVersion: 2,
        cdpBoundary: 1,
        sharedControl: 1,
        tabRestoreVersion: 1,
        surfaceState: 1,
      },
    });
    close.unshift(() => machine.close());
    // Every answer below is from a connected computer: if the Host ends its connection, the run
    // says when and why rather than recording what a computer that is gone would answer.
    let current = "setup";
    const machineClosed: string[] = [];
    machine.primary.socket.on("close", (code: number, reason: Buffer) =>
      machineClosed.push(`${code} ${reason.toString()} during ${current}`),
    );
    // The Runs the test starts are accepted as it starts them; every other Run the Home sends this
    // computer (a reminder that fired, a message's) is refused before admission, so none is left
    // unanswered to end the connection.
    const starting = new Set<string>();
    // While a Run of the test delegates, the delegated task's Run is the test's too.
    let adopting = false;
    rejectRunsExcept(machine.primary, (threadId) => starting.has(threadId) || adopting);
    const accepted = async (threadId: ThreadId, key: string) => {
      starting.add(threadId);
      try {
        return await dispatchCallerRun(host, machine, { key, title: key, threadId });
      } finally {
        starting.delete(threadId);
      }
    };
    // Its browser, as the hot-path test runs one: tabs open for real. It renews its stream as a
    // Runner's does; unrenewed, the stream's two-minute lease ended before the last tab scenario
    // whenever the file ran past it, and that page open timed out.
    const browserRuntime = await startBrowserRuntime(host.hostPort, "unused-existing-main", {
      primary: machine.primary,
      agentReady: true,
      targetedStreaming: true,
      personalTabs: true,
      surfaceState: true,
      uniqueTabs: true,
      tabCommands: true,
      keepAlive: true,
    });
    close.unshift(() => browserRuntime.close());
    await until(
      "the fixture computer's browser to connect to the Host",
      async () => host.runtime.browser.available,
      30_000,
    );
    await host.runtime.browser.initialize();
    const owner = host.ownerId;
    // The fixture computer runs automation programs (tool contract version 5), as a released one does.
    await host.store.database
      .updateTable("runners")
      .set({
        capabilities: sql`(select jsonb_agg(distinct value) from jsonb_array_elements_text(capabilities || '["automation-script-v1"]'::jsonb))`,
      } as never)
      .where("id", "=", machine.runnerId)
      .execute();
    const task = async (title: string, accessMode: ThreadAccessMode = "full-access") => {
      return (
        await host.store.createThread({
          createdBy: host.ownerId,
          environmentId: machine.environmentId,
          harnessInstanceId: machine.harnessInstanceId,
          idempotencyKey: randomUUID(),
          modelSelection: ModelSelectionSchema.parse({
            modelId: "gpt-5.6-sol",
            options: { effort: "low" },
            providerId: "openai",
          }),
          title,
          accessMode,
        })
      ).thread.id;
    };
    const runIn = async (accessMode: ThreadAccessMode, key: string): Promise<CallerRun> =>
      accepted(await task(key, accessMode), key);
    const mcp = async (url: URL, bearer: string) => {
      const client = new Client({ name: "tool-parity", version: "1" });
      close.unshift(() => client.close());
      await client.connect(
        new StreamableHTTPClientTransport(url, {
          requestInit: { headers: { authorization: `Bearer ${bearer}` } },
        }) as unknown as Transport,
      );
      return client;
    };
    const runUrl = new URL(hostInternalRoutePaths.mcp, host.origin);
    const connectionUrl = new URL(mcpResourcePath, host.origin);
    const connections = new AgentConnectionStore(host.store.database);
    const connect = async (grant: AgentGrant) => {
      const record = await connections.create({
        userId: owner,
        label: "Parity agent",
        clientName: "Parity agent",
        accessMode: "full-access",
        resource: connectionUrl.href,
        expiresAt: new Date(Date.now() + 60 * 60_000),
        grant,
      });
      const token = `${connectionCredentialPrefix}${randomBytes(32).toString("base64url")}`;
      await connections.connect(record.id, { accessHash: credentialHash(token) });
      return { id: record.id, token, client: await mcp(connectionUrl, token) };
    };

    const [
      full,
      supervised,
      everything,
      covering,
      not,
      lineage,
      personsTask,
      otherFull,
      otherSupervised,
      deviceId,
      spareInstance,
    ] = await Promise.all([
      runIn("full-access", "parity-full"),
      runIn("approval-required", "parity-supervised"),
      connect({ scope: "everything" }),
      connect({ scope: "selected", tasks: true, resources: [] }),
      connect({ scope: "selected", tasks: false, resources: [] }),
      // The task each connection's work is in: its own lineage's.
      task("Covered task"),
      task("Person's task"),
      task("Another task"),
      task("Another task", "approval-required"),
      host.store.requireSelfDeviceId(machine.runnerId),
      // An engine that runs nothing: one in use is not turned off or reconfigured, by anyone.
      host.store.createHarnessInstance({
        config: {},
        driverKind: "codex" as never,
        environmentId: machine.environmentId,
        name: "Spare account",
        sourceId: "openai",
        stateKind: "isolated",
      }),
    ]);
    const [fullClient, supervisedClient] = await Promise.all([
      mcp(runUrl, full.toolsToken),
      mcp(runUrl, supervised.toolsToken),
      host.store.database
        .updateTable("threads")
        .set({ originConnectionId: covering.id })
        .where("id", "=", lineage)
        .execute(),
    ]);
    const callers: Record<
      Caller,
      { readonly key: string; readonly client: Client; readonly task: ThreadId }
    > = {
      "own-full": {
        key: `run:${full.runId}`,
        client: fullClient,
        task: full.threadId,
      },
      "own-supervised": {
        key: `run:${supervised.runId}`,
        client: supervisedClient,
        task: supervised.threadId,
      },
      everything: {
        key: `connection:${everything.id}`,
        client: everything.client,
        task: personsTask,
      },
      "selected-covering": {
        key: `connection:${covering.id}`,
        client: covering.client,
        task: lineage,
      },
      "selected-not": { key: `connection:${not.id}`, client: not.client, task: lineage },
    };
    const others: Record<Caller, ThreadId> = {
      "own-full": otherFull,
      "own-supervised": otherSupervised,
      everything: callers.everything.task,
      "selected-covering": lineage,
      "selected-not": lineage,
    };

    // A task with a Run in progress, per caller, where the person's messages wait their turn:
    // what the queue tools act on. The covered connection's is in its lineage. Built on first use
    // so set-up only starts the callers' own Runs.
    const busyTask = async (key: string, accessMode: ThreadAccessMode, origin?: string) => {
      const threadId = await task(key, accessMode);
      if (origin)
        await host.store.database
          .updateTable("threads")
          .set({ originConnectionId: origin })
          .where("id", "=", threadId)
          .execute();
      const run = await accepted(threadId, key);
      return { threadId, runId: run.runId, run };
    };
    const idleStopTargets = {} as Record<Caller, ThreadId>;
    const idleStopTarget = async (caller: Caller) => {
      const id = await task(
        "Idle task Stop",
        caller === "own-supervised" ? "approval-required" : "full-access",
      );
      if (caller.startsWith("selected-"))
        await host.store.database
          .updateTable("threads")
          .set({ originConnectionId: covering.id })
          .where("id", "=", id)
          .execute();
      idleStopTargets[caller] = id;
      return id;
    };
    let busy: Record<Caller, { readonly threadId: ThreadId; readonly runId: string }> | undefined;
    let busyPromise: Promise<
      Record<Caller, { readonly threadId: ThreadId; readonly runId: string }>
    > | null = null;
    const ensureBusy = () =>
      (busyPromise ??= Promise.all([
        busyTask("parity-busy", "full-access"),
        busyTask("parity-busy-supervised", "approval-required"),
        busyTask("parity-busy-lineage", "full-access", covering.id),
      ]).then(
        ([busyFull, busySupervised, busyLineage]) =>
          (busy = {
            "own-full": busyFull,
            "own-supervised": busySupervised,
            everything: busyFull,
            "selected-covering": busyLineage,
            "selected-not": busyLineage,
          }),
      ));

    /** The person's own command, as the apps send it. */
    const asPerson = (command: Record<string, unknown>) =>
      testRpcData(
        host.origin,
        "commands.dispatch",
        { idempotencyKey: randomUUID(), ...command } as never,
        { headers: host.ownerHeaders },
      );
    /** The person's message, waiting behind the busy task's Run. */
    const waiting = async (caller: Caller, text: string) => {
      const busyCaller = (await ensureBusy())[caller];
      const sent = (await asPerson({
        type: "thread.sendMessage",
        threadId: busyCaller.threadId,
        content: [{ type: "text", text }],
        delivery: "queue",
      })) as { message: { id: string }; run: unknown };
      return sent.message.id;
    };
    /** A Run each caller may stop, fresh for each: never the caller's own. */
    const stoppable = {} as Record<Caller, Awaited<ReturnType<typeof busyTask>>>;
    let stoppableCount = 0;
    const stoppableRun = async (caller: Caller) =>
      (stoppable[caller] = await busyTask(
        `parity-stoppable-${(stoppableCount += 1)}`,
        caller === "own-supervised" ? "approval-required" : "full-access",
        caller.startsWith("selected-") ? covering.id : undefined,
      ));
    /** An ordinary question a fresh Run in each caller's reach asks, and the revision it is at. */
    const question = {} as Record<Caller, { requestId: string; expectedRevision: string }>;
    const asked = async (caller: Caller) => {
      const { run } = await stoppableRun(caller);
      const requestId = await run.openLiveRequest("harness.input");
      const row = await host.store.database
        .selectFrom("requests")
        .select("revision")
        .where("id", "=", requestId as never)
        .executeTakeFirstOrThrow();
      return (question[caller] = { requestId, expectedRevision: String(row.revision) });
    };
    /**
     * A subagent at work under a Run, one per caller: the caller's own Run's for your own agents
     * (only a Run's agent stops its subagents), the busy Run in reach for a connection.
     */
    const subagents = {} as Record<Caller, { nodeId: string; runId: string; threadId: ThreadId }>;
    const subagent = async (caller: Caller) => {
      const under = caller.startsWith("own-")
        ? {
            runId: caller === "own-full" ? full.runId : supervised.runId,
            threadId: callers[caller].task,
          }
        : (await ensureBusy())[caller];
      const attempt = await host.store.database
        .selectFrom("runAttempts")
        .select("id")
        .where("runId", "=", under.runId as never)
        .where("status", "=", "current")
        .executeTakeFirstOrThrow();
      const nodeId = createId("executionNode");
      await host.store.database
        .insertInto("executionNodes")
        .values({
          id: nodeId,
          attemptId: attempt.id,
          runId: under.runId as never,
          status: "running",
          kind: "subagent",
          effort: null,
          phaseIndex: null,
          phases: sql`'[]'::jsonb`,
          title: `Parity subagent ${caller}`,
          startedAt: new Date(),
          endedAt: null,
          nativeRef: `native:${nodeId}`,
          originCallId: null,
          parentNodeId: null,
          prompt: null,
          result: null,
          sessionRef: null,
          model: null,
          stopSupported: true,
        })
        .execute();
      return (subagents[caller] = { nodeId, runId: under.runId, threadId: under.threadId });
    };
    /**
     * A delegation at work, one per caller, made by the Full agent's Run (a delegation is a Run's;
     * a connection is not offered the cancel tool today), with its task's Run accepted.
     */
    const delegations = {} as Record<Caller, string>;
    const delegation = async (caller: Caller) => {
      adopting = true;
      const executed = waitForExecute(machine.primary.socket);
      executed.catch(() => undefined);
      try {
        const made = (await callers["own-full"].client.callTool({
          name: "opensteer_task_delegate",
          arguments: { message: `Parity delegated work for ${caller}` },
        })) as { structuredContent?: { delegationId?: string | null } };
        await acceptCallerRun(host, machine, await executed);
        return (delegations[caller] = made.structuredContent!.delegationId!);
      } finally {
        adopting = false;
      }
    };
    /** A page app the Full agent published, fresh for each caller: what sharing acts on. */
    const pages = {} as Record<Caller, string>;
    const page = async (caller: Caller) => {
      const computer = await ensureAppsComputer();
      const id = `app_${randomUUID()}` as never;
      const now = new Date();
      await host.store.database.transaction().execute(async (tx) => {
        await tx
          .insertInto("plugins")
          .values({
            id,
            source: { kind: "app", computerId: computer.runnerId },
            namespace: null,
            description: null,
            originConnectionId: null,
            activeVersion: 1,
            activeVersionBase: null,
            ownerId: owner,
            threadId: null,
            runId: null,
            name: `Parity page ${caller}`,
            createdAt: now,
            updatedAt: now,
            creationKey: id,
            latestVersion: 1,
          })
          .execute();
        await tx
          .insertInto("pluginVersions")
          .values({
            pluginId: id,
            version: 1,
            sandbox: null,
            pages: { sha256: "a".repeat(64), sizeBytes: 10 },
            pageSource: "pages",
            packageDigest: null,
            packageFormat: null,
            packageManifest: null,
            publishCallerKey: null,
            server: null,
            createdByRun: full.runId as never,
            publishKey: id,
            createdAt: now,
          })
          .execute();
      });
      return (pages[caller] = id);
    };
    /**
     * A Supervised Run's call that opens a Request is held for the person's answer (45 s), past
     * this file's bound. Between turns (its background phase) the Request is handed back at once,
     * as it is to any Run not in its turn, so the ask itself is what is recorded.
     */
    const askAtOnce = async () => {
      await host.store.database
        .updateTable("runs")
        .set({ phase: "background" })
        .where("id", "=", supervised.runId as never)
        .execute();
    };
    /** Its turn back, and the asks the scenario opened declined by the person. */
    /** The person's copy of the featured plugin's schedule, once they turn it on. */
    let tickCopy = "";
    const settleAsks = async (commandType = "plugins.share.%") => {
      await host.store.database
        .updateTable("runs")
        .set({ phase: "turn" })
        .where("id", "=", supervised.runId as never)
        .execute();
      const asks = await host.store.database
        .selectFrom("requests")
        .select("id")
        .where("status", "=", "pending")
        .where(sql<string>`command->>'type'`, "like", commandType)
        .execute();
      for (const { id } of asks)
        await asPerson({
          type: "request.respond",
          requestId: id,
          expectedRevision: (await host.store.requests.revision(id))!,
          response: { kind: "form", answers: { decision: ["decline"] } },
        });
    };
    /**
     * Plugins the person installed: one with a schedule and a long workflow, one with two
     * versions, and one per caller to remove. The person acts through the Home's plugin service.
     */
    const plugins = host.runtime.plugins;
    const personally = { caller: "personal", mode: "automatic" } as never;
    const featureFiles = (revision: number) => [
      ...pluginFixtureFiles(revision).filter((file) => file.path !== "index.ts"),
      {
        path: "index.ts",
        content: `
import { defineApp, object, string, mutation, router, userInterval, workflow } from "apps";
const tick = mutation({ input: object({ source: string() }) }, async (_ctx, { source }) => source + ${revision});
export default defineApp({}, { tools: router({ tick }),
  schedules: { tick: userInterval({ minutes: 1 }, tick, { source: "schedule" }) },
  workflows: { hold: workflow({ input: object({}) }, async ctx => { await ctx.step.sleep("hold", "1 hour"); return "done"; }) } });`,
      },
    ];
    const versionNumbers = new Map<string, number>();
    const installed = async (name: string, revision = 1, plugin?: string) => {
      const published = await publishSandbox(host, {
        name,
        folder: `parity-${randomUUID()}`,
        files: featureFiles(revision),
        ...(plugin ? { pluginId: plugin } : {}),
      });
      // The engine names a version by its deployment; an agent names it by its number.
      versionNumbers.set(published.deploymentId, published.version);
      return { pluginId: published.pluginId, versionId: published.deploymentId };
    };
    type InstalledPlugin = { pluginId: string; versionId: string };
    let featured: InstalledPlugin | undefined;
    let featuredPromise: Promise<InstalledPlugin> | null = null;
    const ensureFeatured = () =>
      (featuredPromise ??= installed("Parity features").then((built) => (featured = built)));
    let versioned: { first: InstalledPlugin; second: InstalledPlugin } | undefined;
    let versionedPromise: Promise<{ first: InstalledPlugin; second: InstalledPlugin }> | null =
      null;
    const ensureVersioned = () =>
      (versionedPromise ??= (async () => {
        const first = await installed("Parity versions", 1);
        const second = await installed("Parity versions", 2, first.pluginId);
        return (versioned = { first, second });
      })());
    const removable = {} as Record<Caller, string>;
    const workflowRuns = {} as Record<Caller, string>;
    const personStarts = async (caller: Caller) => {
      const built = await ensureFeatured();
      const started = (await plugins.resourcesUpdate(
        {
          pluginId: built.pluginId,
          change: {
            action: "workflow.start",
            workflow: "hold",
            input: {},
            key: `person-${caller}`,
          },
        } as never,
        personally,
      )) as { id: string };
      return (workflowRuns[caller] = started.id);
    };
    /** The messages each caller's queue scenario acts on, made as its arguments are. */
    const queued = {} as Record<Caller, { first: string; second?: string }>;
    const callerNames = Object.keys(callers) as Caller[];
    // What removing acts on is one thing per caller: a computer, a session on it and a profile.
    // Other computers connect only with remote access on. Each group is built on first use so
    // set-up does not enroll extra computers or build plugins before the scenarios begin.
    const each = async <T>(make: (caller: Caller) => Promise<T>) => {
      const made = {} as Record<Caller, T>;
      await Promise.all(
        callerNames.map(async (caller) => {
          made[caller] = await make(caller);
        }),
      );
      return made;
    };
    let remoteAccessPromise: Promise<unknown> | null = null;
    const ensureRemoteAccess = () =>
      (remoteAccessPromise ??= configurePersonalRemoteAccess(host, {
        schemaVersion: 1,
        mode: "private",
        routeOrigin: "https://personal.tool-parity.test",
      }));
    let targets: Record<Caller, { deviceId: string; sessionId: ShellSessionId }> | undefined;
    let targetsPromise: Promise<
      Record<Caller, { deviceId: string; sessionId: ShellSessionId }>
    > | null = null;
    const ensureTargets = () =>
      (targetsPromise ??= (async () => {
        await ensureRemoteAccess();
        return (targets = await each(async (caller) => {
          const name = `Parity target ${caller}`;
          const target = await connectTargetMachine(host, {
            name,
            token: await enrollmentToken(host, {
              allowedModules: ["shell"],
              idempotencyKey: `parity-target-${caller}`,
              name,
            }),
          });
          close.unshift(() => target.close());
          const sessionId = `shs_${randomUUID()}` as ShellSessionId;
          await host.store.reserveShellSession({
            callerMachineName: "Parity computer",
            callerRunnerId: machine.runnerId,
            policyRevision: 1,
            requestedBy: owner,
            runId: full.runId,
            runnerId: target.runnerId,
            sessionId,
            startedAt: new Date(),
            threadId: full.threadId,
            threadTitle: "parity-full",
          });
          return {
            deviceId: await host.store.requireSelfDeviceId(target.runnerId),
            sessionId,
          };
        }));
      })());
    // The computer the apps below were published on, now offline: stopping or deleting an app
    // asks nothing of it, so what is recorded is who may, not a computer's answer.
    let appsComputerPromise: Promise<Awaited<ReturnType<typeof connectTargetMachine>>> | null =
      null;
    const ensureAppsComputer = () =>
      (appsComputerPromise ??= (async () => {
        await ensureRemoteAccess();
        const computer = await connectTargetMachine(host, {
          name: "Parity apps computer",
          token: await enrollmentToken(host, {
            allowedModules: ["shell"],
            idempotencyKey: "parity-apps-computer",
            name: "Parity apps computer",
          }),
        });
        close.unshift(() => computer.close());
        await computer.disconnect();
        return computer;
      })());
    let profiles:
      Record<Caller, Awaited<ReturnType<typeof host.store.createBrowserProfile>>> | undefined;
    let profilesPromise: Promise<
      Record<Caller, Awaited<ReturnType<typeof host.store.createBrowserProfile>>>
    > | null = null;
    const ensureProfiles = () =>
      (profilesPromise ??= each((caller) =>
        host.store.createBrowserProfile({
          name: `Parity profile ${caller}`,
          ownerId: owner,
          homeRunnerId: machine.runnerId,
          idempotencyKey: `parity-profile-${caller}`,
        }),
      ).then((made) => (profiles = made)));
    /** A tab the person opened, one per caller: what the tab tools act on that is not theirs. */
    const personTabs = {} as Record<Caller, string>;
    const personTab = async (caller: Caller, guest = false) => {
      // Exercise the Everything grant on a person's saved page. A private Guest
      // page is outside every connection's grant, tested separately below.
      if (caller === "everything" && !guest) {
        const tabId = createId("tab");
        await asPerson({
          type: "tab.registerLocal",
          tabId,
          runnerId: machine.runnerId,
          profileId: (await ensureProfiles())[caller].id,
          title: "Saved page",
          url: "about:blank",
        });
        return (personTabs[caller] = tabId);
      }
      const opened = (await asPerson({
        type: "tab.open",
        target: { kind: "page", guest: true, url: "about:blank" },
      })) as { tab: { tabId: string } };
      return (personTabs[caller] = opened.tab.tabId);
    };
    /** A tab group the person made, one per caller: what tab_group_update acts on. */
    const personGroups = {} as Record<Caller, string>;
    const personGroup = async (caller: Caller, guest = false) => {
      const organized = (await asPerson({
        type: "tab.organize",
        tabIds: [await personTab(caller, guest)],
        group: { name: `Person ${caller}`, color: "green" },
      })) as { tabs: { tabId: string; groupId?: string | null }[] };
      const grouped = organized.tabs.find((tab) => tab.tabId === personTabs[caller]);
      return (personGroups[caller] = grouped!.groupId!);
    };
    const harness = {
      environmentId: machine.environmentId,
      harnessInstanceId: machine.harnessInstanceId,
    };
    const spare = { environmentId: machine.environmentId, harnessInstanceId: spareInstance.id };
    // Its catalog lists the model whose limits are set, as a refreshed one would; recorded again
    // before that scenario, since a Runner's new descriptor (its browser) re-reads engines.
    const catalogued = async () => {
      const ready = testReadyHarnessCatalog(spareInstance.id);
      const current = (await host.store.getHarnessInstance(spareInstance.id))!;
      await host.store.recordHarnessCatalogs({
        environmentId: machine.environmentId,
        catalogs: [
          {
            ...ready,
            driverKind: "codex" as never,
            models: ready.models.map((model) => ({ ...model, modelId: "gpt-5.6-sol" as never })),
          },
        ],
        expectedRevisions: new Map([[spareInstance.id, current.runtimeRevision]]),
      });
    };
    await catalogued();
    const modelChoice = {
      modelId: "gpt-5.6-sol",
      options: { effort: "low" },
      providerId: "openai",
    };

    /** One command an agent can send today, the tool that sends it, and the command it is. */
    interface Scenario {
      readonly name: string;
      readonly tool: string;
      readonly args: (caller: Caller) => Promise<Record<string, unknown>> | Record<string, unknown>;
      /** None for a read: the tool's answer is recorded for opensteer_state to be held to. */
      readonly command?: (caller: Caller) => Record<string, unknown>;
      /** The person puts things back before each caller, so each acts on the same state. */
      readonly before?: () => Promise<unknown>;
      readonly after?: () => Promise<unknown>;
      /**
       * Its input has a kind only your own agents send (the table's ownAgentsOnly): under a
       * connection's grant the door reads it like any kind the schema does not know.
       */
      readonly unknownToConnections?: true;
    }
    const scenarios: Scenario[] = [
      {
        name: "thread.execution.update",
        tool: "opensteer_task_configure",
        // First: the other task has no Run yet, so the change is all this scenario observes.
        args: (c) => ({
          taskId: others[c],
          aiAccountId: machine.harnessInstanceId,
          modelSelection: modelChoice,
        }),
        command: (c) => ({
          type: "thread.execution.update",
          threadId: others[c],
          harnessInstanceId: machine.harnessInstanceId,
          modelSelection: modelChoice,
        }),
      },
      {
        name: "thread.input.cancel",
        tool: "opensteer_task_queue",
        args: async (c) => {
          const busyCaller = (await ensureBusy())[c];
          queued[c] = { first: await waiting(c, `Cancel me ${c}`) };
          return { taskId: busyCaller.threadId, action: "cancel", messageId: queued[c].first };
        },
        command: (c) => ({
          type: "thread.input.cancel",
          threadId: busy?.[c].threadId,
          messageId: queued[c]?.first,
        }),
      },
      {
        name: "thread.input.move",
        tool: "opensteer_task_queue",
        args: async (c) => {
          const busyCaller = (await ensureBusy())[c];
          queued[c] = {
            first: await waiting(c, `Waiting first ${c}`),
            second: await waiting(c, `Moved ahead ${c}`),
          };
          return {
            taskId: busyCaller.threadId,
            action: "move",
            messageId: queued[c].second,
            beforeMessageId: queued[c].first,
          };
        },
        command: (c) => ({
          type: "thread.input.move",
          threadId: busy?.[c].threadId,
          messageId: queued[c]?.second,
          beforeMessageId: queued[c]?.first,
        }),
      },
      {
        name: "thread.input.steer",
        tool: "opensteer_task_queue",
        args: async (c) => {
          const busyCaller = (await ensureBusy())[c];
          queued[c] = { first: await waiting(c, `Steer with me ${c}`) };
          return {
            taskId: busyCaller.threadId,
            action: "steer",
            messageId: queued[c].first,
            expectedRunId: busyCaller.runId,
          };
        },
        command: (c) => ({
          type: "thread.input.steer",
          threadId: busy?.[c].threadId,
          messageId: queued[c]?.first,
          expectedRunId: busy?.[c].runId,
        }),
      },
      {
        name: "thread.inputQueue.resume",
        tool: "opensteer_task_resume",
        // The person paused the other task's queue (as stopping its Run does); nothing waits in
        // it, so resuming releases nothing.
        before: async () => {
          for (const threadId of new Set(Object.values(others)))
            await host.store.database
              .updateTable("threads")
              .set({ inputQueuePaused: true, inputQueuePausedBy: owner })
              .where("id", "=", threadId)
              .execute();
        },
        after: async () => {
          await host.store.database
            .updateTable("threads")
            .set({ inputQueuePaused: false, inputQueuePausedBy: null })
            .where("id", "in", [...new Set(Object.values(others))])
            .execute();
        },
        args: (c) => ({ taskId: others[c] }),
        command: (c) => ({ type: "thread.inputQueue.resume", threadId: others[c] }),
      },
      {
        name: "run.interrupt",
        tool: "opensteer_task_interrupt",
        args: async (c) => {
          const { threadId } = await stoppableRun(c);
          await host.store.database
            .updateTable("threads")
            .set({ purpose: "voice" })
            .where("id", "=", threadId)
            .execute();
          return { taskId: threadId };
        },
        command: (c) => ({
          type: "run.interrupt",
          threadId: stoppable[c]?.threadId,
          runId: stoppable[c]?.runId,
        }),
      },
      {
        name: "thread.stop",
        tool: "opensteer_task_interrupt",
        args: async (c) => ({ taskId: await idleStopTarget(c) }),
        command: (c) => ({ type: "thread.stop", threadId: idleStopTargets[c] }),
      },
      {
        name: "request.respond",
        tool: "opensteer_request_answer",
        args: async (c) => {
          const { requestId, expectedRevision } = await asked(c);
          return { requestId, expectedRevision, response: { kind: "choice", optionId: "allow" } };
        },
        command: (c) => ({
          type: "request.respond",
          requestId: question[c]?.requestId,
          expectedRevision: question[c]?.expectedRevision,
          response: { kind: "choice", optionId: "allow" },
        }),
      },
      {
        name: "node.stop",
        tool: "opensteer_subagent_stop",
        args: async (c) => ({ subagentId: (await subagent(c)).nodeId }),
        command: (c) => ({
          type: "node.stop",
          nodeId: subagents[c]?.nodeId,
          threadId: subagents[c]?.threadId,
          runId: subagents[c]?.runId,
        }),
      },
      {
        name: "assignment.cancel",
        tool: "opensteer_delegation_cancel",
        args: async (c) => ({ delegationId: await delegation(c) }),
        command: (c) => ({ type: "assignment.cancel", assignmentId: delegations[c] }),
      },
      {
        name: "plugins.install",
        tool: "opensteer_plugin_install",
        args: () => ({ source: { kind: "catalog", catalogId: "fixture" } }),
        command: () => ({
          type: "plugins.install",
          source: { kind: "catalog", catalogId: "fixture" },
        }),
      },
      {
        name: "plugins.version.activate",
        tool: "opensteer_plugin_activate",
        // The person puts the second version back, so each caller's activation is a change.
        before: async () => {
          const { second } = await ensureVersioned();
          return testRpcData(
            host.origin,
            "commands.dispatch",
            {
              type: "plugins.version.activate",
              idempotencyKey: randomUUID(),
              pluginId: second.pluginId,
              version: 2,
            },
            { headers: host.ownerHeaders },
          );
        },
        // An agent names the version by its number: the first install is version 1.
        args: async () => ({ pluginId: (await ensureVersioned()).first.pluginId, version: 1 }),
        command: () => ({
          type: "plugins.version.activate",
          pluginId: versioned?.first.pluginId,
          version: 1,
        }),
      },
      {
        name: "plugins.remove",
        tool: "opensteer_plugin_remove",
        args: async (c) => ({
          pluginId: (removable[c] = (await installed(`Parity removable ${c}`)).pluginId),
        }),
        command: (c) => ({ type: "plugins.remove", pluginId: removable[c] }),
      },
      {
        name: "plugins.schedule.configure",
        tool: "opensteer_plugin_resource_update",
        before: async () => {
          await ensureFeatured();
          await askAtOnce();
        },
        after: async () => {
          await settleAsks("plugins.schedule.configure");
          await asPerson({
            type: "plugins.schedule.configure",
            pluginId: (await ensureFeatured()).pluginId,
            schedule: "tick",
            enabled: false,
          });
        },
        args: async () => ({
          pluginId: (await ensureFeatured()).pluginId,
          change: { action: "schedule.configure", schedule: "tick", enabled: true },
        }),
        command: () => ({
          type: "plugins.schedule.configure",
          pluginId: featured?.pluginId,
          schedule: "tick",
          enabled: true,
        }),
      },
      {
        name: "plugins.schedule.run",
        tool: "opensteer_plugin_resource_update",
        // A schedule runs once now only while the person has it on: its copy is what runs.
        before: async () => {
          const built = await ensureFeatured();
          await asPerson({
            type: "plugins.schedule.configure",
            pluginId: built.pluginId,
            schedule: "tick",
            enabled: true,
          });
          const detail = (await testRpcData(
            host.origin,
            "plugins.get",
            { pluginId: built.pluginId } as never,
            { headers: host.ownerHeaders },
          )) as { schedules: readonly { name: string; settings: { id: string } | null }[] };
          tickCopy = detail.schedules.find(({ name }) => name === "tick")!.settings!.id;
        },
        // Asked below Full access: the person declines, so the Run's asks do not pile up.
        after: async () => {
          await settleAsks("plugins.schedule.run");
          await asPerson({
            type: "plugins.schedule.configure",
            pluginId: (await ensureFeatured()).pluginId,
            schedule: "tick",
            enabled: false,
          });
        },
        args: async () => ({
          pluginId: (await ensureFeatured()).pluginId,
          change: { action: "schedule.run", schedule: "tick", scheduleId: tickCopy },
        }),
        command: () => ({
          type: "plugins.schedule.run",
          pluginId: featured?.pluginId,
          schedule: "tick",
          scheduleId: tickCopy,
        }),
      },
      {
        name: "plugins.workflow.start",
        // Asked below Full access: the person declines, so the Run's asks do not pile up.
        after: () => settleAsks("plugins.workflow.%"),
        tool: "opensteer_plugin_resource_update",
        args: async (c) => ({
          pluginId: (await ensureFeatured()).pluginId,
          change: { action: "workflow.start", workflow: "hold", input: {}, key: `parity-${c}` },
        }),
        command: () => ({
          type: "plugins.workflow.start",
          pluginId: featured?.pluginId,
          workflow: "hold",
          input: {},
        }),
      },
      {
        name: "plugins.workflow.stop",
        // Asked below Full access: the person declines, so the Run's asks do not pile up.
        after: () => settleAsks("plugins.workflow.%"),
        tool: "opensteer_plugin_resource_update",
        args: async (c) => ({
          pluginId: (await ensureFeatured()).pluginId,
          change: { action: "workflow.stop", runId: await personStarts(c) },
        }),
        command: (c) => ({
          type: "plugins.workflow.stop",
          pluginId: featured?.pluginId,
          runId: workflowRuns[c],
        }),
      },
      {
        name: "thread.rename",
        tool: "opensteer_task_update",
        args: (c) => ({ taskId: callers[c].task, title: "Renamed by parity" }),
        command: (c) => ({
          type: "thread.rename",
          threadId: callers[c].task,
          title: "Renamed by parity",
        }),
      },
      {
        name: "thread.sendMessage",
        tool: "opensteer_task_send",
        // Another task: an agent does not message its own active task.
        args: (c) => ({ taskId: others[c], message: "A note", delivery: "queue" }),
        command: (c) => ({
          type: "thread.sendMessage",
          threadId: others[c],
          content: [{ type: "text", text: "A note" }],
          delivery: "queue",
        }),
      },
      {
        name: "thread.start",
        tool: "opensteer_task_create",
        args: () => ({
          mode: "async",
          timeoutMs: 1_000,
          message: "Start this",
          title: "Parity child",
        }),
        // A task a tool creates stands alone, in the caller's engine and its mode.
        command: (c) => ({
          type: "thread.start",
          content: [{ type: "text", text: "Start this" }],
          environmentId: machine.environmentId,
          execution: {
            harnessInstanceId: machine.harnessInstanceId,
            modelSelection: {
              modelId: "gpt-5.6-sol",
              options: { effort: "low" },
              providerId: "openai",
            },
            accessMode: c === "own-supervised" ? "approval-required" : "full-access",
          },
          title: "Parity child",
        }),
      },
      {
        name: "execution.preferences.remember (lower)",
        tool: "opensteer_defaults_update",
        args: () => ({ accessMode: "approval-required" }),
        command: () => ({
          type: "execution.preferences.remember",
          accessMode: "approval-required",
        }),
      },
      {
        name: "harness.rename",
        tool: "opensteer_ai_account_update",
        args: () => ({
          aiAccountId: machine.harnessInstanceId,
          action: "rename",
          name: "Parity account",
        }),
        command: () => ({
          type: "harness.rename",
          environmentId: machine.environmentId,
          harnessInstanceId: machine.harnessInstanceId,
          name: "Parity account",
        }),
      },
      {
        name: "machine.rename",
        tool: "computer_update",
        args: () => ({ computerId: deviceId, name: "Parity computer" }),
        command: () => ({ type: "machine.rename", machineId: deviceId, name: "Parity computer" }),
      },
      {
        name: "trigger.create",
        tool: "opensteer_automation_create",
        args: (c) => ({
          taskId: callers[c].task,
          name: "Parity reminder",
          script: {
            text: "console.log('ok')",
          },
          source: { kind: "schedule", cron: "0 9 * * *", timezone: "UTC" },
        }),
        command: (c) => ({
          type: "trigger.create",
          input: {
            anchorThreadId: callers[c].task,
            name: "Parity reminder",
            script: {
              interpreter: null,
              text: "console.log('ok')",
            },
            source: {
              kind: "schedule",
              schedule: { kind: "cron", expression: "0 9 * * *", timezone: "UTC" },
            },
          },
        }),
      },
      {
        name: "thread.done.set",
        tool: "opensteer_task_update",
        // An agent's own Done is refused while an automation still runs in its task.
        args: async (c) => {
          await host.store.database
            .updateTable("triggers")
            .set({ status: "paused" })
            .where("anchorThreadId", "=", callers[c].task)
            .where("status", "=", "active")
            .execute();
          return { taskId: callers[c].task, done: true };
        },
        command: (c) => ({ type: "thread.done.set", threadId: callers[c].task, done: true }),
      },
    ];

    /** An automation the person made on a task: what each caller's automation tools act on. */
    const automation = async (threadId: ThreadId) => {
      const created = await testRpcData(
        host.origin,
        "commands.dispatch",
        {
          type: "trigger.create",
          idempotencyKey: randomUUID(),
          input: {
            anchorThreadId: threadId,
            name: "Person's reminder",
            script: {
              interpreter: null,
              text: "console.log('ok')",
            },
            source: {
              kind: "schedule",
              schedule: { kind: "cron", expression: "0 9 * * *", timezone: "UTC" },
            },
          },
        } as never,
        { headers: host.ownerHeaders },
      );
      const trigger = (created as { trigger: { id: string; currentRevisionId: string } }).trigger;
      return { id: trigger.id, revision: trigger.currentRevisionId };
    };
    const automations = {} as Record<string, Record<Caller, { id: string; revision: string }>>;
    const automationFor = async (scenario: string, caller: Caller) => {
      automations[scenario] ??= {} as Record<Caller, { id: string; revision: string }>;
      return (automations[scenario][caller] ??= await automation(callers[caller].task));
    };
    const control = (
      name: string,
      action: string,
      type: string,
      extra: Record<string, unknown> = {},
    ): Scenario => ({
      name,
      tool: "opensteer_automation_control",
      args: async (c) => ({ automationId: (await automationFor(name, c)).id, action }),
      command: (c) => ({ type, triggerId: automations[name]?.[c]?.id ?? "trg_missing", ...extra }),
    });
    scenarios.push(
      {
        name: "trigger.update (name)",
        tool: "opensteer_automation_update",
        args: async (c) => {
          const made = await automationFor("trigger.update (name)", c);
          return {
            automationId: made.id,
            expectedRevisionId: made.revision,
            name: "Renamed reminder",
          };
        },
        command: (c) => ({
          type: "trigger.update",
          triggerId: automations["trigger.update (name)"]?.[c]?.id,
          input: {
            expectedRevisionId: automations["trigger.update (name)"]?.[c]?.revision,
            name: "Renamed reminder",
          },
        }),
      },
      {
        name: "trigger.update (script)",
        tool: "opensteer_automation_update",
        args: async (c) => {
          const made = await automationFor("trigger.update (script)", c);
          return {
            automationId: made.id,
            expectedRevisionId: made.revision,
            script: {
              text: "console.log(1)",
            },
          };
        },
        command: (c) => ({
          type: "trigger.update",
          triggerId: automations["trigger.update (script)"]?.[c]?.id,
          input: {
            expectedRevisionId: automations["trigger.update (script)"]?.[c]?.revision,
            script: {
              interpreter: null,
              text: "console.log(1)",
            },
          },
        }),
      },
      control("trigger.status.set (pause)", "pause", "trigger.status.set", { status: "paused" }),
      control("trigger.status.set (archive)", "archive", "trigger.status.set", {
        status: "archived",
      }),
      {
        ...control("trigger.reschedule", "reschedule", "trigger.reschedule", {
          nextFireAt: "2040-01-02T08:30:00.000Z",
        }),
        args: async (c) => ({
          automationId: (await automationFor("trigger.reschedule", c)).id,
          action: "reschedule",
          nextFireAt: "2040-01-02T08:30:00.000Z",
        }),
      },
      control("trigger.run", "run_now", "trigger.run"),
      control("trigger.cancel", "cancel_pending", "trigger.cancel"),
    );

    // Everything the administration tools A5 removes can do, while they still exist.
    const lowered = () =>
      asPerson({ type: "execution.preferences.remember", accessMode: "approval-required" });
    const enabled = (on: boolean) => () =>
      asPerson({ type: "harness.enabled.set", ...spare, enabled: on });
    scenarios.push(
      // Before the switch scenarios: turning an engine off and on again re-reads what it offers.
      {
        name: "harness.model.configure",
        tool: "opensteer_ai_account_update",
        // The person sets the same limits first, so the agent's call changes nothing new.
        before: async () => {
          // Model settings come from the connected computer's own descriptor (its OpenAI source
          // offers them), and the model from the engine's catalog, written again on each attempt.
          // A refusal while the computer is still connected is retried; once it is gone, the wait
          // says so at once.
          await until(
            "the spare engine to offer gpt-5.6-sol again, so the person's same limits apply",
            async () => {
              if (machineClosed.length)
                throw new Error(
                  `the fixture computer's connection closed: ${machineClosed.join("; ")}`,
                );
              return catalogued()
                .then(() =>
                  asPerson({
                    type: "harness.model.configure",
                    ...spare,
                    nativeModelId: "gpt-5.6-sol",
                    settings: { contextWindow: 100_000 },
                  }),
                )
                .then(() => true);
            },
            30_000,
          );
        },
        args: () => ({
          aiAccountId: spare.harnessInstanceId,
          action: "set_model_limits",
          modelLimits: { modelId: "gpt-5.6-sol", limits: { contextWindow: 100_000 } },
        }),
        command: () => ({
          type: "harness.model.configure",
          ...spare,
          nativeModelId: "gpt-5.6-sol",
          settings: { contextWindow: 100_000 },
        }),
      },
      {
        name: "harness.enabled.set (disable)",
        tool: "opensteer_ai_account_update",
        before: enabled(true),
        after: enabled(true),
        args: () => ({ aiAccountId: spare.harnessInstanceId, action: "disable" }),
        command: () => ({ type: "harness.enabled.set", ...spare, enabled: false }),
      },
      {
        name: "harness.enabled.set (enable)",
        tool: "opensteer_ai_account_update",
        before: enabled(false),
        after: enabled(true),
        args: () => ({ aiAccountId: spare.harnessInstanceId, action: "enable" }),
        command: () => ({ type: "harness.enabled.set", ...spare, enabled: true }),
      },
      {
        name: "harness.default.set",
        tool: "opensteer_ai_account_update",
        args: () => ({ aiAccountId: machine.harnessInstanceId, action: "set_default" }),
        command: () => ({ type: "harness.default.set", ...harness }),
      },
      {
        name: "execution.preferences.remember (raise)",
        tool: "opensteer_defaults_update",
        before: lowered,
        after: lowered,
        args: () => ({ accessMode: "full-access" }),
        command: () => ({ type: "execution.preferences.remember", accessMode: "full-access" }),
      },
      {
        name: "execution.preferences.remember (selection)",
        tool: "opensteer_defaults_update",
        before: lowered,
        args: () => ({
          selection: { aiAccountId: machine.harnessInstanceId, model: modelChoice },
        }),
        command: () => ({
          type: "execution.preferences.remember",
          selection: { ...harness, modelSelection: modelChoice },
        }),
      },
      { name: "defaults (read)", tool: "opensteer_defaults_read", args: () => ({}) },
      {
        name: "machine.access.session.stop",
        tool: "computer_remove",
        args: async (c) => ({ target: "session", sessionId: (await ensureTargets())[c].sessionId }),
        command: (c) => ({
          type: "machine.access.session.stop",
          sessionId: targets?.[c].sessionId,
        }),
      },
      {
        name: "machine.revoke",
        tool: "computer_remove",
        args: async (c) => ({
          target: "computer",
          computerId: (await ensureTargets())[c].deviceId,
        }),
        command: (c) => ({ type: "machine.revoke", machineId: targets?.[c].deviceId }),
      },
      {
        name: "browser.profile.rename",
        tool: "browser_profile_update",
        args: async (c) => ({
          profileId: (await ensureProfiles())[c].id,
          name: "Renamed profile",
        }),
        command: (c) => ({
          type: "browser.profile.rename",
          profileId: profiles?.[c].id,
          name: "Renamed profile",
        }),
      },
      {
        name: "browser.history.remove",
        tool: "browser_profile_remove",
        args: async (c) => ({
          target: "history_url",
          profileId: (await ensureProfiles())[c].id,
          url: "https://parity.example/",
        }),
        command: (c) => ({
          type: "browser.history.remove",
          profileId: profiles?.[c].id,
          url: "https://parity.example/",
        }),
      },
      {
        name: "browser.history.clear",
        tool: "browser_profile_remove",
        args: async (c) => ({ target: "history", profileId: (await ensureProfiles())[c].id }),
        command: (c) => ({ type: "browser.history.clear", profileId: profiles?.[c].id }),
      },
      {
        name: "browser.site.remove",
        tool: "browser_profile_remove",
        args: () => ({ target: "site", site: "https://parity.example" }),
        command: () => ({ type: "browser.site.remove", site: "https://parity.example" }),
      },
      // Tabs (X12): the door is held to what today's tab tools do, page by page.
      {
        name: "tab.open (guest)",
        // Asked below Full access: the person declines, so the Run's asks do not pile up.
        after: () => settleAsks("tab.%"),
        tool: "tab_open",
        args: () => ({ url: "about:blank" }),
        command: () => ({
          type: "tab.open",
          target: { kind: "page", guest: true, url: "about:blank" },
        }),
      },
      {
        name: "tab.open (profile)",
        // Asked below Full access: the person declines, so the Run's asks do not pile up.
        after: () => settleAsks("tab.%"),
        tool: "tab_open",
        args: async (c) => ({ profileId: (await ensureProfiles())[c].id, url: "about:blank" }),
        command: (c) => ({
          type: "tab.open",
          target: { kind: "page", profileId: profiles?.[c].id, url: "about:blank" },
        }),
      },
      {
        name: "tab.close (the person's tab)",
        tool: "tab_close",
        args: async (c) => ({ tabId: await personTab(c) }),
        command: (c) => ({ type: "tab.close", tabIds: [personTabs[c]] }),
      },
      {
        name: "tab.organize (into a new group)",
        tool: "tab_organize",
        args: async (c) => ({
          tabIds: [await personTab(c)],
          group: { name: `Parity ${c}`, color: "blue" },
        }),
        command: (c) => ({
          type: "tab.organize",
          tabIds: [personTabs[c]],
          group: { name: `Parity ${c}`, color: "blue" },
        }),
      },
      {
        name: "tab.group.update (rename)",
        tool: "tab_group_update",
        // A group the person made, one per caller: what the tool renames.
        args: async (c) => ({ groupId: await personGroup(c), name: "Renamed by parity" }),
        command: (c) => ({
          type: "tab.group.update",
          groupId: personGroups[c],
          name: "Renamed by parity",
        }),
      },
      {
        name: "browser.profile.delete",
        tool: "browser_profile_remove",
        args: async (c) => ({ target: "profile", profileId: (await ensureProfiles())[c].id }),
        command: (c) => ({ type: "browser.profile.delete", profileId: profiles?.[c].id }),
      },
      // Sharing a plugin's page by link has no tool of its own: every caller sends it with the
      // door's own tool, opensteer_command. This Home has no address other people can reach, so a grant the
      // door admits is refused where it runs, and no link is ever made here.
      {
        name: "plugins.share.grant",
        tool: "opensteer_command",
        before: askAtOnce,
        after: settleAsks,
        args: async (c) => ({
          command: { type: "plugins.share.grant", pluginId: await page(c), kind: "link" },
        }),
        command: (c) => ({ type: "plugins.share.grant", pluginId: pages[c], kind: "link" }),
      },
      {
        name: "plugins.share.revoke",
        tool: "opensteer_command",
        before: askAtOnce,
        after: settleAsks,
        args: async (c) => ({
          command: { type: "plugins.share.revoke", pluginId: await page(c) },
        }),
        command: (c) => ({ type: "plugins.share.revoke", pluginId: pages[c] }),
      },
      // The handlers the step column waited on, through the one tool that sends any command: the
      // owner's own code, a task as the agent, a plugin command, and a tab command.
      {
        name: "thread.icon.set (opensteer_command)",
        tool: "opensteer_command",
        before: askAtOnce,
        after: () => settleAsks("thread.icon.set"),
        args: (c) => ({
          command: { type: "thread.icon.set", threadId: callers[c].task, icon: "calendar" },
        }),
        command: (c) => ({ type: "thread.icon.set", threadId: callers[c].task, icon: "calendar" }),
      },
      {
        name: "thread.rename (opensteer_command)",
        tool: "opensteer_command",
        before: askAtOnce,
        after: () => settleAsks("thread.rename"),
        args: (c) => ({
          command: {
            type: "thread.rename",
            threadId: callers[c].task,
            title: "Renamed at the door",
          },
        }),
        command: (c) => ({
          type: "thread.rename",
          threadId: callers[c].task,
          title: "Renamed at the door",
        }),
      },
      {
        name: "plugins.rename (opensteer_command)",
        tool: "opensteer_command",
        before: askAtOnce,
        after: () => settleAsks("plugins.rename"),
        args: async () => ({
          command: {
            type: "plugins.rename",
            pluginId: (await ensureFeatured()).pluginId,
            name: "Parity features",
          },
        }),
        command: () => ({
          type: "plugins.rename",
          pluginId: featured?.pluginId,
          name: "Parity features",
        }),
      },
      {
        name: "tab.group.delete (opensteer_command)",
        tool: "opensteer_command",
        before: askAtOnce,
        after: () => settleAsks("tab.group.delete"),
        args: async (c) => ({
          command: { type: "tab.group.delete", groupId: await personGroup(c) },
        }),
        command: (c) => ({ type: "tab.group.delete", groupId: personGroups[c] }),
      },
    );

    /** What the door answers this caller for this command, as the tool's outcome reads. */
    // The door as an agent meets it once A5 connects it: the one admission, and handlers that
    // take agents (a stand-in that only says it ran). The command is the one the tool sent.
    const standIn = Object.fromEntries(
      Object.keys(commandTable).map((type) => [
        type,
        { accepts: "any", run: async () => ({ type }) },
      ]),
    ) as unknown as CommandRegistry;
    const agentDoor = {
      registry: standIn,
      admit: agentCommandAdmission(host.store.database),
      scope: agentCommandScope(host.store.database),
      secretDigestKey: Buffer.alloc(32, 0x33),
    };
    const run = (threadId: ThreadId, runId: string, mode: ThreadAccessMode, key: string) =>
      ({
        kind: "run",
        key,
        userId: owner,
        accessMode: mode,
        thread: { id: threadId },
        claims: { threadId, runId },
      }) as unknown as AgentCaller;
    const linked = (id: string, grant: AgentGrant, key: string) =>
      ({
        kind: "connection",
        key,
        userId: owner,
        connectionId: id,
        accessMode: "full-access",
        grant,
        grantRevision: 1,
      }) as unknown as AgentCaller;
    const agents: Record<Caller, AgentCaller> = {
      "own-full": run(full.threadId, full.runId, "full-access", callers["own-full"].key),
      "own-supervised": run(
        supervised.threadId,
        supervised.runId,
        "approval-required",
        callers["own-supervised"].key,
      ),
      everything: linked(everything.id, { scope: "everything" }, callers.everything.key),
      "selected-covering": linked(
        covering.id,
        { scope: "selected", tasks: true, resources: [] },
        callers["selected-covering"].key,
      ),
      "selected-not": linked(
        not.id,
        { scope: "selected", tasks: false, resources: [] },
        callers["selected-not"].key,
      ),
    };
    const doorAnswer = async (caller: Caller, command: Record<string, unknown>): Promise<Door> =>
      dispatchCommand(
        agents[caller],
        { idempotencyKey: randomUUID(), ...command } as unknown as HostApiCommand,
        agentDoor,
      ).then(
        (outcome): Door => (outcome.status === "done" ? "now" : "ask"),
        (error: unknown): Door =>
          error instanceof OpensteerError &&
          (error.code === "not_found" || error.code === "forbidden")
            ? error.code
            : `invalid:${error instanceof OpensteerError ? error.code : "error"}: ${String(
                error instanceof Error ? error.message : error,
              ).slice(0, 200)}`,
      );

    // What a tool really sends, caught where it reaches the Home's services; the door answers
    // it there, before the tool's effect, so the effect cannot change the answer.
    let active:
      | {
          readonly caller: Caller;
          readonly type: string;
          captured?: Record<string, unknown>;
          door?: Door;
        }
      | undefined;
    const intercept = (
      on: object,
      method: string,
      toCommand: (args: readonly unknown[]) => Record<string, unknown> | undefined,
    ) => {
      const original = (on as Record<string, (...args: unknown[]) => unknown>)[method]!;
      vi.spyOn(on as Record<string, (...args: unknown[]) => unknown>, method).mockImplementation(
        async function (this: unknown, ...args: unknown[]) {
          const command = active && !active.captured ? toCommand(args) : undefined;
          if (active && command?.type === active.type) {
            active.captured = command;
            active.door = await doorAnswer(active.caller, command);
          }
          return original.apply(this, args);
        },
      );
    };
    close.push(async () => vi.restoreAllMocks());
    intercept(AdministrationService.prototype, "execute", ([, command]) => ({
      ...(command as Record<string, unknown>),
    }));
    // A Run's task tools and a connection's reach the Home's command service the same way.
    intercept(CommandService.prototype, "renameThread", ([input]) => {
      const i = input as { threadId: string; title: string };
      return { type: "thread.rename", threadId: i.threadId, title: i.title };
    });
    intercept(CommandService.prototype, "setThreadDone", ([input]) => {
      const i = input as { threadId: string; done: boolean };
      return { type: "thread.done.set", threadId: i.threadId, done: i.done };
    });
    // The Home's plugin service holds its operations as fields: they are caught on the instance.
    intercept(plugins, "install", ([input]) => {
      const i = input as { kind: string; id?: string };
      return i.kind === "catalog"
        ? { type: "plugins.install", source: { kind: "catalog", catalogId: i.id } }
        : undefined;
    });
    intercept(plugins, "activate", ([input]) => {
      const i = input as { plugin: string; version: string };
      return {
        type: "plugins.version.activate",
        pluginId: i.plugin,
        version: versionNumbers.get(i.version),
      };
    });
    intercept(plugins, "remove", ([input]) => ({
      type: "plugins.remove",
      pluginId: (input as { plugin: string }).plugin,
    }));
    intercept(CommandTools.prototype, "opensteer_command", ([call]) => {
      const { command } = (call as { input: { command: Record<string, unknown> } }).input;
      return command.type === "plugins.schedule.configure" ? command : undefined;
    });
    intercept(plugins, "resourcesUpdate", ([input]) => {
      const { pluginId, change } = input as {
        pluginId: string;
        change: Record<string, unknown> & { action: string };
      };
      const { action, key: _key, ...rest } = change;
      const type = {
        "workflow.start": "plugins.workflow.start",
        "workflow.stop": "plugins.workflow.stop",
        "webhook.remove": "plugins.webhook.remove",
      }[action];
      return type ? { type, pluginId, ...rest } : undefined;
    });
    intercept(CommandService.prototype, "cancelAssignment", ([input]) => ({
      type: "assignment.cancel",
      assignmentId: (input as { assignmentId: string }).assignmentId,
    }));
    intercept(CommandService.prototype, "stopNode", ([input]) => {
      const i = input as { nodeId: string; threadId: string; runId: string };
      return { type: "node.stop", nodeId: i.nodeId, threadId: i.threadId, runId: i.runId };
    });
    intercept(CommandService.prototype, "sendControl", ([input]) => {
      const i = input as {
        type: string;
        requestId: string;
        expectedRevision?: string;
        response: unknown;
      };
      return i.type === "request.respond"
        ? {
            type: i.type,
            requestId: i.requestId,
            expectedRevision: i.expectedRevision,
            response: i.response,
          }
        : undefined;
    });
    intercept(ThreadService.prototype, "configure", ([, command]) => {
      const {
        idempotencyKey: _key,
        continuation: _continuation,
        ...rest
      } = command as Record<string, unknown>;
      return rest;
    });
    for (const method of ["cancel", "move", "steer", "resume", "interrupt", "stopTask"])
      intercept(ThreadService.prototype, method, ([, command]) => {
        const { idempotencyKey: _key, ...rest } = command as Record<string, unknown>;
        return rest;
      });
    intercept(ThreadService.prototype, "sendInput", ([, input]) => {
      const i = input as { threadId: string; content: unknown; policy: string };
      return {
        type: "thread.sendMessage",
        threadId: i.threadId,
        content: i.content,
        delivery: i.policy,
      };
    });
    intercept(TabService.prototype, "open", ([, target]) => ({ type: "tab.open", target }));
    intercept(TabService.prototype, "close", ([, tabIds]) => ({ type: "tab.close", tabIds }));
    intercept(TabService.prototype, "organize", ([, input]) => ({
      type: "tab.organize",
      ...(input as Record<string, unknown>),
    }));
    intercept(TabService.prototype, "updateGroup", ([, input]) => ({
      type: "tab.group.update",
      ...(input as Record<string, unknown>),
    }));
    intercept(TriggerService.prototype, "manage", ([, value]) => {
      const {
        operation,
        idempotencyKey: _key,
        ...rest
      } = value as Record<string, unknown> & {
        operation: string;
        triggerId?: string;
      };
      switch (operation) {
        case "create":
          return { type: "trigger.create", input: rest };
        case "update": {
          const { triggerId, ...input } = rest;
          return { type: "trigger.update", triggerId, input };
        }
        case "set_next_fire":
          return { type: "trigger.reschedule", ...rest };
        case "set_status":
          return { type: "trigger.status.set", ...rest };
        case "run":
          return { type: "trigger.run", ...rest };
        case "cancel":
          return { type: "trigger.cancel", ...rest };
        default:
          return undefined;
      }
    });

    // After A5 removed a tool, what it did is the frozen record; the door is still held to it.
    const offeredNames = new Set<string>(agentTools.map(({ name }) => name));
    const frozen = existsSync(fixturePath)
      ? (JSON.parse(readFileSync(fixturePath, "utf8")) as Record<string, Record<Caller, Outcome>>)
      : {};
    const recorded: Record<string, Record<Caller, Outcome>> = {};
    const differences: string[] = [];
    const unfaithful: string[] = [];
    const sent: Record<string, Caller[]> = {};
    // Tabs first, while the browser has done nothing else.
    const ordered = [
      ...scenarios.filter((scenario) => scenario.tool.startsWith("tab_")),
      ...scenarios.filter((scenario) => !scenario.tool.startsWith("tab_")),
    ];
    const runScenario = async (scenario: Scenario) => {
      recorded[scenario.name] = {} as Record<Caller, Outcome>;
      for (const caller of callerNames) {
        current = `${scenario.name} / ${caller}`;
        await scenario.before?.();
        const args = await scenario.args(caller);
        // The command as the scenario builds it, answered before the tool acts; where the tool
        // sends one, the door answers the tool's own command instead.
        const built = scenario.command?.(caller);
        const answered = built ? await doorAnswer(caller, built) : undefined;
        const gone = !offeredNames.has(scenario.tool);
        active = built && !gone ? { caller, type: built.type as string } : undefined;
        // A server offering this caller no tools at all has no tools/call: the tool is not there.
        const result = gone
          ? { isError: false, structuredContent: {} }
          : await callers[caller].client
              .callTool({ name: scenario.tool, arguments: args })
              .catch((error: unknown) => {
                if (error instanceof Error && "code" in error && error.code === -32601)
                  return { isError: true, structuredContent: { error: { code: "not_found" } } };
                throw error;
              });
        const caught = active;
        active = undefined;
        if (caught?.captured && built) {
          (sent[scenario.name] ??= []).push(caller);
          // The built command decides as the sent one does, so where no tool sends it the door
          // is still asked the same question.
          const row = commandRow(built.type as never) as unknown as CommandRow;
          const governs = (command: Record<string, unknown>) =>
            commandResourceKey((row.governs as (c: unknown) => CommandResource)(command));
          if (
            commandFace(built as never) !== commandFace(caught.captured as never) ||
            governs(built) !== governs(caught.captured)
          )
            unfaithful.push(
              `${scenario.name} / ${caller}: built ${JSON.stringify(built).slice(0, 200)}, sent ${JSON.stringify(caught.captured).slice(0, 200)}`,
            );
        }
        const door = caught?.door ?? answered;
        const error = (result.structuredContent as { error?: { code?: string } } | undefined)
          ?.error;
        // Asked: the tool handed back a Request for the person, not a pending occurrence or run.
        const content = (result.structuredContent ?? {}) as Record<string, unknown>;
        const pending = content.status === "pending" && typeof content.requestId === "string";
        // A tool this caller is not offered says so in MCP's own words.
        const notOffered = JSON.stringify((result as { content?: unknown }).content ?? "").includes(
          "-32602",
        );
        const frozenOutcome = gone ? frozen[scenario.name]?.[caller] : undefined;
        if (gone && !frozenOutcome) throw new Error(`${scenario.name}: removed with no record`);
        const tool: Outcome = frozenOutcome
          ? frozenOutcome
          : !result.isError
            ? pending
              ? "asked"
              : "allowed"
            : notOffered
              ? "refused:not_offered"
              : error?.code === "not_found"
                ? "not_found"
                : `refused:${error?.code ?? "unknown"}`;
        recorded[scenario.name]![caller] = tool;
        if (process.env.OPENSTEER_TOOL_PARITY_TRACE === "1" && result.isError)
          console.error("PARITY", scenario.name, caller, JSON.stringify(result).slice(0, 600));
        const key = `${scenario.name} / ${caller}`;
        // A kind a connection's schema does not have is refused as unknown input, which is the
        // tool not being there for it.
        const unknownInput =
          scenario.unknownToConnections === true &&
          !caller.startsWith("own-") &&
          door?.startsWith("invalid:bad_request") === true &&
          (tool === "refused:not_offered" || tool === "not_found");
        if (door && !unknownInput && !corresponds(tool, door) !== Boolean(decided[key]))
          differences.push(
            decided[key]
              ? `${key}: named as a difference, but tool ${tool} and door ${door} agree`
              : `${key}: tool ${tool}, door ${door}`,
          );
      }
      await scenario.after?.();
    };
    const recording = process.env.OPENSTEER_RECORD_TOOL_PARITY === "1";
    return {
      names: ordered.map((scenario) => scenario.name),
      /** The real door's answer to one caller, for a command no tool performs. */
      doorAnswer,
      async privateGroupDelete() {
        const command = {
          type: "tab.group.delete",
          groupId: await personGroup("everything", true),
        };
        const admission = await doorAnswer("everything", command);
        const tool = await callers.everything.client.callTool({
          name: "opensteer_command",
          arguments: { command },
        });
        return { admission, tool };
      },
      /** One scenario, its five callers: its own differences, and its row as it was frozen. */
      async run(name: string) {
        const scenario = ordered.find((candidate) => candidate.name === name);
        expect(scenario, `${name}: no such scenario`).toBeDefined();
        const known = { differences: differences.length, unfaithful: unfaithful.length };
        await runScenario(scenario!);
        expect(machineClosed).toEqual([]);
        expect(unfaithful.slice(known.unfaithful)).toEqual([]);
        expect(differences.slice(known.differences)).toEqual([]);
        if (!recording) expect(recorded[name]).toEqual(frozen[name]);
      },
      /** What holds across every scenario, and the record written or held to. */
      async finish() {
        // Only the person approves: a connection's token and a Run's tools token are not sessions,
        // so neither can send the approval through the person's command route.
        for (const bearer of [everything.token, full.toolsToken]) {
          const refused = await testRpcRequest(
            host.origin,
            "commands.dispatch",
            {
              type: "request.command.approve",
              idempotencyKey: randomUUID(),
              requestId: "req_00000000-0000-4000-8000-000000000001",
              expectedRevision: "1",
            } as never,
            { headers: { authorization: `Bearer ${bearer}` } },
          );
          expect(refused.status, "an agent's credential on the person's command route").toBe(401);
        }

        // Every command some agent runs now has a scenario, or a reason no tool performs it, or is
        // owed by name.
        const covered = new Set(
          scenarios.flatMap((scenario) => scenario.command?.("own-full").type ?? []),
        );
        const runsNow = (
          expectedRows.rows as readonly {
            type: string;
            faces: readonly { answers: Readonly<Record<string, string>> }[];
          }[]
        )
          .filter((row) => row.faces.some((face) => Object.values(face.answers).includes("now")))
          .map((row) => row.type);
        expect(
          runsNow.filter((type) => !covered.has(type) && !withoutTool[type] && !owed[type]),
          "commands an agent runs now with no scenario, no reason and no owed entry",
        ).toEqual([]);
        expect(
          Object.keys({ ...withoutTool, ...owed }).filter((type) => covered.has(type)),
          "a reason or an owed entry for a command that has a scenario",
        ).toEqual([]);
        if (process.env.OPENSTEER_TOOL_PARITY_TRACE === "1")
          console.error("PARITY SENT", JSON.stringify(sent));
        // Recorded once, then frozen: outside recording a missing record fails.
        if (recording) writeFileSync(fixturePath, `${JSON.stringify(recorded, null, 1)}\n`);
        else {
          expect(existsSync(fixturePath), "the frozen recording").toBe(true);
          expect(recorded).toEqual(frozen);
        }
        expect(machineClosed).toEqual([]);
      },
      close: closeAll,
    };
  } catch (error) {
    await closeAll();
    throw error;
  }
}

/** The frozen record's rows, in the order they were recorded: the order the scenarios run. */
const frozenOrder = existsSync(fixturePath)
  ? Object.keys(JSON.parse(readFileSync(fixturePath, "utf8")) as Record<string, unknown>)
  : [];

describe("parity with today's tools: what each caller may do, and the door answers the same", () => {
  let parity: Awaited<ReturnType<typeof setUpParity>>;
  // A Home, its computer and browser, and the callers' Runs and connections; scenario-specific
  // fixtures (plugins, extra computers, browser profiles, busy Runs) are built lazily on first use
  // so this hook stays well under the 30 s bound even on a loaded CI runner.
  beforeAll(async () => {
    parity = await setUpParity();
  });
  afterAll(async () => {
    await parity?.close();
  });

  it("runs its scenarios in the order the record froze them", () => {
    const recording = process.env.OPENSTEER_RECORD_TOOL_PARITY === "1";
    if (recording)
      expect(parity.names.filter((name) => frozenOrder.includes(name))).toEqual(frozenOrder);
    else expect(parity.names).toEqual(frozenOrder);
  });
  for (const name of frozenOrder) it(name, () => parity.run(name));
  it("records the scenarios the record does not hold yet", async () => {
    const fresh = parity.names.filter((name) => !frozenOrder.includes(name));
    if (process.env.OPENSTEER_RECORD_TOOL_PARITY !== "1") expect(fresh).toEqual([]);
    for (const name of fresh) await parity.run(name);
  });
  it("answers making a browser profile by the rule: now at Full access, with Everything for a connection", async () => {
    // No tool makes one (withoutTool), so the door alone is held to the rule here. The person's
    // own command is the browser route's (browser-route.integration.test.ts).
    const answers: Record<string, Door> = {};
    const every: Caller[] = [
      "own-full",
      "own-supervised",
      "everything",
      "selected-covering",
      "selected-not",
    ];
    for (const caller of every)
      answers[caller] = await parity.doorAnswer(caller, {
        type: "browser.profile.create",
        input: { name: `Parity ${caller}` },
      });
    expect(answers).toEqual({
      "own-full": "now",
      "own-supervised": "ask",
      everything: "now",
      "selected-covering": "ask",
      "selected-not": "ask",
    });
  });
  it("keeps a person's Guest group private at admission even with Everything", async () => {
    expect(await parity.privateGroupDelete()).toMatchObject({
      admission: "not_found",
      tool: { isError: true, structuredContent: { error: { code: "not_found" } } },
    });
  });
  it("covers every step-A command, and the record holds every row", () => parity.finish());
});

/**
 * Waits for one named thing, polling, within a stated bound. On timeout it says what it waited
 * for and the last answer it had, so a slow fixture never reads as a failure of the command.
 */
async function until(
  what: string,
  ready: () => Promise<boolean>,
  timeoutMs: number,
): Promise<void> {
  let last: unknown = "not ready";
  try {
    await vi.waitFor(
      async () => {
        try {
          if (await ready()) return;
          last = "not ready";
        } catch (error) {
          last = error instanceof Error ? error.message : error;
        }
        throw new Error(`Not yet: ${what}`);
      },
      { timeout: timeoutMs, interval: 100 },
    );
  } catch {
    throw new Error(`Waited ${timeoutMs} ms for ${what}; the last answer was: ${String(last)}`);
  }
}
