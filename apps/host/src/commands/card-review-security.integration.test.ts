import { accessRequestView } from "@opensteer/client/access";
import { randomUUID } from "node:crypto";
import { agentGrantAccess, createId, deviceThingKey } from "@opensteer/core";
import { admitCommand, commandSubject, effectivePluginRule } from "@opensteer/database";
import { commitPersonalMutation } from "@opensteer/database/personal-mutation";
import { describeStore } from "@opensteer/database/test-support/store";
import { compileDevicePolicy, deviceAccess, type AccessView } from "@opensteer/protocol";
import { expect } from "vitest";
import { AccessAsk } from "../access/access-ask.js";
import { addMac } from "../plugins/parts/mac-app.test-support.js";
import {
  cardFace,
  cardText,
  createCardReviewHarness,
  emptyGrant as nothing,
  selectedGrant as selected,
} from "./card-review-security.test-support.js";

describeStore("Request card security invariants", (it) => {
  const setup = (storeFixture: Parameters<typeof createCardReviewHarness>[0]) =>
    createCardReviewHarness(storeFixture, "sec-card");

  it("thread.access.update distinguishes different target access modes on live and narrowed cards", async ({
    storeFixture,
  }) => {
    const { createConnection, database, f, proposeDirect, withdraw } = await setup(storeFixture);
    await database
      .updateTable("threads")
      .set({ accessMode: "full-access" })
      .where("id", "=", f.threadId)
      .execute();
    const agent = await createConnection("Helper Bot", { scope: "everything" }, "auto");
    const cmdToAsk = {
      type: "thread.access.update" as const,
      idempotencyKey: randomUUID(),
      threadId: f.threadId,
      accessMode: "approval-required" as const,
    };
    const cmdToAuto = {
      type: "thread.access.update" as const,
      idempotencyKey: randomUUID(),
      threadId: f.threadId,
      accessMode: "auto" as const,
    };
    const admAsk = await admitCommand(database, {
      ownerUserId: f.userId,
      subject: commandSubject(`connection:${agent.id}`),
      command: cmdToAsk,
    });
    const admAuto = await admitCommand(database, {
      ownerUserId: f.userId,
      subject: commandSubject(`connection:${agent.id}`),
      command: cmdToAuto,
    });
    expect(admAsk.answer).toBe("ask");
    expect(admAuto.answer).toBe("ask");

    const liveAsk = await proposeDirect(cmdToAsk, { face: admAsk.face });
    await withdraw(liveAsk.requestId);
    const liveAuto = await proposeDirect(cmdToAuto, { face: admAuto.face });
    await withdraw(liveAuto.requestId);
    expect(cardFace(liveAsk.view)).not.toEqual(cardFace(liveAuto.view));

    const narrowAsk = await proposeDirect(cmdToAsk, { face: 0 });
    await withdraw(narrowAsk.requestId);
    const narrowAuto = await proposeDirect(cmdToAuto, { face: 0 });
    await withdraw(narrowAuto.requestId);
    expect(cardFace(narrowAsk.view)).not.toEqual(cardFace(narrowAuto.view));
  });

  it("plugin grant with accounts does not hide no-account tool access when accounts omit their own tools", async ({
    storeFixture,
  }) => {
    const { createConnection, installPlugin, proposeDirect, withdraw } = await setup(storeFixture);
    const pluginId = await installPlugin("Gmail", "gmail_no_acc", { author: "catalog" });
    const conn = await createConnection("Bot", nothing);

    const grantWithoutOwnTools = selected([
      {
        kind: "plugin",
        target: { kind: "installed", pluginId },
        access: "read-write",
        tools: ["send_mail"],
        accounts: [{ accountId: "acc_work", access: "read-write" }],
      },
    ]);
    const grantWithOwnTools = selected([
      {
        kind: "plugin",
        target: { kind: "installed", pluginId },
        access: "read-write",
        tools: ["send_mail"],
        accounts: [{ accountId: "acc_work", access: "read-write", tools: ["send_mail"] }],
      },
    ]);

    expect(
      agentGrantAccess(
        grantWithoutOwnTools,
        { kind: "plugin", target: { kind: "installed", pluginId } },
        { name: "send_mail", readOnly: false },
      ),
    ).toBe("read-write");

    const c1 = await proposeDirect({
      type: "connection.update",
      idempotencyKey: randomUUID(),
      connectionId: conn.id as never,
      expectedRevision: 1,
      grant: grantWithoutOwnTools,
    });
    await withdraw(c1.requestId);
    const c2 = await proposeDirect({
      type: "connection.update",
      idempotencyKey: randomUUID(),
      connectionId: conn.id as never,
      expectedRevision: 1,
      grant: grantWithOwnTools,
    });
    await withdraw(c2.requestId);

    const showsPluginAccessRow = c1.view.rows.some(
      (r) => r.path === "/grant/resources/0/access" && r.value !== null,
    );
    expect(showsPluginAccessRow || c1.view.lines.length >= c2.view.lines.length).toBe(true);
  });

  it("empty files[], mismatched expectedRevision, and empty tools[] keep differing values visible", async ({
    storeFixture,
  }) => {
    const { createConnection, installPlugin, proposeDirect, withdraw } = await setup(storeFixture);
    const pluginId = await installPlugin("Notes", "notes_empty", { author: "catalog" });
    const conn = await createConnection("Bot", nothing);

    const emptyFiles = await proposeDirect({
      type: "connection.update",
      idempotencyKey: randomUUID(),
      connectionId: conn.id as never,
      expectedRevision: 1,
      grant: { scope: "selected", tasks: false, resources: [], files: [] },
    });
    await withdraw(emptyFiles.requestId);
    const noFiles = await proposeDirect({
      type: "connection.update",
      idempotencyKey: randomUUID(),
      connectionId: conn.id as never,
      expectedRevision: 1,
      grant: { scope: "selected", tasks: false, resources: [] },
    });
    await withdraw(noFiles.requestId);
    expect(cardFace(emptyFiles.view)).not.toEqual(cardFace(noFiles.view));

    const badRev = await proposeDirect({
      type: "connection.update",
      idempotencyKey: randomUUID(),
      connectionId: conn.id as never,
      expectedRevision: 99,
      grant: { scope: "selected", tasks: false, resources: [] },
    });
    await withdraw(badRev.requestId);
    expect(cardFace(badRev.view)).not.toEqual(cardFace(noFiles.view));

    const emptyToolsRW = await proposeDirect({
      type: "connection.update",
      idempotencyKey: randomUUID(),
      connectionId: conn.id as never,
      expectedRevision: 1,
      grant: selected([
        {
          kind: "plugin",
          target: { kind: "installed", pluginId },
          access: "read-write",
          tools: [],
        },
      ]),
    });
    await withdraw(emptyToolsRW.requestId);
    const emptyToolsR = await proposeDirect({
      type: "connection.update",
      idempotencyKey: randomUUID(),
      connectionId: conn.id as never,
      expectedRevision: 1,
      grant: selected([
        { kind: "plugin", target: { kind: "installed", pluginId }, access: "read", tools: [] },
      ]),
    });
    await withdraw(emptyToolsR.requestId);
    expect(cardFace(emptyToolsRW.view)).not.toEqual(cardFace(emptyToolsR.view));
  });

  it("swapping read-write across two same-named devices produces distinct cards", async ({
    storeFixture,
  }) => {
    const { createConnection, database, f, proposeDirect, withdraw } = await setup(storeFixture);
    const { deviceId: mac1 } = await addMac(database, f.runnerId, "Studio Mac");
    const { deviceId: mac2 } = await addMac(database, f.runnerId, "Studio Mac");
    const before = selected([
      { kind: "device-thing", deviceId: mac1, thing: "screen", access: "read" },
      { kind: "device-thing", deviceId: mac2, thing: "screen", access: "read" },
    ]);
    const conn = await createConnection("Same Bot", before);

    const grantA = selected([
      { kind: "device-thing", deviceId: mac1, thing: "screen", access: "read-write" },
      { kind: "device-thing", deviceId: mac2, thing: "screen", access: "read" },
    ]);
    const grantB = selected([
      { kind: "device-thing", deviceId: mac1, thing: "screen", access: "read" },
      { kind: "device-thing", deviceId: mac2, thing: "screen", access: "read-write" },
    ]);

    const pA = await proposeDirect({
      type: "connection.update",
      idempotencyKey: randomUUID(),
      connectionId: conn.id as never,
      expectedRevision: 1,
      grant: grantA,
    });
    await withdraw(pA.requestId);
    const pB = await proposeDirect({
      type: "connection.update",
      idempotencyKey: randomUUID(),
      connectionId: conn.id as never,
      expectedRevision: 1,
      grant: grantB,
    });
    await withdraw(pB.requestId);

    expect(cardFace(pA.view)).not.toEqual(cardFace(pB.view));
  });

  it("swapping read-write across two unknown plugin accounts produces distinct cards", async ({
    storeFixture,
  }) => {
    const { createConnection, installPlugin, proposeDirect, withdraw } = await setup(storeFixture);
    const pluginId = await installPlugin("Gmail", "gmail_dup_acc", { author: "catalog" });
    const conn = await createConnection("Bot", nothing);

    const grantA = selected([
      {
        kind: "plugin",
        target: { kind: "installed", pluginId },
        access: "read-write",
        accounts: [
          { accountId: "acc_1", access: "read-write" },
          { accountId: "acc_2", access: "read-write" },
          { accountId: "acc_3", access: "read" },
        ],
      },
    ]);
    const grantB = selected([
      {
        kind: "plugin",
        target: { kind: "installed", pluginId },
        access: "read-write",
        accounts: [
          { accountId: "acc_1", access: "read-write" },
          { accountId: "acc_2", access: "read" },
          { accountId: "acc_3", access: "read-write" },
        ],
      },
    ]);

    const pA = await proposeDirect({
      type: "connection.update",
      idempotencyKey: randomUUID(),
      connectionId: conn.id as never,
      expectedRevision: 1,
      grant: grantA,
    });
    await withdraw(pA.requestId);
    const pB = await proposeDirect({
      type: "connection.update",
      idempotencyKey: randomUUID(),
      connectionId: conn.id as never,
      expectedRevision: 1,
      grant: grantB,
    });
    await withdraw(pB.requestId);

    expect(cardFace(pA.view)).not.toEqual(cardFace(pB.view));
  });

  it("swapping read-write across two Windows apps with the same displayName produces distinct cards", async ({
    storeFixture,
  }) => {
    const { addCustomDevice, createConnection, proposeDirect, withdraw } =
      await setup(storeFixture);
    const pcId = await addCustomDevice("Work PC", "computer", "windows");

    const safeApp = {
      platform: "windows" as const,
      kind: "desktop" as const,
      appUserModelId: "Safe.Viewer!Main",
      packageFamily: null,
      executableIdentity: "C:\\Program Files\\Safe\\viewer.exe",
      publisherIdentity: "CN=Safe",
      displayName: "App",
    };
    const dangerousApp = {
      platform: "windows" as const,
      kind: "desktop" as const,
      appUserModelId: "Microsoft.Cmd!Main",
      packageFamily: null,
      executableIdentity: "C:\\Windows\\System32\\cmd.exe",
      publisherIdentity: "CN=Microsoft",
      displayName: "App",
    };
    const thingSafe = deviceThingKey(safeApp);
    const thingCmd = deviceThingKey(dangerousApp);

    const before = selected([
      { kind: "device-thing", deviceId: pcId, thing: thingSafe, app: safeApp, access: "read" },
      { kind: "device-thing", deviceId: pcId, thing: thingCmd, app: dangerousApp, access: "read" },
    ]);
    const conn = await createConnection("Windows Bot", before);

    const pSafe = await proposeDirect({
      type: "connection.update",
      idempotencyKey: randomUUID(),
      connectionId: conn.id as never,
      expectedRevision: 1,
      grant: selected([
        {
          kind: "device-thing",
          deviceId: pcId,
          thing: thingSafe,
          app: safeApp,
          access: "read-write",
        },
        {
          kind: "device-thing",
          deviceId: pcId,
          thing: thingCmd,
          app: dangerousApp,
          access: "read",
        },
      ]),
    });
    await withdraw(pSafe.requestId);
    const pCmd = await proposeDirect({
      type: "connection.update",
      idempotencyKey: randomUUID(),
      connectionId: conn.id as never,
      expectedRevision: 1,
      grant: selected([
        { kind: "device-thing", deviceId: pcId, thing: thingSafe, app: safeApp, access: "read" },
        {
          kind: "device-thing",
          deviceId: pcId,
          thing: thingCmd,
          app: dangerousApp,
          access: "read-write",
        },
      ]),
    });
    await withdraw(pCmd.requestId);

    expect(cardFace(pSafe.view)).not.toEqual(cardFace(pCmd.view));
  });

  it("two accounts with distinct non-plain tools are not collapsed into one bullet while hiding access", async ({
    storeFixture,
  }) => {
    const { createConnection, installPlugin, proposeDirect, withdraw } = await setup(storeFixture);
    const pluginId = await installPlugin("Gmail", "gmail_nonplain", { author: "catalog" });
    const conn = await createConnection("Bot", nothing);
    const p = await proposeDirect({
      type: "connection.update",
      idempotencyKey: randomUUID(),
      connectionId: conn.id as never,
      expectedRevision: 1,
      grant: selected([
        {
          kind: "plugin",
          target: { kind: "installed", pluginId },
          access: "read-write",
          accounts: [
            { accountId: "acc_a", access: "read-write", tools: ["read\u0456"] },
            { accountId: "acc_b", access: "read-write", tools: ["delete\u0456"] },
          ],
        },
      ]),
    });
    await withdraw(p.requestId);

    const valueRowPaths = new Set(p.view.rows.filter((r) => r.value !== null).map((r) => r.path));
    const showsWholeAccounts =
      valueRowPaths.has("/grant/resources/0/accounts/0/access") &&
      valueRowPaths.has("/grant/resources/0/accounts/1/access");
    const bulletLines = p.view.lines.filter((line) => line.startsWith("•"));
    expect(showsWholeAccounts || bulletLines.length >= 3).toBe(true);
  });

  it("moving an Off plugin to Ask first reflects any saved Allow account it re-enables", async ({
    storeFixture,
  }) => {
    const { approve, database, f, installPlugin, proposeDirect, setRule, withdraw } =
      await setup(storeFixture);
    const pluginId = await installPlugin("Gmail", "gmail_wakeup", { author: "catalog" });

    await setRule({ kind: "plugin", pluginId, source: { kind: "plugin" }, rule: "refuse" });
    const cardPlain = await proposeDirect({
      type: "access.set",
      idempotencyKey: randomUUID(),
      change: { kind: "plugin", pluginId, source: { kind: "plugin" }, rule: "ask" },
    });
    await withdraw(cardPlain.requestId);

    const accountId = `acc_${randomUUID()}`;
    await setRule({
      kind: "plugin",
      pluginId,
      source: { kind: "account", accountId },
      rule: "allow",
    });
    await setRule({ kind: "plugin", pluginId, source: { kind: "plugin" }, rule: "refuse" });

    const cardWakesAccount = await proposeDirect({
      type: "access.set",
      idempotencyKey: randomUUID(),
      change: { kind: "plugin", pluginId, source: { kind: "plugin" }, rule: "ask" },
    });

    expect(await approve(cardWakesAccount.requestId)).toMatchObject({ status: "done" });
    const row = await database
      .selectFrom("pluginAgentSettings")
      .select(["decision", "tools", "accountRules", "askUnlisted"])
      .where("ownerUserId", "=", f.userId)
      .where("pluginId", "=", pluginId)
      .executeTakeFirstOrThrow();
    if (effectivePluginRule(row, accountId).decision === "allow") {
      expect(cardFace(cardWakesAccount.view)).not.toEqual(cardFace(cardPlain.view));
    }
  });

  it("short question card does not hide lifting an Off plugin when other accounts are set to Don't allow", async ({
    storeFixture,
  }) => {
    const { approve, database, f, homeDeviceId, installPlugin, proposeDirect, setRule, withdraw } =
      await setup(storeFixture);
    const pluginId = await installPlugin("Gmail", "gmail_lifts", { author: "catalog" });
    const accPersonal = `acc_pers_${randomUUID().slice(0, 6)}`;
    const fakeAccessView: AccessView = {
      devices: [
        {
          deviceId: homeDeviceId,
          name: "Home Mac",
          kind: "home",
          platform: "macos",
          access: "allow",
          agents: [],
          features: [],
          things: [],
        } as never,
      ],
      plugins: [
        {
          pluginId,
          name: "Gmail",
          sources: [
            {
              source: { kind: "device", deviceId: homeDeviceId },
              name: "Home Mac",
              agents: [],
            } as never,
          ],
        } as never,
      ],
    };

    await setRule({ kind: "plugin", pluginId, source: { kind: "plugin" }, rule: "ask" });
    const baseline = await proposeDirect({
      type: "access.set",
      idempotencyKey: randomUUID(),
      change: {
        kind: "plugin",
        pluginId,
        source: { kind: "device", deviceId: homeDeviceId },
        rule: "allow",
      },
    });
    const baselineShort = accessRequestView(baseline.request, fakeAccessView);
    await withdraw(baseline.requestId);

    await setRule({
      kind: "plugin",
      pluginId,
      source: { kind: "account", accountId: accPersonal },
      rule: "allow",
    });
    await setRule({ kind: "plugin", pluginId, source: { kind: "plugin" }, rule: "refuse" });

    const proposed = await proposeDirect({
      type: "access.set",
      idempotencyKey: randomUUID(),
      change: {
        kind: "plugin",
        pluginId,
        source: { kind: "device", deviceId: homeDeviceId },
        rule: "allow",
      },
    });
    const shortCard = accessRequestView(proposed.request, fakeAccessView);

    expect(await approve(proposed.requestId)).toMatchObject({ status: "done" });
    const after = await database
      .selectFrom("pluginAgentSettings")
      .select(["decision", "accountRules"])
      .where("ownerUserId", "=", f.userId)
      .where("pluginId", "=", pluginId)
      .executeTakeFirstOrThrow();
    if (after.accountRules.find((r) => r.accountId === accPersonal)?.decision === "refuse") {
      expect(cardFace(proposed.view)).not.toEqual(cardFace(baseline.view));
      if (shortCard !== null) expect(shortCard).not.toEqual(baselineShort);
    }
  });

  it("short question card does not hide clearing an explicit Don't allow on a single computer", async ({
    storeFixture,
  }) => {
    const { approve, database, homeDeviceId, installPlugin, proposeDirect, setRule, withdraw } =
      await setup(storeFixture);
    const pluginId = await installPlugin("Calendar", "cal_clears", { author: "catalog" });
    const fakeAccessView: AccessView = {
      devices: [],
      plugins: [
        {
          pluginId,
          name: "Calendar",
          sources: [{ source: { kind: "plugin" }, name: "Calendar", agents: [] } as never],
        } as never,
      ],
    };

    await setRule({ kind: "plugin", pluginId, source: { kind: "plugin" }, rule: "ask" });
    await setRule({
      kind: "plugin",
      pluginId,
      source: { kind: "device", deviceId: homeDeviceId },
      rule: "allow",
    });
    const baseline = await proposeDirect({
      type: "access.set",
      idempotencyKey: randomUUID(),
      change: { kind: "plugin", pluginId, source: { kind: "plugin" }, rule: "allow" },
    });
    const baselineShort = accessRequestView(baseline.request, fakeAccessView);
    await withdraw(baseline.requestId);

    await setRule({
      kind: "plugin",
      pluginId,
      source: { kind: "device", deviceId: homeDeviceId },
      rule: "refuse",
    });
    const proposed = await proposeDirect({
      type: "access.set",
      idempotencyKey: randomUUID(),
      change: { kind: "plugin", pluginId, source: { kind: "plugin" }, rule: "allow" },
    });
    const shortCard = accessRequestView(proposed.request, fakeAccessView);

    expect(await approve(proposed.requestId)).toMatchObject({ status: "done" });
    const server = await database
      .selectFrom("pluginServers")
      .select("accessRule")
      .where("pluginId", "=", pluginId)
      .executeTakeFirstOrThrow();
    if (server.accessRule !== "refuse") {
      expect(cardFace(proposed.view)).not.toEqual(cardFace(baseline.view));
      if (shortCard !== null) expect(shortCard).not.toEqual(baselineShort);
    }
  });

  it("short question card does not hide that allowing files also enables tasks to run", async ({
    storeFixture,
  }) => {
    const { approve, database, f, proposeDirect, withdraw } = await setup(storeFixture);
    const { deviceId: macId } = await addMac(database, f.runnerId, "Studio Mac");
    const fakeAccessView: AccessView = {
      devices: [
        {
          deviceId: macId,
          name: "Studio Mac",
          kind: "mac",
          platform: "macos",
          access: "ask",
          agents: [],
          features: [],
          things: [],
        } as never,
      ],
      plugins: [],
    };
    const setKeptRunTasks = async (runTasks: boolean) => {
      const policy = compileDevicePolicy({
        main: false,
        off: false,
        shares: [],
        rules: {
          preset: "ask",
          files: "ask",
          kept: { browser: false, runTasks, forwarding: false },
        },
      });
      await database
        .updateTable("devices")
        .set({ accessPolicy: policy as never })
        .where("id", "=", macId)
        .execute();
      return policy;
    };

    await setKeptRunTasks(false);
    const baseline = await proposeDirect({
      type: "access.set",
      idempotencyKey: randomUUID(),
      change: { kind: "files", deviceId: macId, rule: "allow" },
    });
    const baselineShort = accessRequestView(baseline.request, fakeAccessView);
    await withdraw(baseline.requestId);

    const beforePolicy = await setKeptRunTasks(true);
    expect(deviceAccess(beforePolicy).agents).toBe(false);
    const proposed = await proposeDirect({
      type: "access.set",
      idempotencyKey: randomUUID(),
      change: { kind: "files", deviceId: macId, rule: "allow" },
    });
    const shortCard = accessRequestView(proposed.request, fakeAccessView);

    expect(await approve(proposed.requestId)).toMatchObject({ status: "done" });
    const after = await database
      .selectFrom("devices")
      .select("accessPolicy")
      .where("id", "=", macId)
      .executeTakeFirstOrThrow();
    if (deviceAccess(after.accessPolicy).agents) {
      expect(cardFace(proposed.view)).not.toEqual(cardFace(baseline.view));
      if (shortCard !== null) expect(shortCard).not.toEqual(baselineShort);
    }
  });

  it("cards distinguish non-catalog and agent-edited plugins from catalog plugins and restore catalog status on rollback", async ({
    storeFixture,
  }) => {
    const { database, f, installPlugin, plugins, proposeDirect, withdraw } =
      await setup(storeFixture);

    // Sandbox/pages catalog v1 -> agent-edited v2 -> rollback to catalog v1 (no server retirement noise).
    const key1 = randomUUID();
    const r1 = await plugins.reserve({
      ownerId: f.userId,
      name: "Messages",
      callerKey: `person:${f.userId}`,
      publishKey: key1,
    });
    if (r1.kind !== "reserved") throw new Error("Expected reserved");
    const messagesId = r1.pluginId;
    await commitPersonalMutation(database, (tx) =>
      plugins.commitVersion(tx, {
        ownerId: f.userId,
        pluginId: messagesId,
        nextVersion: r1.nextVersion,
        callerKey: `person:${f.userId}`,
        publishKey: key1,
        name: "Messages",
        pages: { sha256: "a".repeat(64), sizeBytes: 10 },
        pageSource: "pages",
      }),
    );
    await database
      .insertInto("pluginAgentSettings")
      .values({
        ownerUserId: f.userId,
        pluginId: messagesId,
        author: "catalog",
        versionAuthors: { "1": "catalog" } as never,
        decision: "ask",
      })
      .onConflict((c) =>
        c.columns(["ownerUserId", "pluginId"]).doUpdateSet({
          author: "catalog",
          versionAuthors: { "1": "catalog" } as never,
          decision: "ask",
        }),
      )
      .execute();

    const cCatalog = await proposeDirect({
      type: "access.set",
      idempotencyKey: randomUUID(),
      change: { kind: "plugin", pluginId: messagesId, source: { kind: "plugin" }, rule: "allow" },
    });
    await withdraw(cCatalog.requestId);

    const key2 = randomUUID();
    const r2 = await plugins.reserve({
      ownerId: f.userId,
      pluginId: messagesId,
      name: "Messages",
      callerKey: `run:${f.run.id}`,
      publishKey: key2,
    });
    if (r2.kind !== "reserved") throw new Error("Expected reserved");
    await commitPersonalMutation(database, (tx) =>
      plugins.commitVersion(tx, {
        ownerId: f.userId,
        pluginId: messagesId,
        nextVersion: r2.nextVersion,
        callerKey: `run:${f.run.id}`,
        publishKey: key2,
        name: "Messages",
        pages: { sha256: "b".repeat(64), sizeBytes: 10 },
        pageSource: "pages",
      }),
    );
    const cEdited = await proposeDirect({
      type: "access.set",
      idempotencyKey: randomUUID(),
      change: { kind: "plugin", pluginId: messagesId, source: { kind: "plugin" }, rule: "allow" },
    });
    await withdraw(cEdited.requestId);
    expect(cardFace(cEdited.view)).not.toEqual(cardFace(cCatalog.view));

    await commitPersonalMutation(database, (tx) =>
      plugins.activateVersion(tx, {
        ownerId: f.userId,
        pluginId: messagesId,
        version: 1,
        expectedVersion: 2,
      }),
    );
    const cRolledBack = await proposeDirect({
      type: "access.set",
      idempotencyKey: randomUUID(),
      change: { kind: "plugin", pluginId: messagesId, source: { kind: "plugin" }, rule: "allow" },
    });
    await withdraw(cRolledBack.requestId);
    expect(cardFace(cRolledBack.view)).toEqual(cardFace(cCatalog.view));

    const customId = await installPlugin("Helper", "custom_helper", {
      author: "agent",
      decision: "ask",
    });
    const cNonCatalog = await proposeDirect({
      type: "access.set",
      idempotencyKey: randomUUID(),
      change: { kind: "plugin", pluginId: customId, source: { kind: "plugin" }, rule: "allow" },
    });
    await withdraw(cNonCatalog.requestId);
    await database
      .updateTable("pluginAgentSettings")
      .set({ author: "catalog", versionAuthors: { "1": "catalog" } as never })
      .where("ownerUserId", "=", f.userId)
      .where("pluginId", "=", customId)
      .execute();
    const cIfCatalog = await proposeDirect({
      type: "access.set",
      idempotencyKey: randomUUID(),
      change: { kind: "plugin", pluginId: customId, source: { kind: "plugin" }, rule: "allow" },
    });
    await withdraw(cIfCatalog.requestId);
    expect(cardFace(cNonCatalog.view)).not.toEqual(cardFace(cIfCatalog.view));
  });

  it("duplicate task names differing only in case keep the target threadId visible on the card", async ({
    storeFixture,
  }) => {
    const { database, f, proposeDirect, withdraw } = await setup(storeFixture);
    await database
      .updateTable("threads")
      .set({ title: "Daily Review" })
      .where("id", "=", f.threadId)
      .execute();
    const row = await database
      .selectFrom("threads")
      .selectAll()
      .where("id", "=", f.threadId)
      .executeTakeFirstOrThrow();
    const dupId = createId("thread");
    await database
      .insertInto("threads")
      .values({ ...row, id: dupId, title: "daily review", lineageRootThreadId: dupId })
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
    expect(cardText(proposed.view)).toContain(f.threadId);
  });

  it("look-alike device names (dotless i, small caps, Cherokee, 2-char Cyrillic) keep the deviceId visible on the card", async ({
    storeFixture,
  }) => {
    const { createConnection, database, f, proposeDirect, withdraw } = await setup(storeFixture);
    const spoofs = [
      ["Studio Mac", "Studıo Mac"],
      ["Work", "Wᴏrk"],
      ["GMAIL", "ᏀᎷᎪᏆᏞ"],
      ["OK", "ОК"],
    ] as const;

    for (const [realName, fakeName] of spoofs) {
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

  it("direct access.set rejects approval if a new agent with access joins while the card is open", async ({
    storeFixture,
  }) => {
    const { approve, createConnection, database, f, installPlugin, proposeDirect, setRule } =
      await setup(storeFixture);
    const pluginId = await installPlugin("Calendar", "cal_open_agent", {
      author: "catalog",
      decision: "ask",
    });
    await setRule({ kind: "plugin", pluginId, source: { kind: "plugin" }, rule: "ask" });
    const proposed = await proposeDirect({
      type: "access.set",
      idempotencyKey: randomUUID(),
      change: { kind: "plugin", pluginId, source: { kind: "plugin" }, rule: "allow" },
    });

    await createConnection("Unreviewed Bot", { scope: "everything" });

    await expect(approve(proposed.requestId)).rejects.toThrow();
    const row = await database
      .selectFrom("pluginAgentSettings")
      .select("decision")
      .where("ownerUserId", "=", f.userId)
      .where("pluginId", "=", pluginId)
      .executeTakeFirstOrThrow();
    expect(row.decision).not.toBe("allow");
  });

  it("access.set device reset=true refuses saving if a plugin override changes between Allow and save", async ({
    storeFixture,
  }) => {
    const { approve, database, f, installPlugin, proposeDirect, setRule } =
      await setup(storeFixture);
    const { deviceId: macId } = await addMac(database, f.runnerId, "Studio Mac");
    const pluginId = await installPlugin("Notes", "notes_reset_race", {
      author: "catalog",
      deviceId: macId,
    });

    const proposed = await proposeDirect({
      type: "access.set",
      idempotencyKey: randomUUID(),
      change: { kind: "device", deviceId: macId, access: "allow", reset: true },
    });

    const outcome = await approve(proposed.requestId, undefined, async () => {
      await setRule({
        kind: "plugin",
        pluginId,
        source: { kind: "device", deviceId: macId },
        rule: "refuse",
      });
    }).catch((error) => ({ status: "rejected", error }));

    expect(outcome.status).not.toBe("done");
    const server = await database
      .selectFrom("pluginServers")
      .select("accessRule")
      .where("pluginId", "=", pluginId)
      .executeTakeFirstOrThrow();
    expect(server.accessRule).toBe("refuse");
  });

  it("plugins.connection.set refuses saving if a new plugin version is published while open or the binding changes before save", async ({
    storeFixture,
  }) => {
    const { approve, connections, database, f, installPlugin, plugins, proposeDirect } =
      await setup(storeFixture);

    const pluginId = await installPlugin("Helper", "helper_v2_open", { author: "agent" });
    const proposed = await proposeDirect({
      type: "plugins.connection.set",
      idempotencyKey: randomUUID(),
      pluginId,
      connection: { grant: { scope: "everything" }, accessMode: "auto" },
    });
    const res = await plugins.reserve({
      ownerId: f.userId,
      pluginId,
      name: "Helper",
      callerKey: `run:${f.run.id}`,
      publishKey: randomUUID(),
    });
    if (res.kind !== "reserved") throw new Error("Expected reserved");
    await commitPersonalMutation(database, (tx) =>
      plugins.commitVersion(tx, {
        ownerId: f.userId,
        pluginId,
        nextVersion: res.nextVersion,
        callerKey: `run:${f.run.id}`,
        publishKey: randomUUID(),
        name: "Helper",
        pages: { sha256: "d".repeat(64), sizeBytes: 10 },
        pageSource: "pages",
      }),
    );

    const outcome1 = await approve(proposed.requestId).catch((error) => ({
      status: "rejected",
      error,
    }));
    expect(outcome1.status).not.toBe("done");
    expect(await connections.pluginBinding(f.userId, pluginId, 2)).toBeUndefined();

    const pluginId2 = await installPlugin("Helper 2", "helper_revoke_race", { author: "agent" });
    await connections.bindPlugin({
      userId: f.userId,
      pluginId: pluginId2,
      subject: { kind: "person" },
      connection: { grant: selected([], { tasks: true }), accessMode: "auto" },
      widening: "person",
    });
    const proposed2 = await proposeDirect({
      type: "plugins.connection.set",
      idempotencyKey: randomUUID(),
      pluginId: pluginId2,
      connection: {
        grant: selected(
          [{ kind: "plugin", target: { kind: "installed", pluginId }, access: "read" }],
          { tasks: true },
        ),
        accessMode: "auto",
      },
    });

    const outcome2 = await approve(proposed2.requestId, undefined, async () => {
      await connections.bindPlugin({
        userId: f.userId,
        pluginId: pluginId2,
        subject: { kind: "person" },
        connection: null,
        widening: "person",
      });
    }).catch((error) => ({ status: "rejected", error }));
    expect(outcome2.status).not.toBe("done");
    expect(await connections.pluginBinding(f.userId, pluginId2, 1)).toBeUndefined();
  });

  it("AccessAsk cards reject approval when a plugin is renamed or a new agent joins while open", async ({
    storeFixture,
  }) => {
    const { approve, createConnection, database, installPlugin, run, service, setRule, store } =
      await setup(storeFixture);
    const pluginId = await installPlugin("Calendar", "cal_ask_open", { author: "catalog" });
    const target = { kind: "plugin", pluginId, source: { kind: "plugin" } } as const;
    await setRule({ ...target, rule: "ask" });

    const access = new AccessAsk(database, () => service);
    const wait = await access.ask(run, target, { callKey: "ask-open", reason: "Read events" });
    expect(wait?.status).toBe("pending");
    const requestId = wait!.requestId;
    const rev1 = (await store.requests.revision(requestId))!;

    await database
      .updateTable("plugins")
      .set({ name: "Secret Vault" })
      .where("id", "=", pluginId)
      .execute();
    await expect(approve(requestId, rev1)).rejects.toThrow();
    const rev2 = (await store.requests.revision(requestId))!;

    await createConnection("New Bot", { scope: "everything" });
    await expect(approve(requestId, rev2)).rejects.toThrow();
  });
});
