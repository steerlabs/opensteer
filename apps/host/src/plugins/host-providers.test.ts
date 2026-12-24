import { isComputerAppDefinition } from "@opensteer/integration-core";
import { createId } from "@opensteer/core";
import { deviceDefinitions } from "@opensteer/integration-catalog/devices";
import { localToolFilesKey } from "@opensteer/integration-core/local-mcp";
import { DeviceAccessRefusal } from "../administration/device-access.js";
import { OperationOutcomeUnknown } from "../agent-work/agent-work-service.js";
import { thingSubject } from "../mcp/device-things.test-support.js";
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
} from "kysely";
import { expect, it, vi } from "vitest";
import { HostProviders, type HostProvidersOptions } from "./host-providers.js";
import { callTurnsOn } from "./plugin-decision.js";
import { localToolGone } from "./target-blocked.js";
import { localNamespace, localToolPath, localToolVersion } from "./provider-names.js";

const owner = createId("user");
const computerId = createId("runner");
const pluginId = "app_11111111-1111-4111-8111-111111111111";
const transportId = "isv_22222222-2222-4222-8222-222222222222";
const context = { caller: "test-run", mode: "automatic" } as const;

it.each(["start", "launch", "attach"] as const)(
  "uses the same engine provider and tool call for %s placements",
  async (kind) => {
    const generation = {
      owner,
      pluginId,
      runnerId: computerId,
      version: 2,
      generation: 4,
      descriptor: { kind, transportId },
    };
    const placer = {
      installationId: pluginId,
      version: generation.version,
      computerId,
      generation: generation.generation,
      desiredState: "running",
      lastError: null,
      answers: true,
      asks: [],
    };
    const read = {
      installationId: pluginId,
      pluginId,
      version: generation.version,
      generation: generation.generation,
      name: "read",
      title: "Read",
      description: "Read a value",
      annotations: { readOnlyHint: true },
      inputSchema: { type: "object" },
      outputSchema: null,
      definitionNames: [],
    };
    const reply = {
      content: [
        { type: "text", text: "Report" },
        { type: "image", data: "aW1hZ2U=", mimeType: "image/png" },
        { type: "resource", resource: { uri: "fixture:///report", text: "Attached" } },
      ],
      structuredContent: { rows: 2 },
    };
    const call = vi.fn(async () => reply);
    // Its version is replaced just as the first call looks for it, which is looked at once more.
    let replaced = true;
    const otherId = "srv_33333333-3333-4333-8333-333333333333";
    const other = { ...placer, installationId: otherId, computerId: "other" };
    let onlyOther = false;
    const inventory = vi.fn(async () => ({
      items: [
        {
          id: pluginId,
          name: "Runner report",
          namespace: "runner-report",
          version: 2,
          access: "all",
          sandbox: kind === "start",
          server: true,
          transportId,
          placement: onlyOther ? other : placer,
          installations: onlyOther ? [other] : kind === "start" ? [placer] : [placer, other],
        },
      ],
    }));
    const definitions = vi.fn();
    const providers = new HostProviders({
      devices: { features: async () => [] },
      authority: { caller: () => ({ kind: "run", userId: owner, key: context.caller }) },
      plugins: { inventoryPage: inventory },
      serverStore: {
        tools: async () => [read, { ...read, installationId: otherId }],
        toolDefinitions: definitions,
      },
      servers: {
        generation: async (_owner: string, id: string) => {
          if (replaced) {
            replaced = false;
            return null;
          }
          return id === pluginId
            ? generation
            : { ...generation, installationId: id, runnerId: "other" };
        },
        availability: async () => {},
        mcp: { call },
      },
    } as unknown as HostProvidersOptions);
    const [provider] = await providers.providers(context);
    expect(provider).toMatchObject({
      id: `app_server_${transportId}`,
      ...(kind === "start" ? { componentOf: pluginId, slug: "runner-report" } : {}),
      tools: [{ name: "read", readOnly: true }],
    });
    expect(inventory).toHaveBeenCalledOnce();
    expect(definitions).not.toHaveBeenCalled();
    await expect(
      providers.providerCall(
        {
          ...context,
          execution: "test-execution",
          plugin: provider!.id,
          tool: "read",
          version: localToolVersion(provider!, provider!.tools[0]!),
          input: {},
        },
        AbortSignal.timeout(5_000),
        async () => ({ action: "decline" }),
      ),
    ).resolves.toEqual({
      kind: "mcp",
      result: reply,
    });
    expect(call).toHaveBeenCalledWith(
      expect.objectContaining({ server: generation, name: "read", effect: "read" }),
    );
    // It was allowed for another tool than the one that is there: that one is not called.
    await expect(
      providers.providerCall(
        {
          ...context,
          execution: "changed",
          plugin: provider!.id,
          tool: "read",
          version: "dpl_listed_earlier",
          input: {},
        },
        AbortSignal.timeout(5_000),
        async () => ({ action: "decline" }),
      ),
    ).resolves.toEqual({ kind: "blocked", blocked: localToolGone });
    expect(call).toHaveBeenCalledOnce();
    // A restart between reading the tools and finding the process cannot use the old catalogue.
    const allowed = localToolVersion(provider!, provider!.tools[0]!);
    generation.generation++;
    await expect(
      providers.providerCall(
        {
          ...context,
          execution: "stale",
          plugin: provider!.id,
          tool: "read",
          version: allowed,
          input: {},
        },
        AbortSignal.timeout(5_000),
        async () => ({ action: "decline" }),
      ),
    ).resolves.toEqual({ kind: "blocked", blocked: localToolGone });
    expect(call).toHaveBeenCalledOnce();
    // Once its tools are read again, the same one is what was allowed, and a changed one is not.
    placer.generation = generation.generation;
    other.generation = generation.generation;
    read.generation = generation.generation;
    const now = async (index = 0) => {
      const listed = (await providers.providers(context))[index]!;
      return localToolVersion(listed, listed.tools[0]!);
    };
    expect(await now()).toBe(allowed);
    read.annotations.readOnlyHint = false;
    expect(await now()).not.toBe(allowed);
    read.annotations.readOnlyHint = true;
    if (kind !== "start") {
      await providers.providerCall(
        {
          ...context,
          execution: "other",
          plugin: `app_server_${otherId}`,
          tool: "read",
          version: await now(1),
          input: {},
        },
        AbortSignal.timeout(5000),
        async () => ({ action: "decline" }),
      );
      expect(call).toHaveBeenLastCalledWith(
        expect.objectContaining({
          server: expect.objectContaining({ installationId: otherId, runnerId: "other" }),
        }),
      );
      onlyOther = true;
      const moved = await providers.providers(context);
      expect(moved.map((p) => p.id)).toEqual([provider!.id]);
      // The name stays, the computer does not: what was allowed on the first goes to no other.
      const sole = (version: string) =>
        providers.providerCall(
          {
            ...context,
            execution: "sole",
            plugin: provider!.id,
            tool: "read",
            version,
            input: {},
          },
          AbortSignal.timeout(5000),
          async () => ({ action: "decline" }),
        );
      const calls = call.mock.calls.length;
      expect(await sole(allowed)).toEqual({ kind: "blocked", blocked: localToolGone });
      expect(call).toHaveBeenCalledTimes(calls);
      await sole(await now());
      expect(call).toHaveBeenCalledTimes(calls + 1);
      expect(call).toHaveBeenLastCalledWith(
        expect.objectContaining({
          server: expect.objectContaining({ installationId: otherId, runnerId: "other" }),
        }),
      );
    }
  },
);

