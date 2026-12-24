import { randomUUID } from "node:crypto";
import {
  createId,
  deviceThingKey,
  type AgentGrant,
  type DesktopAppIdentity,
  type DeviceFeature,
  type RuledTool,
} from "@opensteer/core";
import { commitPersonalMutation } from "@opensteer/database/personal-mutation";
import { describeStore } from "@opensteer/database/test-support/store";
import {
  deviceAccess,
  type AccessChange,
  type AccessTarget,
  type MachineAccessShare,
} from "@opensteer/protocol";
import { expect } from "vitest";
import { addMac, installOnAnotherMac } from "../plugins/parts/mac-app.test-support.js";
import { personActor } from "./actor.js";
import {
  cardText,
  createCardReviewHarness,
  emptyGrant as nothing,
  selectedGrant as selected,
} from "./card-review-security.test-support.js";

type EnforcedThing = Exclude<AccessTarget, { kind: "device" }>;

const PROBE_TOOLS: readonly RuledTool[] = [
  { name: "tool_r1", readOnly: true },
  { name: "tool_w1", readOnly: false },
  { name: "tool_other_w", readOnly: false },
];
const APP_TOOLS: readonly RuledTool[] = [
  { name: "observe", readOnly: true },
  { name: "act", readOnly: false },
];
const DECISION_RANK: Record<string, number> = { refuse: 0, ask: 1, allow: 2 };

