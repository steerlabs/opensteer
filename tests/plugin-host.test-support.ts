import type { CommandRegistry, ActorCommandHandler } from "../apps/host/src/commands/registry.js";
import { CommandTools } from "../apps/host/src/mcp/handlers/commands.js";
import type { AdministrationToolHandlers } from "../apps/host/src/mcp/handlers/administration.js";
import { hostBackgroundCommand } from "../apps/host/src/plugins/host/host-resources.js";
import { EventEmitter } from "node:events";
import type { CallbackInput } from "../packages/plugin-host/src/protocol.js";
import { HostTry } from "../apps/host/src/plugins/host/host-try.js";
import { pluginSourceFiles } from "../apps/host/src/plugins/plugin-source.js";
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
import { hostMcp } from "../apps/host/src/plugins/host/host-mcp.js";
import { createPluginHost, hostHandleKey } from "../apps/host/src/plugins/host/index.js";
import type { PluginHostState } from "../apps/host/src/plugins/host/host-process.js";
import { pluginFixtureFiles, pluginFixtureRegistry } from "../scripts/plugin-engine/fixture.js";

const files = async () => {
  const index = await readFile(
    new URL("../packages/plugin-host/test/fixtures/asker/index.ts", import.meta.url),
    "utf8",
  );
  return {
    "index.ts": ('import { Changes } from "apps";\n' + index)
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
        yield* Changes.notify;
        yield* Effect.never;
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
  options: { files?: Record<string, string>; keepForMs?: number; probeMs?: number } = {},
) {
  const events = new EventEmitter<{
    changed: [string];
    report: [CallbackInput<"/report">];
    admitted: [string];
    pluginChanged: [readonly string[]];
    hostState: [PluginHostState];
  }>();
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
    const vault = new AesGcmSecretVault(
      new StaticEncryptionKeyProvider(new Map([[1, credentialKey]]), 1),
    );
    const host = createPluginHost({
      database,
      dataDirectory: directory,
      credentialKey: hostHandleKey(credentialKey),
      artifact: new URL("../apps/host/dist/plugin-host/", import.meta.url).pathname,
      idleMs: 0,
      ...(options.keepForMs === undefined ? {} : { keepForMs: options.keepForMs }),
      ...(options.probeMs === undefined ? {} : { probeMs: options.probeMs }),
      onState: (state) => events.emit("hostState", state),
      vault,
      engine: service,
      authority,
      records,
      owner: async () => owner,
      notices: {
        dataChanged(_owner, plugin) {
          events.emit("changed", plugin);
        },
        pluginChanged(_owner, change) {
          events.emit("pluginChanged", change.pluginIds ?? []);
        },
      },
      onError,
    });
    const { background, client } = host;
    // The Home sends a wake only under the grant it issued for it.
    const wake = client.wake.bind(client);
    client.wake = (plugin, ...rest) => {
      events.emit("admitted", plugin);
      return wake(plugin, ...rest);
    };
    const report = background.report;
    background.report = async (...args) => {
      const result = await report(...args);
      events.emit("report", args[0].input);
      return result;
    };
    executions = new PluginExecutions({
      service,
      store,
      authority,
      records,
      host: host.calls,
      onError,
    });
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
        const result = await hostBackgroundCommand(host.tools, authority.caller.userId, command);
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
      host: host.tools,
      tryPlugin: new HostTry({
        folder: (path) => pluginSourceFiles(join(directory, path)),
      }),
      owner: () => {
        throw new Error("No owner inventory");
      },
      exportFiles: async () => {
        throw new Error("No export");
      },
    }).handlers();
    await executions.recover();
    await service.start();
    await host.start();
    const close = async () => {
      agentWork.shutdown();
      await agentWork.drain();
      await executions.close();
      await host.close();
      await service.close();
    };
    return {
      ...host,
      store,
      records,
      service,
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
  async function compile(files: Record<string, string>) {
    const source = { files, packageJson: { name: "notes", dependencies: { apps: "^2.0.0" } } };
    const compiled = await home.client.compile(source);
    if (!compiled.ok) throw new Error(compiled.error);
    const { digest: build, bundle, bytes } = compiled;
    await home.builds.putBuild(build, bundle);
    return { build, bytes, sourceDigest: await home.builds.putSource(source) };
  }
  const main = await compile(options.files ?? (await files()));
  const { build } = main;
  /** Publishes the fixture's code, or `files` instead, as a new plugin or a version of one. */
  async function publish(namespace: string, pluginId?: string, files?: Record<string, string>) {
    const { build, bytes, sourceDigest } = files ? await compile(files) : main;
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
    const { description } = await home.part.prepare(owner, plugin, build);
    const { appsVersion, effectVersion, contractVersion } = description;
    await publishTestPlugin(database, {
      ...input,
      pageSource: null,
      host: { build, sourceDigest, appsVersion, effectVersion, contractVersion, bytes },
    });
    // As the publisher does once the version commits: the host runs it and its tools are listed.
    await home.part.activate(owner, plugin);
    return plugin;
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
    const prepared = await home.part.prepare(owner, plugin, build);
    await home.client.activate(plugin, build);
    return hostMcp(
      home.client,
      home.grants,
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
  }
  async function install(name: string, sites?: string[]) {
    const engine = new EngineHome(database, owner);
    const installed = await home.service.install(
      {
        kind: "files",
        name,
        files: pluginFixtureFiles(1, sites),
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
    directory,
    storage,
    events,
    build,
    owner,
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