it("returns an outcome_unknown blocker to sandbox code after an unconfirmed iPhone write", async () => {
  const definition = deviceDefinitions.find(({ id }) => id === "calendar")!;
  if (!isComputerAppDefinition(definition)) throw new Error("Expected a device feature");
  const subject = thingSubject({
    deviceId: createId("device"),
    deviceName: "Test iPhone",
    platform: "ios",
    thing: "calendar",
    rule: "allow",
  });
  const error = new OperationOutcomeUnknown("The iPhone did not confirm this write.");
  const callFeature = vi.fn(async () => {
    throw error;
  });
  const providers = new HostProviders({
    devices: {
      features: async () => [
        {
          subject,
          name: "Calendar on Test iPhone",
          definition,
          operations: definition.config.operations.map((operation) => ({ operation })),
        },
      ],
      callFeature,
    },
    authority: {
      caller: () => ({
        kind: "run",
        userId: owner,
        key: context.caller,
        thread: { id: createId("thread") },
      }),
    },
    plugins: { inventoryPage: async () => ({ items: [] }) },
  } as unknown as HostProvidersOptions);
  const [provider] = await providers.providers(context);
  await expect(
    providers.providerCall(
      {
        ...context,
        execution: "test-execution",
        plugin: provider!.id,
        tool: "create_event",
        version: localToolVersion(
          provider!,
          provider!.tools.find((entry) => entry.name === "create_event")!,
        ),
        input: {},
      },
      AbortSignal.timeout(5_000),
      async () => ({ action: "decline" }),
    ),
  ).resolves.toEqual({
    kind: "blocked",
    blocked: {
      code: "outcome_unknown",
      message: error.message,
      next: "Check current state before repeating the write.",
    },
  });
  expect(callFeature).toHaveBeenCalledOnce();
});

