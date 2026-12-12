import type { CommandRegistry, ActorCommandHandler } from "../apps/host/src/commands/registry.js";
import { CommandTools } from "../apps/host/src/mcp/handlers/commands.js";
import type { AdministrationToolHandlers } from "../apps/host/src/mcp/handlers/administration.js";
import { hostBackgroundCommand } from "../apps/host/src/plugins/host/host-resources.js";
import { EventEmitter } from "node:events";
import { HostBackground } from "../apps/host/src/plugins/host/host-background.js";
import type { CallbackInput } from "../packages/plugin-host/src/protocol.js";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AesGcmSecretVault, StaticEncryptionKeyProvider } from "../packages/access/src/host.js";
import type { RequestId, ThreadAccessMode } from "../packages/core/src/index.js";
import {
  AgentConnectionStore,
  createDatabase,
  OpensteerStore,
  PluginAgentStore,
  PluginHostStore,
  PluginStore,
} from "../packages/database/src/index.js";
import {
  cloneTestDatabase,
  ownTestDatabaseProducer,
} from "../packages/database/src/test-database.test-support.js";
import { seedPersonalFixture } from "../packages/database/src/personal-fixture.test-support.js";
import { createPersonalRunFixturePort } from "../packages/database/src/personal-run-fixture.test-support.js";
import { installPersonalMutationHooks } from "../packages/database/src/personal-mutation.js";
import { publishTestPlugin } from "../packages/database/src/plugin-publication.test-support.js";
import { AgentWorkService } from "../apps/host/src/agent-work/agent-work-service.js";
import { fixtureConnectionCaller } from "./connection-caller.test-support.js";
import type { AgentCaller, RunCaller } from "../apps/host/src/mcp/agent-caller.js";
import { PluginToolHandlers } from "../apps/host/src/mcp/handlers/plugins.js";
import type { AgentToolHandlers, ToolCall } from "../apps/host/src/mcp/handlers/types.js";
import { PluginAuthority } from "../apps/host/src/plugins/plugin-authority.js";
import { PluginExecutions } from "../apps/host/src/plugins/plugin-executions.js";
import { PluginService } from "../apps/host/src/plugins/plugin-service.js";
import { EngineHome } from "../apps/host/src/plugins/plugin-publish.test-support.js";
import { HostBuildFiles } from "../apps/host/src/plugins/host/host-builds.js";
import { HostInvocations } from "../apps/host/src/plugins/host/host-capabilities.js";
import { PluginHostClient } from "../apps/host/src/plugins/host/host-client.js";
import { PluginHostProcess } from "../apps/host/src/plugins/host/host-process.js";
import { hostMcp, HostToolInvocations } from "../apps/host/src/plugins/host/host-mcp.js";
import { HostCalls } from "../apps/host/src/plugins/host/host-calls.js";
import { PluginAccounts } from "../apps/host/src/plugins/host/host-accounts.js";
import { HostTools, refreshListedTools } from "../apps/host/src/plugins/host/host-tools.js";
import { memoryCapabilities } from "../apps/host/src/plugins/host/host-capabilities.test-support.js";
import { pluginFixtureFiles, pluginFixtureRegistry } from "../scripts/plugin-engine/fixture.js";

const files = async () => {
  const index = await readFile(
    new URL("../packages/plugin-host/test/fixtures/asker/index.ts", import.meta.url),
    "utf8",
  );
  return {
    "index.ts": index
      .replace(
        "const Tools = Toolkit.make(Add, Clear);",
        `
      const Count = Tool.make("count", {description:"Count saved notes", success: Schema.Struct({notes: Schema.Finite})}).annotate(Tool.Readonly,true);
      const Wait = Tool.make("slow", {description:"Write a note and wait", success:Schema.String});
      const Tools=Toolkit.make(Add,Clear,Count,Wait);
    `,
      )
      .replace(
        "add_note: ({ text })",
        `
      count: () => sql.unsafe("SELECT count(*) AS n FROM notes").pipe(Effect.map(rows=>({notes:rows[0].n})),Effect.orDie),
      slow: () => Effect.gen(function*(){
        yield* sql.unsafe("INSERT INTO notes (text) VALUES ('running')");
        yield* Effect.sleep("1 minute");
        return "done";
      }).pipe(Effect.onInterrupt(()=>sql.unsafe("INSERT INTO notes (text) VALUES ('cancelled')").pipe(Effect.orDie)), Effect.orDie),
      add_note: ({ text })`,
      )
      .replace(
        "Ask.layer,",
        `Ask.layer,
      McpServer.skill({uri:"skill://served/SKILL.md",files:{"SKILL.md":"---\\nname: served\\ndescription: Served notes\\n---\\nRead notes."}}),`,
      ),
    "migrations/0001_init.sql":
      "CREATE TABLE notes (id INTEGER PRIMARY KEY AUTOINCREMENT, text TEXT NOT NULL); CREATE TABLE attempts (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL);",
    "skills/packaged/SKILL.md":
      "---\nname: packaged\ndescription: Packaged notes\n---\nSave notes.",
  };
};

