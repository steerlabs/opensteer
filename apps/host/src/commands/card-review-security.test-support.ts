import { commandRequestView } from "@opensteer/client/host";
import { randomUUID } from "node:crypto";
import {
  AgentGrantSchema,
  createId,
  type AgentGrant,
  type AuthenticatedSession,
  type DeviceId,
  type UserId,
} from "@opensteer/core";
import {
  AgentConnectionStore,
  CommandRequestStore,
  PluginStore,
  setAccessRule,
} from "@opensteer/database";
import type { StoreFixture } from "@opensteer/database/test-support/store";
import {
  compileDevicePolicy,
  type AccessChange,
  type HostApiCommand,
  type HostApiServerContext,
} from "@opensteer/protocol";
import { commandTable, type CommandType } from "@opensteer/protocol/command-table";
import { AccessAsk } from "../access/access-ask.js";
import type { AgentCaller } from "../mcp/agent-caller.js";
import { installMacPlugin } from "../plugins/parts/mac-app.test-support.js";
import { personActor, type PersonActor } from "./actor.js";
import { dispatchCommand } from "./dispatch.js";
import type { CommandRegistry } from "./registry.js";
import { CommandRequestService, type ProposerLineageKey } from "./requests.js";

const types = Object.keys(commandTable) as CommandType[];

export type CardView = NonNullable<ReturnType<typeof commandRequestView>>;

/** Everything the person reads on the full approval card. */
export const cardFace = (view: CardView) => ({
  sentence: view.sentence,
  gives: view.gives,
  covers: view.covers,
  lines: view.lines,
  rows: view.rows.map(({ path, label, value, name, since, current, meaning }) => ({
    path,
    label,
    value,
    name,
    since,
    current,
    meaning,
  })),
});

/** All text the person can see anywhere on the full approval card, including covered agents. */
export const cardText = (view: CardView) =>
  [
    view.sentence,
    view.gives,
    view.covers,
    ...view.lines,
    ...view.rows.map((r) =>
      [r.path, r.label, r.value, r.name, r.current, r.meaning].filter(Boolean).join(" "),
    ),
  ]
    .filter(Boolean)
    .join("\n");

export const emptyGrant: AgentGrant = { scope: "selected", tasks: false, resources: [] };

export const selectedGrant = (resources: readonly object[], fields: object = {}) =>
  AgentGrantSchema.parse({ ...emptyGrant, resources, ...fields });