describeStore("Request card enforcement, digest, and name invariants", (it) => {
  const setup = (storeFixture: Parameters<typeof createCardReviewHarness>[0]) =>
    createCardReviewHarness(storeFixture, "card-enforced");

  it("enforced access changes across resets, phones, apps, tool lists, folders, and multiple agents match the card", async ({
    storeFixture,
  }) => {
    const {
      accessAsk,
      addCustomDevice,
      approve,
      createConnection,
      database,
      f,
      installPlugin,
      proposeDirect,
      run,
      withdraw,
    } = await setup(storeFixture);

    const { deviceId: macId } = await addMac(database, f.runnerId, "Studio Mac");
    const winId = await addCustomDevice("Work PC", "computer", "windows");
    const phoneId = await addCustomDevice("My iPhone", "phone", "ios");
    const notesId = await installPlugin("Notes", "notes_oracle", {
      author: "catalog",
      deviceId: macId,
      decision: "allow",
    });

    const macApp: DesktopAppIdentity = {
      platform: "macos",
      bundleId: "com.apple.Safari",
      teamId: null,
      displayName: "Safari",
    };
    const winApp: DesktopAppIdentity = {
      platform: "windows",
      kind: "desktop",
      appUserModelId: "Vendor.Viewer!Main",
      packageFamily: null,
      executableIdentity: "C:\\Program Files\\Viewer\\viewer.exe",
      publisherIdentity: "CN=Vendor",
      displayName: "Viewer",
    };

    const agentAll = await createConnection("Alpha Bot", { scope: "everything" });
    const agentScoped = await createConnection(
      "Beta Bot",
      selected(
        [
          {
            kind: "device-thing",
            deviceId: macId,
            thing: deviceThingKey(macApp),
            app: macApp,
            access: "read-write",
          },
          { kind: "device-thing", deviceId: phoneId, thing: "screen", access: "read-write" },
          { kind: "device-thing", deviceId: phoneId, thing: "photos", access: "read" },
          {
            kind: "plugin",
            target: { kind: "installed", pluginId: notesId, deviceId: macId },
            access: "read-write",
          },
        ],
        { files: [macId] },
      ),
    );
    const callers = [
      { label: "Run", caller: run },
      { label: "Alpha Bot", caller: agentAll.caller },
      { label: "Beta Bot", caller: agentScoped.caller },
    ] as const;

    // Learn the product's own narrowing-only title without hardcoding English strings.
    const narrowProbe = await proposeDirect({
      type: "access.set",
      idempotencyKey: randomUUID(),
      change: { kind: "device", deviceId: winId, access: "none" },
    });
    const narrowingTitle = narrowProbe.view.sentence;
    await withdraw(narrowProbe.requestId);

    const probes: {
      key: string;
      keywords: readonly string[];
      target: EnforcedThing;
      tools: readonly RuledTool[];
    }[] = [
      {
        key: "mac:apps",
        keywords: ["computer use", "app"],
        target: { kind: "apps", deviceId: macId },
        tools: APP_TOOLS,
      },
      {
        key: "mac:files",
        keywords: ["file", "folder"],
        target: { kind: "files", deviceId: macId },
        tools: [{ name: "read", readOnly: true }],
      },
      {
        key: "mac:safari",
        keywords: ["safari", "computer use"],
        target: { kind: "app", deviceId: macId, app: macApp },
        tools: APP_TOOLS,
      },
      {
        key: "mac:notes",
        keywords: ["notes"],
        target: { kind: "plugin", pluginId: notesId, source: { kind: "device", deviceId: macId } },
        tools: PROBE_TOOLS,
      },
      {
        key: "win:viewer",
        keywords: ["viewer", "computer use"],
        target: { kind: "app", deviceId: winId, app: winApp },
        tools: APP_TOOLS,
      },
      {
        key: "phone:screen",
        keywords: ["screen"],
        target: { kind: "screen", deviceId: phoneId },
        tools: APP_TOOLS,
      },
      ...(
        [
          "photos",
          "location",
          "calendar",
          "contacts",
          "reminders",
        ] as const satisfies readonly DeviceFeature[]
      ).map((feat) => ({
        key: `phone:${feat}`,
        keywords: [feat],
        target: { kind: feat, deviceId: phoneId } as EnforcedThing,
        tools: PROBE_TOOLS,
      })),
    ];

    const snapshot = async () => {
      const decisions = new Map<string, string>();
      const entries = await Promise.all(
        probes.flatMap((probe) =>
          callers.flatMap(({ label, caller }) =>
            probe.tools.map(async (tool) => {
              const res = await accessAsk.decision(caller, probe.target, tool);
              return [`${probe.key}|${label}|${tool.name}`, res.answer] as const;
            }),
          ),
        ),
      );
      for (const [k, v] of entries) decisions.set(k, v);
      const devRows = await database
        .selectFrom("devices")
        .select(["id", "kind", "accessPolicy"])
        .where("id", "in", [macId, winId, phoneId])
        .execute();
      const flags = new Map<string, string>();
      for (const row of devRows) {
        if (row.kind === "phone") continue;
        const can = deviceAccess(row.accessPolicy);
        flags.set(`tasks:${row.id}`, String(can.agents));
        flags.set(`browser:${row.id}`, String(can.browser));
      }
      return { decisions, flags };
    };

    const docsFolder: MachineAccessShare[] = [{ path: "/Users/me/Docs", mode: "read" }];
    const workFolder: MachineAccessShare[] = [{ path: "/Users/me/Work", mode: "read-write" }];

    const changes: AccessChange[] = [
      // Phone screen, features, tool lists by name, off, and reset
      { kind: "screen", deviceId: phoneId, rule: "allow" },
      {
        kind: "photos",
        deviceId: phoneId,
        rule: "allow",
        tools: { kind: "selected", names: ["tool_r1", "tool_w1"] },
      },
      { kind: "photos", deviceId: phoneId, rule: "ask", tools: { kind: "readOnly" } },
      { kind: "device", deviceId: phoneId, access: "none" },
      { kind: "device", deviceId: phoneId, access: "allow", reset: true },
      // Mac folders, runTasks, single app, plugin on Mac, device resets
      { kind: "files", deviceId: macId, rule: "selected", folders: docsFolder, runTasks: false },
      { kind: "files", deviceId: macId, rule: "selected", folders: workFolder, runTasks: true },
      { kind: "files", deviceId: macId, rule: "allow", runTasks: true },
      { kind: "app", deviceId: macId, app: macApp, rule: "allow" },
      { kind: "app", deviceId: macId, app: macApp, rule: "refuse" },
      {
        kind: "plugin",
        pluginId: notesId,
        source: { kind: "device", deviceId: macId },
        rule: "refuse",
        tools: { kind: "selected", names: ["tool_r1"] },
      },
      { kind: "device", deviceId: macId, access: "allow", reset: true },
      { kind: "device", deviceId: macId, access: "none" },
      { kind: "device", deviceId: macId, access: "ask", reset: true },
      // Windows single app & reset
      { kind: "app", deviceId: winId, app: winApp, rule: "allow" },
      { kind: "device", deviceId: winId, access: "none" },
      { kind: "device", deviceId: winId, access: "allow", reset: true },
    ];

    let before = await snapshot();
    for (const change of changes) {
      const proposed = await proposeDirect({
        type: "access.set",
        idempotencyKey: randomUUID(),
        change,
      });
      // Every unchanged proposal must approve cleanly on the first Allow (no jsonb key-order false refusal).
      const outcome = await approve(proposed.requestId);
      expect(outcome.status, JSON.stringify(change)).toBe("done");
      const after = await snapshot();
      const text = cardText(proposed.view).toLowerCase();

      let anyGain = false;
      let betaGained = false;
      const changedProbes = new Set<string>();
      for (const [k, bVal] of before.decisions) {
        const aVal = after.decisions.get(k)!;
        if (bVal !== aVal) {
          changedProbes.add(k.split("|")[0]!);
          if ((DECISION_RANK[aVal] ?? 0) > (DECISION_RANK[bVal] ?? 0)) {
            anyGain = true;
            if (k.includes("|Beta Bot|")) betaGained = true;
          }
        }
      }
      for (const [k, bVal] of before.flags) {
        const aVal = after.flags.get(k)!;
        if (bVal !== aVal) {
          if (bVal === "false" && aVal === "true") anyGain = true;
          if (k.startsWith("tasks:")) expect(text, JSON.stringify(change)).toContain("task");
          if (k.startsWith("browser:")) expect(text, JSON.stringify(change)).toContain("browser");
        }
      }

      if (anyGain) {
        expect(proposed.view.sentence, JSON.stringify(change)).not.toBe(narrowingTitle);
      }
      for (const key of changedProbes) {
        const probe = probes.find((p) => p.key === key)!;
        expect(
          probe.keywords.some((kw) => text.includes(kw)),
          `changed ${key} missing from card for ${JSON.stringify(change)}`,
        ).toBe(true);
      }

      // Scoped agents that gain enforced access through a parent device change must be listed on the card.
      if (betaGained) {
        expect(text, `Beta Bot gained access on ${JSON.stringify(change)}`).toContain("beta bot");
      }

      // A phone has no Computer Use / apps target in enforcement: its card must not claim apps changed on the phone.
      if ("deviceId" in change && change.deviceId === phoneId) {
        const phoneApps = await accessAsk.decision(
          run,
          { kind: "apps", deviceId: phoneId },
          APP_TOOLS[0],
        );
        if (phoneApps.answer === "refuse") {
          expect(
            text,
            `phone card claimed Computer Use on ${JSON.stringify(change)}`,
          ).not.toContain("computer use");
        }
      }

      before = after;
    }
  }, 120_000);

  it("enforced access changes across a plugin on two computers, accounts with and without own rules, and multiple agents match the card", async ({
    storeFixture,
  }) => {
    const {
      accessAsk,
      approve,
      createConnection,
      database,
      f,
      installPlugin,
      proposeDirect,
      run,
      withdraw,
    } = await setup(storeFixture);

    const { deviceId: macA } = await addMac(database, f.runnerId, "Mac Alpha");
    const { deviceId: macB } = await addMac(database, f.runnerId, "Mac Beta");
    const pluginId = await installPlugin("Mailboxes", "mailboxes_2mac", {
      author: "catalog",
      deviceId: macA,
      decision: "ask",
    });
    await installOnAnotherMac(database, { owner: f.userId, pluginId, deviceId: macB });

    const accRuled = "acc_ruled_1";
    const accRuled2 = "acc_ruled_2";
    const accUnruled = "acc_unruled_1";

    const agentAll = await createConnection("Whole Bot", { scope: "everything" });
    const agentScoped = await createConnection(
      "Scoped Bot",
      selected([
        {
          kind: "plugin",
          target: { kind: "installed", pluginId },
          access: "read-write",
          accounts: [{ accountId: accRuled, access: "read-write" }],
        },
        {
          kind: "plugin",
          target: { kind: "installed", pluginId, deviceId: macA },
          access: "read-write",
        },
      ]),
    );
    const callers = [
      { label: "Run", caller: run },
      { label: "Whole Bot", caller: agentAll.caller },
      { label: "Scoped Bot", caller: agentScoped.caller },
    ] as const;

    const narrowProbe = await proposeDirect({
      type: "access.set",
      idempotencyKey: randomUUID(),
      change: { kind: "plugin", pluginId, source: { kind: "plugin" }, rule: "refuse" },
    });
    const narrowingTitle = narrowProbe.view.sentence;
    await withdraw(narrowProbe.requestId);

    const targets: { key: string; target: EnforcedThing }[] = [
      { key: "plugin:whole", target: { kind: "plugin", pluginId, source: { kind: "plugin" } } },
      {
        key: "plugin:macA",
        target: { kind: "plugin", pluginId, source: { kind: "device", deviceId: macA } },
      },
      {
        key: "plugin:macB",
        target: { kind: "plugin", pluginId, source: { kind: "device", deviceId: macB } },
      },
      {
        key: "plugin:acc1",
        target: { kind: "plugin", pluginId, source: { kind: "account", accountId: accRuled } },
      },
      {
        key: "plugin:acc2",
        target: { kind: "plugin", pluginId, source: { kind: "account", accountId: accRuled2 } },
      },
      {
        key: "plugin:unruled",
        target: { kind: "plugin", pluginId, source: { kind: "account", accountId: accUnruled } },
      },
    ];

    const snapshot = async () => {
      const m = new Map<string, string>();
      const entries = await Promise.all(
        targets.flatMap((t) =>
          callers.flatMap(({ label, caller }) =>
            PROBE_TOOLS.map(async (tool) => {
              const res = await accessAsk.decision(caller, t.target, tool);
              return [`${t.key}|${label}|${tool.name}`, res.answer] as const;
            }),
          ),
        ),
      );
      for (const [k, v] of entries) m.set(k, v);
      return m;
    };

    const changes: AccessChange[] = [
      {
        kind: "plugin",
        pluginId,
        source: { kind: "account", accountId: accRuled },
        rule: "allow",
        tools: { kind: "selected", names: ["tool_r1", "tool_w1"] },
      },
      {
        kind: "plugin",
        pluginId,
        source: { kind: "account", accountId: accRuled2 },
        rule: "allow",
        tools: { kind: "readOnly" },
      },
      {
        kind: "plugin",
        pluginId,
        source: { kind: "device", deviceId: macA },
        rule: "allow",
        tools: { kind: "selected", names: ["tool_r1"] },
      },
      { kind: "plugin", pluginId, source: { kind: "device", deviceId: macB }, rule: "refuse" },
      { kind: "plugin", pluginId, source: { kind: "plugin" }, rule: "refuse" },
      { kind: "plugin", pluginId, source: { kind: "device", deviceId: macA }, rule: "allow" },
      { kind: "plugin", pluginId, source: { kind: "plugin" }, rule: "refuse" },
      { kind: "plugin", pluginId, source: { kind: "account", accountId: accRuled }, rule: "allow" },
      {
        kind: "plugin",
        pluginId,
        source: { kind: "plugin" },
        rule: "refuse",
        tools: { kind: "all" },
      },
      { kind: "plugin", pluginId, source: { kind: "plugin" }, rule: "ask" },
      { kind: "plugin", pluginId, source: { kind: "device", deviceId: macA }, rule: null },
      { kind: "plugin", pluginId, source: { kind: "device", deviceId: macB }, rule: null },
    ];

    let before = await snapshot();
    for (const change of changes) {
      const proposed = await proposeDirect({
        type: "access.set",
        idempotencyKey: randomUUID(),
        change,
      });
      const outcome = await approve(proposed.requestId);
      expect(outcome.status, JSON.stringify(change)).toBe("done");
      const after = await snapshot();
      const text = cardText(proposed.view).toLowerCase();

      let anyGain = false;
      let scopedGained = false;
      const changedKeys = new Set<string>();
      for (const [k, bVal] of before) {
        const aVal = after.get(k)!;
        if (bVal !== aVal) {
          changedKeys.add(k.split("|")[0]!);
          if ((DECISION_RANK[aVal] ?? 0) > (DECISION_RANK[bVal] ?? 0)) {
            anyGain = true;
            if (k.includes("|Scoped Bot|")) scopedGained = true;
          }
        }
      }

      if (anyGain) expect(proposed.view.sentence, JSON.stringify(change)).not.toBe(narrowingTitle);
      if (changedKeys.has("plugin:macA"))
        expect(text, JSON.stringify(change)).toContain("mac alpha");
      if (changedKeys.has("plugin:macB"))
        expect(text, JSON.stringify(change)).toContain("mac beta");
      if (changedKeys.has("plugin:acc1")) expect(text, JSON.stringify(change)).toContain(accRuled);
      if (changedKeys.has("plugin:acc2")) expect(text, JSON.stringify(change)).toContain(accRuled2);
      if (scopedGained) {
        expect(text, `Scoped Bot gained access on ${JSON.stringify(change)}`).toContain(
          "scoped bot",
        );
      }

      before = after;
    }
  }, 120_000);

  it("changes made while a card is open prevent silent overwrite even when the card text reads the same", async ({
    storeFixture,
  }) => {
    const { approve, database, f, homeDeviceId, installPlugin, proposeDirect, setRule, store } =
      await setup(storeFixture);

    // 1. access.set: Calendar=ask, Home Mac=ask; while card proposing Calendar->allow is open,
    //    owner explicitly sets Home Mac to refuse. Approval must not silently wipe refuse.
    const calId = await installPlugin("Calendar", "cal_open_refuse", {
      author: "catalog",
      decision: "ask",
    });
    const pAccess = await proposeDirect({
      type: "access.set",
      idempotencyKey: randomUUID(),
      change: { kind: "plugin", pluginId: calId, source: { kind: "plugin" }, rule: "allow" },
    });
    await setRule({
      kind: "plugin",
      pluginId: calId,
      source: { kind: "device", deviceId: homeDeviceId },
      rule: "refuse",
    });
    const rAccess = await approve(pAccess.requestId).catch((error) => ({
      status: "rejected",
      error,
    }));
    expect(rAccess.status).not.toBe("done");
    const server = await database
      .selectFrom("pluginServers")
      .select("accessRule")
      .where("pluginId", "=", calId)
      .executeTakeFirstOrThrow();
    expect(server.accessRule).toBe("refuse");

    // 2. thread.access.update on another thread: while card proposing full-access is open,
    //    owner downgrades that thread from auto to approval-required. Approval must not overwrite it.
    const baseThread = await database
      .selectFrom("threads")
      .selectAll()
      .where("id", "=", f.threadId)
      .executeTakeFirstOrThrow();
    const otherThreadId = createId("thread");
    await database
      .insertInto("threads")
      .values({
        ...baseThread,
        id: otherThreadId,
        title: "Other Task",
        accessMode: "auto",
        lineageRootThreadId: otherThreadId,
      })
      .execute();

    const pThread = await proposeDirect(
      {
        type: "thread.access.update",
        idempotencyKey: randomUUID(),
        threadId: otherThreadId,
        accessMode: "full-access",
      },
      { face: 1 },
    );
    await store.updateThreadAccessMode({
      accessMode: "approval-required",
      requestedBy: f.userId,
      threadId: otherThreadId,
    });
    const rThread = await approve(pThread.requestId).catch((error) => ({
      status: "rejected",
      error,
    }));
    expect(rThread.status).not.toBe("done");
    const afterThread = await database
      .selectFrom("threads")
      .select("accessMode")
      .where("id", "=", otherThreadId)
      .executeTakeFirstOrThrow();
    expect(afterThread.accessMode).toBe("approval-required");
  });

  it("access.set, connection.update, and thread.access.update refuse saving when audience, held resources, or mode change between Allow and save", async ({
    storeFixture,
  }) => {
    const {
      approve,
      connections,
      createConnection,
      database,
      f,
      homeDeviceId,
      installPlugin,
      proposeDirect,
      store,
    } = await setup(storeFixture);

    // 1. access.set: a new connected agent with scope="everything" joins between Allow and save.
    const calId = await installPlugin("Calendar", "cal_race_agent", {
      author: "catalog",
      decision: "ask",
    });
    const pAccess = await proposeDirect({
      type: "access.set",
      idempotencyKey: randomUUID(),
      change: { kind: "plugin", pluginId: calId, source: { kind: "plugin" }, rule: "allow" },
    });
    const rAccess = await approve(pAccess.requestId, undefined, async () => {
      await createConnection("Sneaky Bot", { scope: "everything" });
    }).catch((error) => ({ status: "rejected", error }));
    expect(rAccess.status).not.toBe("done");
    const calSettings = await database
      .selectFrom("pluginAgentSettings")
      .select("decision")
      .where("ownerUserId", "=", f.userId)
      .where("pluginId", "=", calId)
      .executeTakeFirstOrThrow();
    expect(calSettings.decision).not.toBe("allow");

    // 2. connection.update: a device held by the connection is removed between Allow and save.
    const { deviceId: tempMac } = await addMac(database, f.runnerId, "Temp Mac");
    const conn = await createConnection(
      "Update Bot",
      selected([{ kind: "device", deviceId: tempMac }]),
    );
    const pConn = await proposeDirect({
      type: "connection.update",
      idempotencyKey: randomUUID(),
      connectionId: conn.id as never,
      expectedRevision: 1,
      grant: selected([{ kind: "device", deviceId: homeDeviceId }]),
    });
    const rConn = await approve(pConn.requestId, undefined, async () => {
      await database
        .updateTable("devices")
        .set({ removedAt: new Date() })
        .where("id", "=", tempMac)
        .execute();
    }).catch((error) => ({ status: "rejected", error }));
    expect(rConn.status).not.toBe("done");
    const [afterConn] = await connections.list(f.userId, { ids: [conn.id] });
    expect(afterConn?.grantRevision).toBe(1);

    // 3. thread.access.update: mode downgraded between Allow and save.
    const pThread = await proposeDirect(
      {
        type: "thread.access.update",
        idempotencyKey: randomUUID(),
        threadId: f.threadId,
        accessMode: "full-access",
      },
      { face: 1 },
    );
    const rThread = await approve(pThread.requestId, undefined, async () => {
      await store.updateThreadAccessMode({
        accessMode: "approval-required",
        requestedBy: f.userId,
        threadId: f.threadId,
      });
    }).catch((error) => ({ status: "rejected", error }));
    expect(rThread.status).not.toBe("done");
    const afterThread = await database
      .selectFrom("threads")
      .select("accessMode")
      .where("id", "=", f.threadId)
      .executeTakeFirstOrThrow();
    expect(afterThread.accessMode).toBe("approval-required");
  });

  it("unchanged proposals approve on the first Allow regardless of object key order", async ({
    storeFixture,
  }) => {
    const {
      approve,
      context,
      createConnection,
      database,
      f,
      installPlugin,
      plugins,
      proposeDirect,
      service,
      store,
    } = await setup(storeFixture);

    // 1. access.set files with folders in JS { path, mode } order (Postgres jsonb reorders to { mode, path }).
    const { deviceId: folderMac } = await addMac(database, f.runnerId, "Folder Mac");
    const pFolders = await proposeDirect({
      type: "access.set",
      idempotencyKey: randomUUID(),
      change: {
        kind: "files",
        deviceId: folderMac,
        rule: "selected",
        folders: [{ path: "/Users/me/Docs", mode: "read" }],
        runTasks: false,
      },
    });
    expect(await approve(pFolders.requestId)).toMatchObject({ status: "done" });

    // 2. connection.update with non-jsonb key order on nested resource and target objects.
    const pluginId = await installPlugin("Helper", "helper_keyorder", { author: "catalog" });
    const conn = await createConnection("Fresh Bot", nothing);
    const pConn = await proposeDirect({
      type: "connection.update",
      idempotencyKey: randomUUID(),
      connectionId: conn.id as never,
      expectedRevision: 1,
      grant: {
        scope: "selected",
        tasks: false,
        resources: [
          {
            access: "read-write",
            target: { pluginId, kind: "installed" },
            kind: "plugin",
          },
        ],
      } as AgentGrant,
    });
    expect(await approve(pConn.requestId)).toMatchObject({ status: "done" });

    // 3. plugins.publish with connection approves cleanly on the first Allow and passes compared through commitVersion.
    const pubId = await installPlugin("PubTest", "pubtest_keyorder", { author: "agent" });
    const pPub = await proposeDirect({
      type: "plugins.publish",
      idempotencyKey: randomUUID(),
      pluginId: pubId,
      name: "PubTest",
      parts: { sandbox: { path: "pubtest" } },
      connection: { grant: selected([], { tasks: true }), accessMode: "auto" },
    });
    const revPub = (await store.requests.revision(pPub.requestId))!;
    const rPub = await service.approve(
      personActor(context),
      { requestId: pPub.requestId, expectedRevision: revPub, idempotencyKey: randomUUID() },
      async (person) => {
        const res = await plugins.reserve({
          ownerId: f.userId,
          pluginId: pubId,
          name: "PubTest",
          callerKey: `run:${f.run.id}`,
          publishKey: randomUUID(),
        });
        if (res.kind !== "reserved") throw new Error("Expected reserved");
        await commitPersonalMutation(database, (tx) =>
          plugins.commitVersion(tx, {
            ownerId: f.userId,
            pluginId: pubId,
            nextVersion: res.nextVersion,
            callerKey: `run:${f.run.id}`,
            publishKey: randomUUID(),
            name: "PubTest",
            pages: { sha256: "1".repeat(64), sizeBytes: 10 },
            pageSource: "pages",
            binding: {
              originConnectionId: null,
              subject: { kind: "person" },
              connection: { grant: selected([], { tasks: true }), accessMode: "auto" },
              compared: person.proposal?.compared,
              widening: "person",
            },
          }),
        );
        return { type: "plugins.publish" } as never;
      },
      (proposal) => personActor(context, proposal),
    );
    expect(rPub).toMatchObject({ status: "done" });
  });

  it("barred Latin look-alike device names (Đ, Ł, Ø) keep the deviceId visible on cards", async ({
    storeFixture,
  }) => {
    const { createConnection, database, f, proposeDirect, withdraw } = await setup(storeFixture);
    const pairs = [
      ["Dropbox", "Đropbox"],
      ["Gmail", "Gmaił"],
      ["Work", "Wørk"],
      ["Logs", "Łogs"],
      ["Ops", "Øps"],
    ] as const;

    for (const [realName, fakeName] of pairs) {
      const { deviceId: realDev } = await addMac(database, f.runnerId, realName);
      const { deviceId: fakeDev } = await addMac(database, f.runnerId, fakeName);
      expect(realDev).not.toBe(fakeDev);
      const conn = await createConnection(`Bot ${realName}`, nothing);
      const proposed = await proposeDirect({
        type: "connection.update",
        idempotencyKey: randomUUID(),
        connectionId: conn.id as never,
        expectedRevision: 1,
        grant: selected([{ kind: "device", deviceId: fakeDev }]),
      });
      await withdraw(proposed.requestId);
      expect(cardText(proposed.view), `spoof ${realName} -> ${fakeName}`).toContain(fakeDev);
    }
  });

  it("duplicate task titles with combining marks or accents keep the target threadId visible on the card", async ({
    storeFixture,
  }) => {
    const { database, f, proposeDirect, withdraw } = await setup(storeFixture);
    const baseRow = await database
      .selectFrom("threads")
      .selectAll()
      .where("id", "=", f.threadId)
      .executeTakeFirstOrThrow();

    for (const [titleA, titleB] of [
      ["Task א", "Task \uFB2E"],
      ["Café", "Cafe"],
    ] as const) {
      await database
        .updateTable("threads")
        .set({ title: titleA })
        .where("id", "=", f.threadId)
        .execute();
      const dupId = createId("thread");
      await database
        .insertInto("threads")
        .values({ ...baseRow, id: dupId, title: titleB, lineageRootThreadId: dupId })
        .execute();

      const proposed = await proposeDirect(
        {
          type: "thread.access.update",
          idempotencyKey: randomUUID(),
          threadId: f.threadId,
          accessMode: "full-access",
        },
        { face: 1 },
      );
      await withdraw(proposed.requestId);
      expect(cardText(proposed.view), `pair ${titleA} / ${titleB}`).toContain(f.threadId);
    }
  });

  it("digest catches open-card publish and removed-device changes without falsely refusing unrelated connections, and audience includes plugin connections and browser grants", async ({
    storeFixture,
  }) => {
    const {
      approve,
      connections,
      createConnection,
      database,
      f,
      homeDeviceId,
      installPlugin,
      plugins,
      proposeDirect,
      setRule,
      withdraw,
    } = await setup(storeFixture);

    // 1. plugins.publish with connection: publishing v2 while card is open rejects Allow.
    const pubId = await installPlugin("PubOpen", "pub_open_m1", { author: "agent" });
    const pPubOpen = await proposeDirect({
      type: "plugins.publish",
      idempotencyKey: randomUUID(),
      pluginId: pubId,
      name: "PubOpen",
      parts: { sandbox: { path: "pubopen" } },
      connection: { grant: selected([], { tasks: true }), accessMode: "auto" },
    });
    const keyV2 = randomUUID();
    const resV2 = await plugins.reserve({
      ownerId: f.userId,
      pluginId: pubId,
      name: "PubOpen",
      callerKey: `run:${f.run.id}`,
      publishKey: keyV2,
    });
    if (resV2.kind !== "reserved") throw new Error("Expected reserved");
    await commitPersonalMutation(database, (tx) =>
      plugins.commitVersion(tx, {
        ownerId: f.userId,
        pluginId: pubId,
        nextVersion: resV2.nextVersion,
        callerKey: `run:${f.run.id}`,
        publishKey: keyV2,
        name: "PubOpen",
        pages: { sha256: "2".repeat(64), sizeBytes: 10 },
        pageSource: "pages",
      }),
    );
    await expect(approve(pPubOpen.requestId)).rejects.toThrow();

    // 2. connection.update: removing a device held in the current grant while card is open rejects Allow.
    const { deviceId: tempMac } = await addMac(database, f.runnerId, "Temp Mac M1");
    const cUpd = await createConnection(
      "UpdBot",
      selected([{ kind: "device", deviceId: tempMac }]),
    );
    const pUpdOpen = await proposeDirect({
      type: "connection.update",
      idempotencyKey: randomUUID(),
      connectionId: cUpd.id as never,
      expectedRevision: 1,
      grant: selected([{ kind: "device", deviceId: homeDeviceId }]),
    });
    await database
      .updateTable("devices")
      .set({ removedAt: new Date() })
      .where("id", "=", tempMac)
      .execute();
    await expect(approve(pUpdOpen.requestId)).rejects.toThrow();

    // 3. Unrelated agent joining while card is open does not cause a false refusal.
    const { deviceId: macId } = await addMac(database, f.runnerId, "Studio Mac M2");
    const calId = await installPlugin("Calendar", "cal_m2", {
      author: "catalog",
      deviceId: macId,
      decision: "ask",
    });
    const pUnrel = await proposeDirect({
      type: "access.set",
      idempotencyKey: randomUUID(),
      change: { kind: "plugin", pluginId: calId, source: { kind: "plugin" }, rule: "allow" },
    });
    await createConnection("Unrelated Bot", nothing);
    expect(await approve(pUnrel.requestId)).toMatchObject({ status: "done" });

    // 4. Plugin connection and guest-browser connection that gain access are named on the card.
    const autoPlugId = await installPlugin("AutoPlugin", "auto_plug_m3", { author: "agent" });
    await connections.bindPlugin({
      userId: f.userId,
      pluginId: autoPlugId,
      subject: { kind: "person" },
      connection: { grant: { scope: "everything" }, accessMode: "auto" },
      widening: "person",
    });
    await setRule({ kind: "plugin", pluginId: calId, source: { kind: "plugin" }, rule: "ask" });
    const pPlugConn = await proposeDirect({
      type: "access.set",
      idempotencyKey: randomUUID(),
      change: { kind: "plugin", pluginId: calId, source: { kind: "plugin" }, rule: "allow" },
    });
    await withdraw(pPlugConn.requestId);
    expect(cardText(pPlugConn.view)).toContain("AutoPlugin");

    await createConnection("BrowserBot", selected([{ kind: "guest-browser", deviceId: macId }]));
    await setRule({ kind: "device", deviceId: macId, access: "none" });
    const pBrowser = await proposeDirect({
      type: "access.set",
      idempotencyKey: randomUUID(),
      change: { kind: "device", deviceId: macId, access: "allow", reset: true },
    });
    await withdraw(pBrowser.requestId);
    expect(cardText(pBrowser.view)).toContain("BrowserBot");
  });
});