it("finds what a path names although the person refused it, and nothing that is not installed", async () => {
  const server = {
    id: pluginId,
    name: "Calendar",
    namespace: null,
    version: 1,
    access: "off",
    sandbox: false,
    server: true,
    transportId: null,
    installations: [
      {
        installationId: pluginId,
        version: 1,
        generation: 1,
        computerId,
        accessRule: "refuse",
        answers: true,
        asks: [],
      },
    ],
  };
  const refusal = vi.fn(async () => ({
    code: "access_denied",
    message: "Not allowed.",
    next: "Continue without it.",
    access: { because: "rule" },
  }));
  const features = vi.fn(async () => []);
  const providers = new HostProviders({
    devices: { features },
    authority: { caller: () => ({ kind: "run", userId: owner, key: context.caller }), refusal },
    plugins: { inventoryPage: async () => ({ items: [server] }) },
    serverStore: {
      tools: async () => [
        { installationId: pluginId, version: 1, name: "create_event", annotations: {} },
      ],
    },
  } as unknown as HostProvidersOptions);
  const caller = { kind: "run", userId: owner } as never;
  const plugin = `app_server_${pluginId}`;
  const slug = localNamespace("calendar", plugin);
  expect(await providers.providers(context)).toEqual([]);
  const named = { plugin, name: "Calendar", version: expect.stringMatching(/^dpl_/u) };
  const tool = { name: "create_event", readOnly: false };
  // As an agent writes it, and as the engine names it in its own message.
  for (const path of [localToolPath(slug, "create_event"), `${slug}.create_event`])
    expect(await providers.named(caller, path)).toEqual({ ...named, tool });
  expect(await providers.named(caller, localToolPath(slug))).toEqual(named);
  for (const path of [localToolPath(slug, "gone"), "tools.other.create_event", `${slug}x.gone`])
    expect(await providers.named(caller, path)).toBeUndefined();
  expect(features).toHaveBeenLastCalledWith(owner, null, false, undefined, true);
  // A call that gets here after the refusal says so too, and reaches no Mac.
  expect(
    await providers.providerCall(
      {
        ...context,
        execution: "late",
        plugin,
        tool: "create_event",
        version: "dpl_listed_earlier",
        input: {},
      },
      AbortSignal.timeout(5_000),
      async () => ({ action: "decline" }),
    ),
  ).toEqual({ kind: "blocked", blocked: await refusal() });
});