/** Shared harness for request-card security integration suites. */
export async function createCardReviewHarness(storeFixture: StoreFixture, prefix: string) {
  const f = await storeFixture.startRunFixture(`${prefix}-${randomUUID().slice(0, 8)}`);
  const { database, store } = storeFixture;
  for (const [table, id] of [
    ["threads", f.threadId],
    ["runs", f.run.id],
  ] as const)
    await database
      .updateTable(table)
      .set({ accessMode: "auto" })
      .where("id", "=", id as never)
      .execute();

  const commandStore = new CommandRequestStore(database, store.requests);
  const service = new CommandRequestService({
    store: commandStore,
    database,
    requests: store.requests,
    later: () => {},
  });
  const connections = new AgentConnectionStore(database);
  const plugins = new PluginStore(database);
  const accessAsk = new AccessAsk(database, () => service);

  const setRule = async (
    change: AccessChange,
    actor?: PersonActor,
    key = randomUUID().toString(),
    expectedRevision?: string,
  ) =>
    (
      await setAccessRule(
        database,
        { type: "access.set", change, idempotencyKey: key, expectedRevision },
        {
          ownerUserId: f.userId,
          identity: {
            type: "access.set",
            idempotencyKey: key,
            request: { change },
            requestedBy: f.userId,
            authoritySource: { kind: "person" },
            ...(actor?.proposal?.readmit ? { admit: actor.proposal.readmit } : {}),
          },
          compared: actor?.proposal?.compared,
        },
      )
    ).result;

  const registry = Object.fromEntries(
    types.map((type) => [
      type,
      {
        accepts: "person",
        run: async (_actor: PersonActor, command: HostApiCommand) => ({ type, command }) as never,
      },
    ]),
  ) as unknown as CommandRegistry;

  Object.assign(registry, {
    "access.set": {
      accepts: "person",
      run: (actor: PersonActor, command: Extract<HostApiCommand, { type: "access.set" }>) =>
        setRule(command.change, actor, command.idempotencyKey, command.expectedRevision),
    },
    "connection.update": {
      accepts: "person",
      run: async (
        actor: PersonActor,
        command: Extract<HostApiCommand, { type: "connection.update" }>,
      ) => {
        const connection = await connections.update(f.userId, {
          connectionId: command.connectionId,
          expectedRevision: command.expectedRevision,
          compared: actor.proposal?.compared,
          ...(command.label !== undefined ? { label: command.label } : {}),
          ...(command.accessMode !== undefined ? { accessMode: command.accessMode } : {}),
          ...(command.grant !== undefined ? { grant: command.grant } : {}),
        });
        return { type: "connection.update", connection };
      },
    },
    "plugins.connection.set": {
      accepts: "person",
      run: async (
        actor: PersonActor,
        command: Extract<HostApiCommand, { type: "plugins.connection.set" }>,
      ) => {
        await connections.bindPlugin({
          userId: f.userId,
          pluginId: command.pluginId,
          subject: { kind: "person" },
          connection: command.connection,
          widening: "person",
          compared: actor.proposal?.compared,
        });
        return { type: "plugins.connection.set" };
      },
    },
    "thread.access.update": {
      accepts: "person",
      run: async (
        actor: PersonActor,
        command: Extract<HostApiCommand, { type: "thread.access.update" }>,
      ) => {
        const updated = await store.updateThreadAccessMode({
          accessMode: command.accessMode,
          compared: actor.proposal?.compared,
          requestedBy: f.userId,
          threadId: command.threadId,
        });
        return { type: "thread.access.update", ...updated };
      },
    },
  });

  const sessionId = `ses_${randomUUID()}`;
  const hour = 60 * 60_000;
  await database
    .insertInto("authSessions")
    .values({
      id: sessionId as never,
      userId: f.userId,
      token: randomUUID(),
      expiresAt: new Date(Date.now() + hour),
      absoluteExpiresAt: new Date(Date.now() + hour),
      createdAt: new Date(),
      updatedAt: new Date(),
      lastSeenAt: new Date(),
      deviceLabel: "Owner phone",
      ipAddress: null,
      userAgent: null,
    })
    .execute();
  const session = { id: sessionId, user: { id: f.userId } } as unknown as AuthenticatedSession;
  const context = {
    session,
    headers: {},
    requestId: randomUUID(),
  } as HostApiServerContext;

  const run = {
    kind: "run",
    key: `run:${f.run.id}`,
    userId: f.userId as UserId,
    accessMode: "auto",
    thread: { id: f.threadId },
    claims: { runId: f.run.id },
  } as unknown as AgentCaller;

  const proposeDirect = async (
    command: HostApiCommand,
    options?: {
      face?: number | undefined;
      reason?: string;
      proposer?: Partial<Parameters<CommandRequestService["propose"]>[0]["proposer"]>;
    },
  ) => {
    const result = await service.propose({
      ownerUserId: f.userId,
      command,
      ask: { status: "ask", reason: "approval" },
      face: options?.face,
      proposer: {
        kind: "run",
        name: "Claude Code",
        taskTitle: "Tidy up",
        key: `task:${f.threadId}` as ProposerLineageKey,
        ...options?.proposer,
      },
      origin: { runId: f.run.id, threadId: f.threadId },
      callKey: randomUUID(),
      ...(options?.reason ? { reason: options.reason } : {}),
    });
    if (result.status !== "pending") throw new Error(`Expected pending, got ${result.status}`);
    const request = (await store.requests.get(result.requestId))!;
    return {
      requestId: result.requestId,
      request,
      view: commandRequestView(request)!,
    };
  };

  const withdraw = (requestId: string) =>
    service.withdraw({
      ownerUserId: f.userId,
      requestId: requestId as never,
      proposerKey: `task:${f.threadId}` as ProposerLineageKey,
    });

  const approve = async (
    requestId: string,
    expectedRevision?: string,
    first: () => Promise<unknown> = async () => undefined,
  ) => {
    const rev = expectedRevision ?? (await store.requests.revision(requestId as never))!;
    return service.approve(
      personActor(context),
      {
        requestId: requestId as never,
        expectedRevision: rev,
        idempotencyKey: randomUUID(),
      },
      async (person, approved) => {
        await first();
        return dispatchCommand(person, approved, { registry }, context);
      },
      (proposal) => personActor(context, proposal),
    );
  };

  const runner = await database
    .selectFrom("executionEnvironments")
    .select("runnerId")
    .where("id", "=", f.environmentId)
    .executeTakeFirstOrThrow();
  const homeDeviceId = await store.requireSelfDeviceId(runner.runnerId!);
  const homeRow = await database
    .selectFrom("devices")
    .select("deploymentId")
    .where("id", "=", homeDeviceId)
    .executeTakeFirstOrThrow();
  await database
    .updateTable("devices")
    .set({ kind: "home", platform: "macos", name: "Home Mac" })
    .where("id", "=", homeDeviceId)
    .execute();

  const createConnection = async (
    label: string,
    grant: AgentGrant,
    accessMode: "approval-required" | "auto" | "full-access" = "auto",
  ) => {
    const created = await connections.create({
      userId: f.userId,
      label,
      clientName: label,
      accessMode,
      resource: "https://home.test/mcp",
      expiresAt: new Date(Date.now() + hour),
      grant,
    });
    await connections.connect(created.id, { accessHash: randomUUID() });
    const caller = {
      kind: "connection",
      key: `connection:${created.id}`,
      userId: f.userId as UserId,
      accessMode,
      connectionId: created.id,
      grant,
    } as unknown as AgentCaller;
    return { ...created, caller };
  };

  const installPlugin = async (
    name: string,
    bundle: string,
    options?: {
      author?: "catalog" | "agent" | null;
      deviceId?: DeviceId;
      decision?: "allow" | "ask" | "refuse";
    },
  ) => {
    const { pluginId } = await installMacPlugin(database, {
      owner: f.userId,
      deviceId: options?.deviceId ?? homeDeviceId,
      name,
      bundleId: `com.opensteer.plugin.${bundle}`,
    });
    if (options?.author === "catalog" || options?.author === "agent") {
      const author = options.author;
      await database
        .insertInto("pluginAgentSettings")
        .values({
          ownerUserId: f.userId,
          pluginId,
          author,
          versionAuthors: { "1": author } as never,
          ...(options.decision ? { decision: options.decision } : {}),
        })
        .onConflict((c) =>
          c.columns(["ownerUserId", "pluginId"]).doUpdateSet({
            author,
            versionAuthors: { "1": author } as never,
            ...(options.decision ? { decision: options.decision } : {}),
          }),
        )
        .execute();
    } else if (options?.author === null) {
      await database
        .deleteFrom("pluginAgentSettings")
        .where("ownerUserId", "=", f.userId)
        .where("pluginId", "=", pluginId)
        .execute();
    }
    return pluginId;
  };

  const addCustomDevice = async (
    name: string,
    kind: "computer" | "phone",
    platform: "macos" | "windows" | "linux" | "ios",
  ) => {
    const deviceId = createId("device");
    await database
      .insertInto("devices")
      .values({
        id: deviceId,
        deploymentId: homeRow.deploymentId,
        kind,
        ownerKind: "user",
        ownerUserId: f.userId,
        name,
        platform,
        accessPolicy: compileDevicePolicy({
          main: false,
          off: false,
          shares: [],
          rules: {
            preset: "ask",
            ...(kind === "phone" ? { files: "refuse" as const } : {}),
            kept: { browser: false, runTasks: false, forwarding: false },
          },
        }) as never,
        accessPolicyRevision: 1,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .execute();
    return deviceId;
  };

  return {
    f,
    database,
    store,
    service,
    connections,
    plugins,
    accessAsk,
    setRule,
    run,
    context,
    homeDeviceId,
    proposeDirect,
    withdraw,
    approve,
    createConnection,
    installPlugin,
    addCustomDevice,
  };
}