export async function hostFixture(
  options: { files?: Record<string, string>; keepForMs?: number } = {},
) {
  const events = new EventEmitter<{ report: [CallbackInput<"/report">]; admitted: [string] }>();
  const clone = await cloneTestDatabase("host");
  const database = createDatabase({ connectionString: clone.url });
  const directory = await realpath(await mkdtemp(join(tmpdir(), "opensteer-host-tools-")));
  const { userId: owner } = await seedPersonalFixture(database, directory);
  const registry = await pluginFixtureRegistry(undefined, pluginFixtureFiles(1));
  const credentialKey = Buffer.alloc(32, 2);
  const errors: unknown[] = [];
  const onError = (error: unknown) => {
    errors.push(error);
  };
  const memory = memoryCapabilities();
  const storage = new PluginHostStore(database);
  let executions: PluginExecutions;
  let stopped = false;
  const start = async () => {
    const store = new OpensteerStore(database);
    const records = new PluginAgentStore(database);
    const authority = new PluginAuthority({
      store,
      settings: records,
      owner: async () => owner,
      computerStopped: () => stopped,
      beforeAuthorize: () => executions.settled(),
    });
    const service = new PluginService({
      databaseUrl: clone.url,
      dataDirectory: directory,
      owner: "personal",
      credentialKey,
      origin: "https://fixture.invalid",
      npmRegistry: registry.origin,
      catalogUrl: registry.origin + "/catalog",
      selfOrigin: { origin: "https://api.fixture.invalid", address: registry.address },
      processEntry: new URL("../apps/host/dist/plugin-engine.js", import.meta.url),
      bridge: new URL("../apps/host/dist/plugin-engine-bridge.json", import.meta.url).pathname,
      authorize: (input, signal) => authority.authorize(input, signal),
      onExecution: (e) => executions.report(e),
      purgeAccountData: (plugins) => executions.purgeAccountData(owner, plugins),
    });
    let background: HostBackground;
    const invocations = new HostInvocations(async (request) => {
      const result = await background.wake(request);
      if (request.phase === "begin" && result.invocation) events.emit("admitted", request.plugin);
      return result;
    });
    const scoped = new HostToolInvocations(
      invocations,
      (grant) => new PluginAccounts(service, grant),
    );
    const process = new PluginHostProcess({
      dataDirectory: directory,
      artifact: new URL("../apps/host/dist/plugin-host/", import.meta.url).pathname,
      selfOrigin: "https://home.example.com",
      credentialKey,
      invocations,
      idleMs: 0,
      ...(options.keepForMs === undefined ? {} : { keepForMs: options.keepForMs }),
      nextWakeAt: () => background.nextWakeAt(),
      busy: () => background.busy(),
      onState: (state) => background.hostChanged(state),
      onCapabilityError: (_path, error) => onError(error),
      handlers: scoped.handlers({
        ...memory.handlers,
        "/report": async (call, signal) => {
          await background.report(call, signal);
          events.emit("report", call.input);
          return memory.handlers["/report"](call, signal);
        },
      }),
    });
    const client = new PluginHostClient(process);
    const builds = new HostBuildFiles(process.directory);
    const tools = new HostTools({
      service,
      store: storage,
      process,
      client,
      builds,
      authority,
      invocations: scoped,
      onError,
    });
    background = new HostBackground({
      tools,
      process,
      notices: { dataChanged() {}, pluginChanged() {} },
    });
    const vault = new AesGcmSecretVault(
      new StaticEncryptionKeyProvider(new Map([[1, credentialKey]]), 1),
    );
    const host = new HostCalls({ tools, records, vault });
    executions = new PluginExecutions({ service, store, authority, records, host, onError });
    const agentWork = new AgentWorkService({
      store,
      holdMs: 0,
      closeBinding(binding) {
        void executions.stopForBinding(binding).catch(onError);
      },
    });
    const control: ActorCommandHandler<"plugins.schedule.run" | "plugins.workflow.stop"> = {
      accepts: "any",
      record: true,
      async run(_actor, command, { authority }) {
        if (!authority) throw new Error("Expected an admitted agent");
        const result = await hostBackgroundCommand(tools, authority.caller.userId, command);
        if (!result) throw new Error("Expected a host plugin");
        return result;
      },
    };
    const door = new CommandTools({
      database,
      registry: {
        "plugins.schedule.run": control,
        "plugins.workflow.stop": control,
      } as unknown as CommandRegistry,
      requests: () => undefined,
      administration: {} as AdministrationToolHandlers,
      secretDigestKey: credentialKey,
    });
    const handlers = new PluginToolHandlers({
      command: (call) => door.opensteer_command(call),
      agentWork: () => agentWork,
      service,
      authority,
      store,
      settings: records,
      executions,
      host: tools,
      owner: () => {
        throw new Error("No owner inventory");
      },
      exportFiles: async () => {
        throw new Error("No export");
      },
    }).handlers();
    await executions.recover();
    await service.start();
    process.start();
    await background.start();
    const close = async () => {
      agentWork.shutdown();
      await agentWork.drain();
      await executions.close();
      background.close();
      await process.close();
      await service.close();
    };
    return {
      store,
      records,
      background,
      invocations,
      service,
      client,
      builds,
      process,
      tools,
      authority,
      handlers,
      close,
    };
  };
  installPersonalMutationHooks(database, {
    wake: () => {},
    suspend: () => ({ committed() {}, rolledBack() {} }),
    onFailure: onError,
    react: (reaction) => {
      if (
        reaction.type === "requestChanged" ||
        reaction.type === "runChanged" ||
        reaction.type === "runFinished"
      )
        executions.observe(reaction);
    },
  });
  let home = await start();
  await ownTestDatabaseProducer(clone.url, async () => ({ close: () => home.close() }));
  const source = {
    files: options.files ?? (await files()),
    packageJson: { name: "notes", dependencies: { apps: "^2.0.0" } },
  };
  const compiled = await home.client.compile(source);
  if (!compiled.ok) throw new Error(compiled.error);
  const { digest: build, bundle, bytes } = compiled;
  await home.builds.putBuild(build, bundle);
  const sourceDigest = await home.builds.putSource(source);
  async function publish(namespace: string, pluginId?: string) {
    const input = {
      ownerId: owner,
      name: namespace,
      namespace,
      publishKey: randomUUID(),
      ...(pluginId ? { pluginId } : {}),
    };
    const reserved = await new PluginStore(database).reserve({
      ...input,
      callerKey: "person",
      source: { origin: "files" },
    });
    if (reserved.kind !== "reserved") throw new Error("Already published");
    const plugin = reserved.pluginId;
    const issued = home.invocations.issue({ caller: null, plugin, build, links: [] });
    try {
      const { description } = await home.client.prepare(plugin, build, issued.invocation.id);
      const { appsVersion, effectVersion, contractVersion } = description;
      await storage.recordBuild(build, description);
      await home.client.activate(plugin, build, issued.invocation.id);
      await publishTestPlugin(database, {
        ...input,
        pageSource: null,
        host: { build, sourceDigest, appsVersion, effectVersion, contractVersion, bytes },
      });
      await home.background.activated(plugin, build);
      await refreshListedTools(home.tools, owner, plugin);
      return plugin;
    } finally {
      issued.release();
    }
  }
  async function foreignAccount() {
    const source = await readFile(
      new URL("../packages/plugin-host/test/fixtures/multi/index.ts", import.meta.url),
      "utf8",
    );
    const built = await home.client.compile({
      files: {
        "index.ts": source.replace(
          "accounts.user.bank.mine",
          'accounts.user.bank.of("another-owner").pipe(Effect.catch(() => Effect.succeed([{id:"denied",label:"denied"}])))',
        ),
      },
      packageJson: { name: "bank", dependencies: { apps: "^2.0.0" } },
    });
    if (!built.ok) throw new Error(built.error);
    await home.builds.putBuild(built.digest, built.bundle);
    const draft = await new PluginStore(database).reserve({
      ownerId: owner,
      name: "bank",
      callerKey: "person",
      publishKey: randomUUID(),
      source: { origin: "files" },
    });
    if (draft.kind !== "reserved") throw new Error("No bank draft");
    const plugin = draft.pluginId;
    const build = built.digest;
    const grant = home.invocations.issue({ plugin, build, caller: null, links: [] });
    try {
      const prepared = await home.client.prepare(plugin, build, grant.invocation.id);
      await home.client.activate(plugin, build, grant.invocation.id);
      return await hostMcp(
        home.client,
        home.tools.options.invocations,
        {
          ownerId: owner,
          build,
          plugin,
          slots: prepared.description.accounts,
          links: [{ account: "acc_mine", scope: "user", requirement: "bank", current: true }],
          authorize: async () => {
            await database
              .selectFrom("plugins")
              .select("id")
              .where("id", "=", plugin)
              .where("ownerId", "=", owner)
              .executeTakeFirstOrThrow();
          },
        },
        "tools/call",
        { name: "my_accounts", arguments: {} },
        { context: { kind: "tool", name: "my_accounts", via: "call", reference: randomUUID() } },
      );
    } finally {
      grant.release();
    }
  }
  async function install(name: string) {
    const engine = new EngineHome(database, owner);
    const installed = await home.service.install(
      {
        kind: "files",
        name,
        files: pluginFixtureFiles(1),
        publication: await engine.publication(name),
      },
      { caller: "personal", mode: "automatic" },
    );
    if (installed.status !== "installed") throw new Error(JSON.stringify(installed));
    return installed.plugin;
  }
  async function run(mode: ThreadAccessMode = "approval-required"): Promise<RunCaller> {
    const port = createPersonalRunFixturePort(home.store);
    const task = await port.createTask({ ownerId: owner, suffix: randomUUID() });
    await database
      .updateTable("threads")
      .set({ accessMode: mode })
      .where("id", "=", task.threadId)
      .execute();
    const started = await port.startTask(task.threadId, "Use plugins");
    const claims = await home.store.runCapabilityScope(started.run.id);
    const thread = await home.store.getThreadForOwner(task.threadId, owner);
    if (!claims || !thread) throw new Error("Missing task");
    return {
      kind: "run",
      key: `run:${started.run.id}`,
      thread,
      userId: owner,
      accessMode: mode,
      claims: {
        ...claims,
        aud: "opensteer-run-tools",
        exp: Math.floor(Date.now() / 1000) + 3600,
        iat: Math.floor(Date.now() / 1000),
        iss: "opensteer-host",
        jti: randomUUID(),
      },
    };
  }
  async function connect(pluginId: string) {
    const connections = new AgentConnectionStore(database);
    const connection = await connections.create({
      userId: owner,
      label: "Reader",
      clientName: "Reader",
      accessMode: "full-access",
      resource: "http://127.0.0.1/mcp",
      expiresAt: new Date(Date.now() + 60_000),
      grant: {
        scope: "selected",
        tasks: false,
        resources: [{ kind: "plugin", target: { kind: "installed", pluginId }, access: "read" }],
      },
    });
    await connections.connect(connection.id, { accessHash: randomUUID() });
    return fixtureConnectionCaller(connection);
  }
  async function call<N extends keyof AgentToolHandlers>(
    caller: AgentCaller,
    name: N,
    input: ToolCall<N>["input"],
    signal?: AbortSignal,
  ) {
    const handler = home.handlers[name] as (call: ToolCall<N>) => Promise<unknown>;
    return handler({ caller, input, operationKey: randomUUID(), ...(signal ? { signal } : {}) });
  }
  async function answer(id: RequestId, accept = true) {
    const request = await home.store.requests.get(id);
    return executions.respond({
      requestId: id,
      expectedRevision: (await home.store.requests.revision(id))!,
      resolvedBy: owner,
      response:
        request?.kind === "plugin.approval"
          ? { kind: "choice", optionId: accept ? "accept" : "decline" }
          : {
              kind: "external",
              value: { action: accept ? "accept" : "decline", content: { confirm: true } },
            },
    });
  }
  return {
    setStopped(value: boolean) {
      stopped = value;
    },
    get home() {
      return home;
    },
    get executions() {
      return executions;
    },
    database,
    storage,
    events,
    build,
    owner,
    memory,
    errors,
    run,
    call,
    answer,
    publish,
    install,
    foreignAccount,
    connect,
    restart: async () => {
      await home.close();
      home = await start();
    },
    close: async () => {
      await home.close();
      await registry.close();
      await database.destroy();
      await rm(directory, { force: true, recursive: true });
    },
  };
}