it.each(["run", "connection"] as const)(
  "tells a %s that a Mac app is off in macOS until it said otherwise, and leaves the call to the app",
  async (kind) => {
    const bundleId = "com.opensteer.plugin.calendar";
    const placement = {
      installationId: pluginId,
      version: 1,
      generation: 1,
      computerId,
      desiredState: "running",
      lastError: null,
      deviceId: "dev_studio",
      deviceName: "Studio Mac",
      answers: true,
      asks: ["calendars", "contacts"],
      permissions: null as Record<string, string> | null,
    };
    // The Home has version 2, which this Mac has not taken over yet.
    const plugin = {
      id: pluginId,
      name: "Calendar",
      namespace: null,
      version: 2,
      access: "all",
      sandbox: false,
      server: true,
      serverKind: "app",
      transportId: null,
      installations: [placement],
    };
    const result = {
      isError: true,
      content: [{ type: "text", text: "Calendar is off." }],
      structuredContent: {
        error: {
          code: "permission-required",
          message: "Calendar is off.",
          permission: "calendars",
        },
      },
    };
    const call = vi.fn(async () => result);
    const generation = vi.fn(async () => ({
      generation: 1,
      runnerId: computerId,
      descriptor: { kind: "app", launch: { bundleId, name: "Opensteer Calendar" } },
    }));
    const providers = new HostProviders({
      devices: { features: async () => [], deviceLink: (id: string) => `https://home/${id}` },
      authority: {
        caller: () => ({ kind, userId: owner, key: context.caller }),
        direct: () => ({ operation: { bindingId: "test-binding" } }),
      },
      plugins: { inventoryPage: async () => ({ items: [plugin] }) },
      serverStore: {
        tools: async () => [
          {
            installationId: pluginId,
            // Those of the version the Mac has.
            version: placement.version,
            generation: 1,
            name: "list_events",
            title: "List events",
            description: "",
            annotations: { readOnlyHint: true },
            inputSchema: { type: "object" },
            outputSchema: null,
            definitionNames: [],
          },
        ],
      },
      servers: { generation, availability: async () => {}, mcp: { call } },
    } as unknown as HostProvidersOptions);
    const listed = async () => (await providers.providers(context))[0]!;
    const next =
      kind === "run"
        ? callTurnsOn
        : "Tell the person to turn it on at https://home/dev_studio, then try again.";
    expect(await listed()).toMatchObject({
      needs: {
        code: "permission_required",
        message: "Calendar is off in macOS on Studio Mac. It needs Calendar, Contacts.",
        next,
      },
      tools: [{ name: "list_events" }],
    });
    expect((await listed()).blocked).toBeUndefined();

    // The app knows better than what was last said, so it is asked, and its words are passed on.
    const answer = await providers.providerCall(
      {
        ...context,
        execution: "one",
        plugin: (await listed()).id,
        tool: "list_events",
        version: localToolVersion(await listed(), (await listed()).tools[0]!),
        input: {},
      },
      AbortSignal.timeout(5_000),
      async () => ({ action: "decline" }),
    );
    expect(call).toHaveBeenCalledOnce();
    expect(generation).toHaveBeenCalledWith(owner, pluginId, 1);
    expect(answer).toMatchObject({
      kind: "blocked",
      blocked: { code: "permission_required", message: "Calendar is off." },
    });

    // What only another version asks for is not needed here.
    placement.permissions = { calendars: "granted", contacts: "denied" };
    placement.asks = ["calendars"];
    expect((await listed()).needs).toBeUndefined();
    // One that asks for both says which macOS still refuses.
    placement.asks = ["calendars", "contacts"];
    expect((await listed()).needs).toMatchObject({
      message: "Calendar is off in macOS on Studio Mac. It needs Contacts.",
    });
    placement.permissions = { calendars: "granted", contacts: "granted" };
    expect((await listed()).needs).toBeUndefined();
  },
);

it("wakes only the computer a call names, for the tool that was allowed there", async () => {
  const mac = createId("runner");
  const macCopy = "srv_33333333-3333-4333-8333-333333333333";
  const cloud = { asleep: true, generation: 4, description: "Saves a note." };
  const at = (installationId: string, computer: string, deviceName: string) => ({
    installationId,
    version: 1,
    generation: computer === mac ? 4 : cloud.generation,
    computerId: computer,
    desiredState: "running",
    lastError: null,
    deviceName,
    answers: true,
    asks: [],
  });
  const installations = () => [at(pluginId, computerId, "Ubuntu"), at(macCopy, mac, "Studio Mac")];
  const call = vi.fn(async (_call: unknown) => ({ content: [{ type: "text", text: "Saved" }] }));
  let away: string | null = null;
  /** What its server offers once its computer is up and has started it again. */
  let restarted = cloud.description;
  const wake = vi.fn(async ({ signal }: { signal: AbortSignal }) => {
    signal.throwIfAborted();
    if (away) return away;
    Object.assign(cloud, {
      asleep: false,
      generation: cloud.generation + 1,
      description: restarted,
    });
    return null;
  });
  // Every transaction finds the Home's one row and does nothing else.
  const database = new Kysely({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new DummyDriver(),
      createIntrospector: (db) => new PostgresIntrospector(db),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
    plugins: [
      {
        transformQuery: ({ node }) => node,
        transformResult: async () => ({ rows: [{ deploymentId: createId("deployment") }] }),
      },
    ],
  });
  const providers = new HostProviders({
    devices: { features: async () => [] },
    authority: {
      caller: () => ({ kind: "run", userId: owner, key: context.caller }),
      authorize: async () => ({ allowed: true }),
    },
    plugins: {
      inventoryPage: async () => ({
        items: [
          {
            id: pluginId,
            name: "Notes",
            namespace: null,
            version: 1,
            access: "all",
            sandbox: false,
            server: true,
            serverKind: "launch",
            transportId: null,
            installations: installations(),
          },
        ],
      }),
    },
    serverStore: {
      database,
      tools: async () =>
        installations().map(({ installationId, generation }) => ({
          installationId,
          version: 1,
          generation,
          name: "save",
          title: "Save",
          description: installationId === pluginId ? cloud.description : "Saves a note.",
          annotations: { [localToolFilesKey]: "send" },
          inputSchema: { type: "object" },
          outputSchema: null,
          definitionNames: [],
        })),
    },
    servers: {
      generation: async (_owner: string, id: string) => {
        const { computerId: runnerId, ...row } = installations().find(
          ({ installationId }) => installationId === id,
        )!;
        return { ...row, runnerId, descriptor: { kind: "launch" } };
      },
      // Both sleep. Only a computer that a call wakes reads as one that is there.
      availability: async (runner: string, _kind: string, _tx: unknown, awake: boolean) => {
        if (!awake && (runner === mac || cloud.asleep))
          throw new DeviceAccessRefusal(
            "device-asleep",
            createId("device"),
            "agents",
            runner === mac ? "Studio Mac" : "Ubuntu",
          );
      },
      settled: () => !cloud.asleep,
      mcp: { call },
    },
    wakes: { wakes: (runner: string) => runner === computerId && cloud.asleep, wake },
  } as unknown as HostProvidersOptions);

  const [ubuntu, studio] = await providers.providers(context);
  expect(ubuntu).toMatchObject({ name: "Notes on Ubuntu", tools: [{ name: "save" }] });
  expect(ubuntu).not.toHaveProperty("blocked");
  expect(studio).toMatchObject({
    name: "Notes on Studio Mac",
    blocked: { code: "computer_asleep" },
  });
  const save = (
    provider: typeof ubuntu,
    { signal = AbortSignal.timeout(5_000), input = {} as Record<string, string[]> } = {},
  ) =>
    providers.providerCall(
      {
        ...context,
        execution: "save",
        plugin: provider!.id,
        tool: "save",
        version: localToolVersion(provider!, provider!.tools[0]!),
        input,
      },
      signal,
      async () => ({ action: "decline" }),
    );
  expect(await save(studio)).toMatchObject({
    kind: "blocked",
    blocked: { code: "computer_asleep" },
  });
  // Files that can't travel are no reason to wake it either.
  expect(await save(ubuntu, { input: { files: ["note.txt"] } })).toMatchObject({
    kind: "blocked",
    blocked: { message: expect.stringContaining("Files move only inside a task.") },
  });
  // Looking woke nothing, nor did the call to the Mac.
  expect(wake).not.toHaveBeenCalled();

  away = "Ubuntu was asked to wake and is not connected yet. Try again in a minute.";
  expect(await save(ubuntu)).toEqual({
    kind: "blocked",
    blocked: { code: "computer_offline", message: away, next: "Other work can continue." },
  });
  away = null;
  // One who stops waiting is told that nothing was sent, not that the outcome is unknown.
  expect(await save(ubuntu, { signal: AbortSignal.abort() })).toMatchObject({
    kind: "blocked",
    blocked: { code: "computer_offline", message: expect.stringContaining("Nothing was sent.") },
  });
  expect(call).not.toHaveBeenCalled();

  // Its server started again as its computer woke: the same tool goes on, there and once.
  expect(await save(ubuntu)).toEqual({ kind: "value", value: "Saved" });
  expect(wake).toHaveBeenLastCalledWith(
    expect.objectContaining({ runnerId: computerId, ownerId: owner }),
  );
  expect(call).toHaveBeenCalledOnce();
  expect(call).toHaveBeenCalledWith(
    expect.objectContaining({
      server: expect.objectContaining({ runnerId: computerId, generation: 5 }),
    }),
  );

  // Another tool under the same name does not get the call that was allowed for the first.
  cloud.asleep = true;
  restarted = "Deletes a note.";
  expect(await save(ubuntu)).toEqual({ kind: "blocked", blocked: localToolGone });
  expect(wake).toHaveBeenCalledTimes(4);
  expect(call).toHaveBeenCalledOnce();
});
