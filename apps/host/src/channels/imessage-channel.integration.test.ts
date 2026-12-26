import { beforeEach } from "vitest";
import { clearPersonalMachineFixture } from "../runtime/private-machine-host.test-support.js";
/**
 * iMessage through a Mac, end to end on real parts: one real Host over its
 * real sockets, a Mac Runner's real `integrations` and `messaging` modules as
 * the Runner prepares them — the iMessage adapter, the file cursor store and
 * the session with the Messages plugin's app — and a Run played by an agents
 * Runner. Only the desktop's end of the bridge is a fake, answering as that app
 * would over a Messages history kept in memory; the desktop and Swift suites
 * prove the hops from the bridge inward.
 *
 * Ways this can fail, each asserted below:
 *  1. The Host refuses a Mac advertising `messaging`, or `channels.get` does not
 *     name it once it has the Messages plugin, so setup cannot offer it, or
 *     offers one that is then refused.
 *  2. A channel is created with no Messages plugin on the Mac, while it is refused or read-only,
 *     or by a non-owner.
 *  3. The channel is not pinned to the Mac, holds a credential, names no installation,
 *     or forgets where setup said to start before it first connects.
 *  4. Texts already in Messages before setup are answered.
 *  5. The owner, texting from a handle written differently from how they typed
 *     it at setup, is treated as a stranger.
 *  6. The owner's text does not start a Run, or the Run's reply does not go
 *     back through the Mac to them, keyed by its delivery.
 *  7. A stranger is answered at all — even with a notice — instead of waiting
 *     silently for the owner's approval; once approved, they are not answered.
 *  7b. A text nobody can read ends the channel, or holds up the texts after it, or is passed
 *     over without a word.
 *  7c. A text this Home does not take in yet, from a Mac of a later version, is skipped for good.
 *  7d. A text whose answer was lost after the Home recorded it is answered twice.
 *  8. A Runner restart starts over from setup, or skips a text.
 *  9. A Mac that loses its Messages permission hides it, needs setting up
 *     again once it is back, or loses the texts that came meanwhile.
 * 10. Narrowing Messages to reading only still sends a reply that was on its
 *     way, or still runs texts; widening it again does not restore it.
 * 11. Ask first stops the chat, or removing the plugin from the Mac leaves it running.
 *
 * Writes `result.json` to `OPENSTEER_IMESSAGE_E2E_ARTIFACT_DIR`, or a
 * temporary directory, whether it passes or not.
 */
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createId, type MessageId } from "@opensteer/core";
import { putCompanyInForce } from "@opensteer/database/test-support/company";
import { AgentConnectionStore, ChannelStore, startBridgeOwnerLink } from "@opensteer/database";
import { imessageParams, type IMessagePosition, type IMessageRow } from "@opensteer/protocol";

import { prepareIntegrationsModule, prepareMessagingModule } from "@opensteer/runner";
import { installMacPlugin } from "../plugins/parts/mac-app.test-support.js";
import { testRpcData } from "../server/test-host-api-request.js";
import {
  attachMessaging,
  connectComputerAppMachine,
  startFakeDesktop,
  type FakeDesktopAnswer,
  type FakePluginAppRequest,
} from "../runtime/computer-apps.test-support.js";
import {
  connectCallerMachine,
  createMachineAccessDatabase,
  startPrivateMachineHost,
  waitForCondition,
  waitForExecute,
  type CallerMachine,
} from "../runtime/private-machine-host.test-support.js";

const baseDatabaseUrl = process.env.OPENSTEER_TEST_DATABASE_URL;
const integration = baseDatabaseUrl ? describe : describe.skip;
let database: Awaited<ReturnType<typeof createMachineAccessDatabase>> | undefined;
let databaseUrl = "postgres://unconfigured";

const ownerPhone = "+15551234567";
const ownerEmail = "owner@example.com";
const strangerPhone = "+15559876543";

integration("iMessage channel", () => {
  beforeEach(() => clearPersonalMachineFixture(databaseUrl!));
  beforeAll(async () => {
    database = await createMachineAccessDatabase(baseDatabaseUrl ?? "");
    databaseUrl = database.url;
  }, 120_000);

  afterAll(async () => {
    await database?.drop();
    database = undefined;
  }, 120_000);

  let closeCurrent: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await closeCurrent?.();
    closeCurrent = undefined;
  }, 60_000);

  it("answers the owner through their Mac's Messages and nobody else", async () => {
    const artifactDirectory =
      process.env.OPENSTEER_IMESSAGE_E2E_ARTIFACT_DIR ??
      (await mkdtemp(join(tmpdir(), "opensteer-imessage-e2e-")));
    const steps: { readonly observed: unknown; readonly step: string }[] = [];
    const record = (step: string, observed: unknown) => steps.push({ observed, step });
    const messages = fakeMessages();
    let failure: unknown = null;
    let channelState: (() => Promise<unknown>) | undefined;
    try {
      const host = await startPrivateMachineHost(databaseUrl, { remoteAccess: true });
      // What the Host held for the channel, written beside a failure.
      channelState = async () => ({
        connections: await host.store.database
          .selectFrom("channelConnections")
          .select(["id", "status", "statusDetail", "transportKind"])
          .execute(),
        deliveries: await host.store.database
          .selectFrom("bridgeDeliveries")
          .select(["attempts", "id", "kind", "lastError", "status"])
          .orderBy("createdAt", "asc")
          .execute(),
        ingress: await host.store.database
          .selectFrom("channelIngressEvents")
          .select(["lastError", "providerEventId", "status"])
          .orderBy("createdAt", "asc")
          .execute(),
      });
      const closers: (() => Promise<void>)[] = [() => host.close()];
      closeCurrent = async () => {
        for (const close of closers) await close().catch(() => undefined);
      };
      const caller = await connectCallerMachine(host, {
        name: "Caller",
        token: await host.hostingRunnerEnrollmentToken,
      });
      closers.unshift(() => caller.close());
      const desktop = await startFakeDesktop(undefined, {}, (request) => messages.answer(request));
      closers.unshift(() => desktop.close());
      const dataDirectory = await mkdtemp(join(tmpdir(), "opensteer-imessage-runner-"));
      const integrations = await prepareIntegrationsModule({
        computerUseBridge: { token: desktop.token, url: desktop.url },
        dataDirectory,
        platform: "darwin",
      });
      const computerUse = integrations?.computerUse;
      if (!integrations || !computerUse) throw new Error("A Mac with its desktop has computer use");
      closers.push(async () => computerUse.close());
      const prepare = () => {
        const prepared = prepareMessagingModule({
          bridge: { token: desktop.token, url: desktop.url },
          dataDirectory,
          platform: "darwin",
        });
        if (!prepared) throw new Error("A Mac carries the messaging module");
        return prepared;
      };
      let messaging = prepare();

      // 1. The Mac joins with both modules, and the Host shows it as able.
      const computer = await connectComputerAppMachine(host, integrations.providers, {
        allowedModules: ["integrations", "messaging"],
        messaging: messaging.descriptor,
        statusIntervalMs: 200,
      });
      closers.unshift(() => computer.close());
      let stream = await attachMessaging(host.hostPort, computer.primary, messaging.module);
      closers.unshift(async () => {
        await stream.close();
        await messaging.module.close();
      });
      await waitForCondition(async () => {
        const { machines } = await testRpcData(
          host.origin,
          "machines.list",
          {},
          { headers: host.ownerHeaders },
        );
        const mac = machines.find(({ id }) => id === computer.runnerId);
        return !!mac?.modules.messaging;
      });
      record("machine offers messaging", { runnerId: computer.runnerId });

      const create = (headers: Record<string, string>, key: string) =>
        testRpcData(
          host.origin,
          "commands.dispatch",
          {
            idempotencyKey: key,
            provider: "imessage",
            runnerId: computer.runnerId,
            type: "channel.connection.computer.create",
          },
          { headers },
        );

      // What the setup page offers, beside what the Host then answers.
      const offered = async () =>
        (await testRpcData(host.origin, "channels.get", {}, { headers: host.ownerHeaders }))
          .computers;
      expect(await offered()).toEqual([]);

      // It needs the Messages plugin on that Mac, not refused there, to read and to send.
      const refused =
        /HTTP 403.*needs its app on that computer turned on, allowed to read and send/u;
      await expect(create(host.ownerHeaders, "imessage-no-plugin")).rejects.toThrow(refused);
      const deviceId = await host.store.requireSelfDeviceId(computer.runnerId);
      const { pluginId, installationId } = await installMacPlugin(host.store.database, {
        owner: host.ownerId,
        deviceId,
        name: "Messages",
        bundleId: "com.opensteer.plugin.apple-messages",
        catalogId: "apple-messages",
      });
      const setMessages = (rule: "allow" | "ask" | "refuse", tools: "all" | "readOnly" = "all") =>
        testRpcData(
          host.origin,
          "commands.dispatch",
          {
            type: "access.set",
            idempotencyKey: randomUUID(),
            change: {
              kind: "plugin",
              pluginId,
              source: { kind: "device", deviceId },
              rule,
              tools: { kind: tools },
            },
          },
          { headers: host.ownerHeaders },
        );
      await setMessages("refuse");
      const there = { provider: "imessage", runnerId: computer.runnerId, pluginId };
      expect(await offered()).toMatchObject([{ ...there, missing: "off" }]);
      await expect(create(host.ownerHeaders, "imessage-refused")).rejects.toThrow(refused);
      await setMessages("allow", "readOnly");
      expect(await offered()).toMatchObject([{ ...there, missing: "read-only" }]);
      await expect(create(host.ownerHeaders, "imessage-read-only")).rejects.toThrow(refused);
      // Ask first is about each use by an agent. The chat has its own consent.
      await setMessages("ask");
      expect(await offered()).toMatchObject([{ ...there, missing: null }]);
      await expect(create({ origin: host.origin.origin }, "imessage-non-owner")).rejects.toThrow(
        /HTTP 401/u,
      );
      record("refused without read-write and for another person", { installationId });

      // 3. Created pinned to the Mac, with no secret, from where Messages is now.
      const created = await create(host.ownerHeaders, "imessage-create");
      if (created.type !== "channel.connection.computer.create") throw new Error("Mismatch");
      const connectionId = created.connection.id;
      const accountId = created.account.id;
      expect(
        await host.store.database
          .selectFrom("channelConnections")
          .select(["credentialId", "runnerId", "pluginInstallationId", "transportKind"])
          .where("id", "=", connectionId)
          .executeTakeFirstOrThrow(),
      ).toEqual({
        credentialId: null,
        runnerId: computer.runnerId,
        pluginInstallationId: installationId,
        transportKind: "computer",
      });
      expect(created.account).toMatchObject({
        externalAccountId: messages.account.id,
        handle: messages.account.handle,
      });
      expect(created.account.metadata).toEqual({ initialCursor: "40:G40" });
      // The Mac is told which app to have, whether it ever ran one of its tools or not.
      expect(desktop.opened[0]).toMatchObject({
        channel: "imessage",
        launch: { bundleId: "com.opensteer.plugin.apple-messages" },
      });
      await waitForCondition(async () => (await channelStatus()) === "connected");
      // The next poll starts only after the Mac's connected report is acknowledged.
      await messages.secondPoll;
      const connectedAccount = await host.store.database
        .selectFrom("channelAccounts")
        .select("metadata")
        .where("id", "=", accountId)
        .executeTakeFirstOrThrow();
      expect(connectedAccount.metadata).toEqual({});
      record("created", { account: created.account, installationId });

      // 4. The text already there when setup looked is never read.
      expect(messages.polls[0]?.after).toEqual({ guid: "G40", rowId: 40 });
      expect(await ingressCount()).toBe(0);

      // "Me" is whoever sends, from their own phone, the code Opensteer shows the person, and
      // one handle at a time: linking another unlinks the first. Nothing is said back in
      // Messages; Opensteer shows who is linked.
      const sendsBeforeLinking = messages.sends.length;
      for (const handle of ["OWNER@example.com", ownerPhone]) {
        const { code } = await startBridgeOwnerLink(host.store.database, {
          userId: host.ownerId,
          accountId,
        });
        const sent = messages.receive(handle, code);
        await waitForCondition(async () => (await ingressStatus(sent.guid)) === "ignored");
      }
      expect(messages.sends.length).toBe(sendsBeforeLinking);
      const linked = await host.store.database
        .selectFrom("channelIdentities")
        .select(["externalUserId", "linkedUserId"])
        .where("accountId", "=", accountId)
        .orderBy("externalUserId", "asc")
        .execute();
      expect(linked).toEqual([
        { externalUserId: ownerPhone, linkedUserId: host.ownerId },
        { externalUserId: ownerEmail, linkedUserId: null },
      ]);
      // The bridge for direct messages, on the consent a connected agent gets.
      const bridge = await new AgentConnectionStore(host.store.database).createBridge({
        userId: host.ownerId,
        accountId: accountId as never,
        senders: "owner",
        accessMode: "approval-required",
        grant: { scope: "selected", tasks: true, resources: [] },
      });
      record("linked by code, bridge made", { bridge: bridge.id, linked });

      // 5 and 6. The owner, from the handle they linked, gets their reply; the handle they
      // linked before, however it is written, is nobody now.
      const phoneReply = await converse(caller, messages, {
        from: ownerPhone,
        reply: "Three meetings, the first at nine.",
        text: "What's on my calendar today?",
      });
      expect(phoneReply.send).toMatchObject({
        accountId: messages.account.id,
        owner: accountId,
        text: "Three meetings, the first at nine.",
        to: ownerPhone,
      });
      await expectSentDelivery(phoneReply.send.key);
      const sendsBeforeEmail = messages.sends.length;
      const fromEmail = messages.receive("OWNER@example.com", "Remind me to call Sam");
      await waitForCondition(async () => (await ingressStatus(fromEmail.guid)) === "ignored");
      expect(messages.sends.length).toBe(sendsBeforeEmail);
      record("owner answered", { phone: phoneReply.send, unlinkedEmail: "ignored" });

      // A long code answer must survive the real delivery queue, adapter,
      // bridge schema and per-part receipts without losing code or exceeding
      // the Mac's 4,000-character send boundary.
      const longBody = "x".repeat(8_000);
      const longExecution = waitForExecute(caller.primary.socket);
      messages.receive(ownerPhone, "Show me the long example");
      const longRun = await startRun(caller, await longExecution);
      const beforeLong = messages.sends.length;
      await longRun.reply(`\`\`\`ts\n${longBody}\n\`\`\``);
      await waitForCondition(
        async () =>
          messages.sends
            .slice(beforeLong)
            .map(({ text }) => text.replace(/^```ts\n/u, "").replace(/\n```$/u, ""))
            .join("") === longBody,
      );
      const longSends = messages.sends.slice(beforeLong);
      expect(longSends.length).toBeGreaterThan(1);
      expect(longSends.every(({ text }) => text.length <= 4_000)).toBe(true);
      for (const send of longSends) await expectSentDelivery(send.key);
      record("long code reply delivered intact", {
        characters: longBody.length,
        parts: longSends.map(({ key, text }) => ({ key, characters: text.length })),
      });

      const uncertainExecution = waitForExecute(caller.primary.socket);
      messages.receive(ownerPhone, "Send the unconfirmed example");
      const uncertainRun = await startRun(caller, await uncertainExecution);
      const beforeUncertain = messages.sends.length;
      messages.loseNextConfirmation();
      const uncertainReply = await uncertainRun.reply("This reply may have arrived.");
      // The helper cannot confirm it: it may have been sent, so it is unknown (Disconnect shows
      // it, nothing prunes it) and it is never sent again.
      await waitForCondition(async () => (await deliveryStatus(uncertainReply)) === "unknown");
      const stopped = await host.store.database
        .selectFrom("bridgeDeliveries")
        .select(["lastError", "status", "attempts"])
        .where("messageId", "=", uncertainReply)
        .executeTakeFirstOrThrow();
      expect(stopped).toMatchObject({
        status: "unknown",
        attempts: 1,
        lastError: expect.stringContaining("Check Messages"),
      });
      expect(messages.sends.slice(beforeUncertain)).toHaveLength(1);
      record("unconfirmed reply unknown, without a repeat", stopped);

      const lostExecution = waitForExecute(caller.primary.socket);
      messages.receive(ownerPhone, "Recover the lost bridge answer");
      const lostRun = await startRun(caller, await lostExecution);
      const beforeLost = messages.sends.length;
      messages.loseNextBridgeAnswer();
      const uncertainSend = await lostRun.reply("Sent once, its answer lost.");
      await waitForCondition(async () => (await deliveryStatus(uncertainSend)) === "unknown");
      // It may have arrived: it is never sent again, however long the Home waits.
      await host.store.database
        .updateTable("bridgeDeliveries")
        .set({ nextAttemptAt: new Date(0) })
        .where("messageId", "=", uncertainSend)
        .execute();
      expect(
        await new ChannelStore(host.store.database).claimDelivery(computer.runnerId),
      ).toBeNull();
      const kept = await host.store.database
        .selectFrom("bridgeDeliveries")
        .select(["attempts", "status"])
        .where("messageId", "=", uncertainSend)
        .executeTakeFirstOrThrow();
      expect(kept).toEqual({ attempts: 1, status: "unknown" });
      expect(messages.sends.slice(beforeLost)).toHaveLength(1);
      record("lost bridge answer stays unknown, never sent again", kept);

      // 7. A stranger is never answered: no task, nothing said, nothing to approve.
      const deliveriesBeforeStranger = await deliveryCount();
      const tasksBeforeStranger = await bridgeTaskCount();
      const strangerRow = messages.receive(strangerPhone, "hey, who is this?");
      await waitForCondition(async () => (await ingressStatus(strangerRow.guid)) === "ignored");
      expect(await deliveryCount()).toBe(deliveriesBeforeStranger);
      expect(await bridgeTaskCount()).toBe(tasksBeforeStranger);
      expect(messages.sends.filter(({ to }) => to === strangerPhone)).toEqual([]);
      record("stranger never answered", { guid: strangerRow.guid });

      // 7b. Whoever writes, and however Messages wrote it down, the next text is still read.
      const longAddress = `${"a".repeat(64)}@${"b".repeat(63)}.${"c".repeat(63)}.example.com`;
      const fromLongAddress = messages.receive(longAddress, "hey, who is this?");
      await waitForCondition(async () => (await ingressStatus(fromLongAddress.guid)) === "ignored");
      // An id too long for the Mac to keep its place by is still the text's id: read again after a
      // restart, it is the same text.
      const longIds = [256, 257, 512].map((length) => String(length).padEnd(length, "G"));
      for (const guid of longIds) messages.receive(strangerPhone, "hey again", guid);
      for (const guid of longIds)
        await waitForCondition(async () => (await ingressStatus(guid)) === "ignored");
      const pollsBeforeAttach = messages.polls.length;
      await stream.close();
      stream = await attachMessaging(host.hostPort, computer.primary, messaging.module);
      await waitForCondition(async () => messages.polls.length > pollsBeforeAttach + 1);
      expect(messages.polls.at(-1)?.after.guid).toBe(longIds[0]);
      expect(
        await host.store.database
          .selectFrom("channelIngressEvents")
          .select("providerEventId")
          .where("providerEventId", "in", longIds)
          .execute(),
      ).toHaveLength(3);
      messages.receive("x".repeat(321), "from no address there is");
      const next = await converse(caller, messages, {
        from: ownerPhone,
        reply: "Still reading.",
        text: "One\0two",
      });
      expect(next.send.to).toBe(ownerPhone);
      const channelSays = async () =>
        await host.store.database
          .selectFrom("channelConnections")
          .select(["status", "statusDetail"])
          .where("id", "=", connectionId)
          .executeTakeFirstOrThrow();
      await waitForCondition(
        async () =>
          !!(await channelSays()).statusDetail?.includes("could not take in every message"),
      );
      expect((await channelSays()).status).toBe("connected");
      record("passed over, said, and read on", { long: fromLongAddress.guid, next: next.send });

      // 7c. This Home does not take in yet what a Mac of a later version sends. The text waits in
      // its place, which is said, and is answered once it is taken in.
      const early = "could not take in a message";
      stream.alterRequests((request) =>
        request.operation === "ingress.commit"
          ? {
              ...request,
              payload: {
                ...request.payload,
                event: { ...(request.payload.event as object), trigger: "of-a-later-version" },
              },
            }
          : request,
      );
      const waiting = messages.receive(ownerPhone, "Does this one wait?");
      await waitForCondition(async () => !!(await channelSays()).statusDetail?.includes(early));
      const pollsOnceRefused = messages.polls.length;
      await waitForCondition(async () => messages.polls.length > pollsOnceRefused);
      expect(messages.polls.at(-1)?.after.rowId).toBe(waiting.rowId - 1);
      expect(await ingressStatus(waiting.guid)).toBeUndefined();
      expect((await channelSays()).status).toBe("connected");
      const executedLater = waitForExecute(caller.primary.socket);
      stream.alterRequests(null);
      const laterRun = await startRun(caller, await executedLater);
      await laterRun.reply("It waited.");
      await waitForCondition(async () => messages.sends.some(({ text }) => text === "It waited."));
      await waitForCondition(async () => !(await channelSays()).statusDetail?.includes(early));
      record("refused, waited, then taken in", { guid: waiting.guid });

      // 7d. The Home records a text and its answer is lost: the Mac asks again, and one Run
      // answers it.
      const runCount = async () =>
        (await host.store.database.selectFrom("runs").select("id").execute()).length;
      const runsBefore = await runCount();
      const answerLost = stream.loseAnswer("ingress.commit");
      const executedOnce = waitForExecute(caller.primary.socket);
      const once = messages.receive(ownerPhone, "Taken in once?");
      await answerLost;
      await stream.close();
      expect(messages.polls.at(-1)?.after.rowId).toBeLessThan(once.rowId);
      stream = await attachMessaging(host.hostPort, computer.primary, messaging.module);
      await waitForCondition(async () => messages.polls.at(-1)?.after.guid === once.guid);
      const onceRun = await startRun(caller, await executedOnce);
      await onceRun.reply("Once.");
      await waitForCondition(async () => messages.sends.some(({ text }) => text === "Once."));
      expect(await runCount()).toBe(runsBefore + 1);
      record("answer lost after it was recorded, answered once", { guid: once.guid });

      // 8. A restart continues from the last text the Host recorded.
      const handled = messages.rows.at(-1);
      if (!handled) throw new Error("Messages has rows");
      await stream.close();
      await messaging.module.close();
      const cursors = JSON.parse(
        await readFile(join(dataDirectory, "messaging", "imessage-cursors.json"), "utf8"),
      ) as Record<string, string>;
      expect(cursors).toEqual({ [accountId]: `${handled.rowId}:${handled.guid}` });
      const pollsBeforeRestart = messages.polls.length;
      messaging = prepare();
      stream = await attachMessaging(host.hostPort, computer.primary, messaging.module);
      await waitForCondition(async () => messages.polls.length > pollsBeforeRestart);
      expect(messages.polls[pollsBeforeRestart]?.after).toEqual({
        guid: handled.guid,
        rowId: handled.rowId,
      });
      const afterRestart = await converse(caller, messages, {
        from: ownerPhone,
        reply: "Still here.",
        text: "Are you there?",
      });
      expect(afterRestart.send.to).toBe(ownerPhone);
      record("restart resumed", { cursor: cursors[accountId], firstPoll: handled.rowId });

      // 8b. With no connection assigned the Mac does not ask for deliveries, so a reply made
      // while its messaging module is away waits, and is sent as soon as the connection is
      // assigned again. A reply made while it is assigned is still claimed within a poll.
      const awayExecution = waitForExecute(caller.primary.socket);
      const asked = messages.receive(ownerPhone, "Answer me after the restart");
      await waitForCondition(async () => (await ingressStatus(asked.guid)) === "adopted");
      const awayRun = await startRun(caller, await awayExecution);
      await stream.close();
      await messaging.module.close();
      const madeWhileAway = await awayRun.reply("Made while the Mac was away.");
      await waitForCondition(async () => (await deliveryStatus(madeWhileAway)) === "pending");
      expect(messages.sends.some(({ text }) => text === "Made while the Mac was away.")).toBe(
        false,
      );
      messaging = prepare();
      const assigning = Date.now();
      stream = await attachMessaging(host.hostPort, computer.primary, messaging.module);
      await waitForCondition(async () => (await deliveryStatus(madeWhileAway)) === "sent");
      const sentAfterAssignMs = Date.now() - assigning;
      expect(
        messages.sends.filter(({ text }) => text === "Made while the Mac was away."),
      ).toHaveLength(1);
      const whileAssigned = waitForExecute(caller.primary.socket);
      messages.receive(ownerPhone, "And one more while you are here");
      const assignedRun = await startRun(caller, await whileAssigned);
      const madeWhileAssigned = await assignedRun.reply("Made while it was assigned.");
      const replied = Date.now();
      await waitForCondition(
        async () => (await deliveryStatus(madeWhileAssigned)) !== "pending",
        5_000,
      );
      const claimedAfterMs = Date.now() - replied;
      // One poll is 500 ms; allow a few for a loaded machine.
      expect(claimedAfterMs).toBeLessThan(2_500);
      await waitForCondition(async () => (await deliveryStatus(madeWhileAssigned)) === "sent");
      record("waited while away, sent on assignment; claimed within a poll", {
        claimedAfterMs,
        sentAfterAssignMs,
      });

      // 9. The Mac loses its permission: the owner is told, and nothing is lost.
      messages.withhold("Sending in Messages needs macOS Automation permission.");
      await waitForCondition(async () => (await channelStatus()) === "needs-attention");
      const attention = await host.store.database
        .selectFrom("channelConnections")
        .select(["statusDetail", "statusReason"])
        .where("id", "=", connectionId)
        .executeTakeFirstOrThrow();
      expect(attention).toEqual({
        statusDetail: "Sending in Messages needs macOS Automation permission.",
        statusReason: "permissions",
      });
      const executedMeanwhile = waitForExecute(caller.primary.socket);
      const meanwhile = messages.receive(ownerPhone, "Did this one get through?");
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      expect(await ingressStatus(meanwhile.guid)).toBeUndefined();
      messages.allow();
      await waitForCondition(async () => (await channelStatus()) === "connected", 45_000);
      const meanwhileRun = await startRun(caller, await executedMeanwhile);
      await meanwhileRun.reply("Yes, it did.");
      await waitForCondition(async () =>
        messages.sends.some(({ text }) => text === "Yes, it did."),
      );
      record("permission lost and regained", attention);

      // 9b. The person pauses the chat: the Mac stops reading Messages, and a text sent
      // meanwhile is read and answered once they resume, from where the Mac had stopped.
      const setStatus = (status: "paused" | "connected", key: string) =>
        testRpcData(
          host.origin,
          "commands.dispatch",
          {
            connectionId,
            idempotencyKey: key,
            status,
            type: "channel.connection.status.set",
          },
          { headers: host.ownerHeaders },
        );
      await setStatus("paused", "imessage-pause");
      const pollsAtPause = messages.polls.length;
      const sentWhilePaused = messages.receive(ownerPhone, "Sent while it was paused");
      expect(await ingressStatus(sentWhilePaused.guid)).toBeUndefined();
      const executedAfterResume = waitForExecute(caller.primary.socket);
      await setStatus("connected", "imessage-resume");
      await waitForCondition(async () => (await ingressStatus(sentWhilePaused.guid)) === "adopted");
      expect(messages.polls.length).toBeGreaterThan(pollsAtPause);
      const resumedRun = await startRun(caller, await executedAfterResume);
      await resumedRun.reply("Got the one from the pause.");
      await waitForCondition(async () =>
        messages.sends.some(({ text }) => text === "Got the one from the pause."),
      );
      record("paused, then resumed with what was sent meanwhile", { guid: sentWhilePaused.guid });

      // Refused, or allowed only to read, it pauses until agents may use all of it again; nothing
      // is lost, and nothing is sent meanwhile.
      const executed = waitForExecute(caller.primary.socket);
      messages.receive(ownerPhone, "Draft a note to Sam");
      const run = await startRun(caller, await executed);
      await setMessages("allow", "readOnly");
      const withheld = await run.reply("Here is the draft.");
      await waitForCondition(async () => (await bridgeState()) === "paused", 45_000);
      expect(await deliveryStatus(withheld)).not.toBe("sent");
      expect(messages.sends.map(({ text }) => text)).not.toContain("Here is the draft.");
      const held = messages.receive(ownerPhone, "Anything else?");
      expect(await ingressStatus(held.guid)).toBeUndefined();
      await setMessages("refuse");
      expect(await bridgeState()).toBe("paused");
      await setMessages("allow");
      await waitForCondition(async () => (await bridgeState()) === "active");
      await waitForCondition(async () => (await ingressStatus(held.guid)) === "adopted");
      record("the bridge resumed", { held: held.guid, withheld });

      // Ask first keeps the chat: it has its own consent.
      await setMessages("ask");
      expect(await bridgeState()).toBe("active");
      expect(await channelStatus()).toBe("connected");
      const underAsk = messages.receive(ownerPhone, "Hello?");
      await waitForCondition(async () => (await ingressStatus(underAsk.guid)) === "adopted");

      // Messages is the person's own plugin: where a company allows only its own, nothing comes in
      // through it, and what was sent meanwhile arrives once it may again.
      putCompanyInForce(host.store.database, {
        name: "Acme",
        limits: { companyOnly: ["plugins"] },
      });
      const source = {
        connectionId,
        provider: "imessage",
        runnerId: computer.runnerId,
      } as Parameters<ChannelStore["runtimeConnection"]>[0];
      const channels = new ChannelStore(host.store.database);
      expect(await channels.runtimeConnection(source)).toBeNull();
      // Neither list says it is on, and both say why it is not.
      const lists = async () => {
        const [chat] = (
          await new AgentConnectionStore(host.store.database).list(host.ownerId)
        ).filter(({ bridge }) => bridge?.channelConnectionId === connectionId);
        const [channel] = (
          await channels.dashboard(host.ownerId, [], [computer.runnerId])
        ).connections.filter(({ id }) => id === connectionId);
        return {
          chat: [chat?.state, chat?.bridge?.pausedBy, chat?.bridge?.pauseDetail],
          channel: [channel?.status, channel?.statusDetail],
        };
      };
      const reason = "Not allowed by Acme.";
      expect(await lists()).toEqual({
        chat: ["paused", "needs-attention", reason],
        channel: ["needs-attention", reason],
      });
      const underLimit = messages.receive(ownerPhone, "Under the limit");
      expect(await ingressStatus(underLimit.guid)).toBeUndefined();
      putCompanyInForce(host.store.database, { name: "Acme" });
      expect(await channels.runtimeConnection(source)).not.toBeNull();
      const { chat, channel } = await lists();
      expect([chat[0], channel]).toEqual(["active", ["connected", null]]);
      await waitForCondition(async () => (await ingressStatus(underLimit.guid)) === "adopted");

      // Removing the plugin from the Mac ends the channel and its chat for good.
      await testRpcData(
        host.origin,
        "commands.dispatch",
        {
          type: "plugins.server.uninstall",
          idempotencyKey: "imessage-uninstall",
          pluginId,
          deviceId,
        },
        { headers: host.ownerHeaders },
      );
      expect(await channelStatus()).toBe("revoked");
      // Ended, whether or not a task of it is still finishing.
      expect(["stopping", "stopped"]).toContain(await bridgeState());
      const afterRemoval = messages.receive(ownerPhone, "Still there?");
      // Closing the Mac's side finishes whatever it was still reading.
      await stream.close();
      await messaging.module.close();
      expect(await ingressStatus(afterRemoval.guid)).toBeUndefined();
      record("the plugin's removal ended the channel", { installationId });

      async function channelStatus() {
        const connection = await host.store.database
          .selectFrom("channelConnections")
          .select("status")
          .where("id", "=", connectionId)
          .executeTakeFirstOrThrow();
        return connection.status;
      }

      async function ingressCount() {
        const rows = await host.store.database
          .selectFrom("channelIngressEvents")
          .select("id")
          .where("accountId", "=", accountId)
          .execute();
        return rows.length;
      }

      async function ingressStatus(guid: string) {
        const ingress = await host.store.database
          .selectFrom("channelIngressEvents")
          .select("status")
          .where("providerEventId", "=", guid)
          .executeTakeFirst();
        return ingress?.status;
      }

      async function bridgeTaskCount() {
        const rows = await host.store.database
          .selectFrom("threads")
          .select("id")
          .where("originConnectionId", "=", bridge.id)
          .execute();
        return rows.length;
      }

      async function bridgeState() {
        const listed = await new AgentConnectionStore(host.store.database).list(host.ownerId, {
          includeRevoked: true,
        });
        return listed.find(({ id }) => id === bridge.id)?.state;
      }

      async function deliveryCount() {
        const rows = await host.store.database
          .selectFrom("bridgeDeliveries")
          .select("id")
          .where("accountId", "=", accountId)
          .execute();
        return rows.length;
      }

      async function deliveryStatus(messageId: MessageId) {
        const delivery = await host.store.database
          .selectFrom("bridgeDeliveries")
          .select("status")
          .where("messageId", "=", messageId)
          .executeTakeFirst();
        return delivery?.status;
      }

      async function expectSentDelivery(key: string) {
        // The fake Mac records the send before the Host commits its delivery receipt.
        await waitForCondition(async () => {
          const delivery = await host.store.database
            .selectFrom("bridgeDeliveries")
            .select("status")
            .where("id", "=", key as never)
            .executeTakeFirstOrThrow();
          return delivery.status === "sent";
        });
        const delivery = await host.store.database
          .selectFrom("bridgeDeliveries")
          .select(["accountId", "status"])
          .where("id", "=", key as never)
          .executeTakeFirstOrThrow();
        expect(delivery).toEqual({ accountId, status: "sent" });
      }
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      await mkdir(artifactDirectory, { recursive: true });
      await writeFile(
        join(artifactDirectory, "result.json"),
        `${JSON.stringify(
          {
            channel: failure === null ? undefined : await channelState?.().catch(String),
            failure: failure instanceof Error ? failure.message : failure,
            passed: failure === null,
            polls: messages.polls.length,
            sends: messages.sends,
            steps,
          },
          null,
          2,
        )}\n`,
      );
    }
  }, 240_000);
});

/**
 * One text into Messages, the Run it starts played by the agents Runner, and
 * the reply the Mac sent back for it.
 */
async function converse(
  caller: CallerMachine,
  messages: FakeMessages,
  input: { readonly from: string; readonly reply: string; readonly text: string },
) {
  const executed = waitForExecute(caller.primary.socket);
  messages.receive(input.from, input.text);
  const run = await startRun(caller, await executed);
  await run.reply(input.reply);
  const reply = () => messages.sends.find(({ text }) => text === input.reply);
  await waitForCondition(async () => reply() !== undefined);
  const send = reply();
  if (!send) throw new Error("The reply was not sent");
  return { send };
}

/** The engine session each provider session resumes, as a real Runner keeps it. */
const sessionReferences = new Map<string, string>();

/** The agents Runner takes a Run and says it started; `reply` answers and ends it. */
async function startRun(
  caller: CallerMachine,
  command: Awaited<ReturnType<typeof waitForExecute>>,
) {
  const context = command.command.context;
  const fence = caller.primary.fence;
  const send = (frame: Record<string, unknown>) =>
    caller.primary.socket.send(JSON.stringify({ ...fence, ...frame }));
  send({
    commandId: command.command.commandId,
    correlationId: command.command.correlationId,
    type: "runner.command-accepted",
  });
  send({
    bindingGeneration: context.bindingGeneration,
    harnessInstanceId: context.harnessInstanceId,
    providerSessionId: context.providerSessionId,
    providerSessionReference: sessionReference(context.providerSessionId),
    runId: context.runId,
    threadId: context.threadId,
    type: "runner.session-bound",
  });
  let ordinal = 0;
  const emit = (type: string, data: unknown) =>
    send({
      event: {
        bindingGeneration: context.bindingGeneration,
        data,
        emittedAt: new Date().toISOString(),
        environmentId: caller.environmentId,
        ordinal: ordinal++,
        runId: context.runId,
        threadId: context.threadId,
        type,
      },
      type: "runner.event",
    });
  caller.primary.activeRunIds = [...caller.primary.activeRunIds, context.runId];
  emit("run.started", { status: "running" });
  return {
    reply: async (text: string): Promise<MessageId> => {
      const messageId = createId("message");
      emit("assistant.message", { content: [{ text, type: "text" }], messageId });
      emit("run.completed", { status: "completed" });
      caller.primary.activeRunIds = caller.primary.activeRunIds.filter(
        (runId) => runId !== context.runId,
      );
      return messageId;
    },
  };
}

function sessionReference(providerSessionId: string): string {
  const kept = sessionReferences.get(providerSessionId) ?? `codex:${randomUUID()}`;
  sessionReferences.set(providerSessionId, kept);
  return kept;
}

type FakeMessages = ReturnType<typeof fakeMessages>;

/** The reply a send names, without what the Runner adds for the app. */
const replyIn = (request: FakePluginAppRequest) =>
  imessageParams["imessage/send"].strip().parse(request.params);

/**
 * This Mac's Messages as its plugin's app reports it: an account signed in for the
 * bot, a history that already holds one text from before setup, one claim on
 * the account, and sends made once per key.
 */
function fakeMessages() {
  const account = { handle: "bot@example.com", id: "5D1C7A0E-0000-4000-8000-00000000B0B0" };
  const rows: IMessageRow[] = [];
  const polls: { readonly after: IMessagePosition; readonly owner: string }[] = [];
  const secondPoll = Promise.withResolvers<void>();
  const sends: {
    readonly accountId: string;
    readonly key: string;
    readonly owner: string;
    readonly text: string;
    readonly to: string;
  }[] = [];
  const receipts = new Map<string, { readonly key: string; readonly sentAt: string }>();
  let claim: string | null = null;
  let nextRowId = 39;
  let withheld: string | null = null;
  let loseConfirmation = false;
  let loseBridgeAnswer = false;
  const unconfirmed = new Set<string>();
  const messages = {
    account,
    loseNextConfirmation() {
      loseConfirmation = true;
    },
    loseNextBridgeAnswer() {
      loseBridgeAnswer = true;
    },
    allow() {
      withheld = null;
    },
    answer(request: FakePluginAppRequest): FakeDesktopAnswer | undefined {
      if (withheld !== null && request.method.startsWith("imessage/")) {
        return { error: { code: "permission-required", message: withheld } };
      }
      if (request.method === "imessage/send") {
        const params = replyIn(request);
        if (loseBridgeAnswer) {
          loseBridgeAnswer = false;
          messages.result(request);
          return {
            error: { code: "outcome-unknown", message: "The bridge lost the send answer." },
          };
        }
        if (loseConfirmation) {
          loseConfirmation = false;
          unconfirmed.add(params.key);
          sends.push(params);
        }
        if (unconfirmed.has(params.key)) {
          return {
            error: {
              code: "delivery-unconfirmed",
              message:
                "This reply may already have been sent. Check Messages on this Mac; Opensteer will not send it again.",
            },
          };
        }
      }
      const result = messages.result(request);
      return result === undefined ? undefined : { result };
    },
    result(request: FakePluginAppRequest): unknown {
      switch (request.method) {
        case "imessage/account": {
          const last = rows.at(-1);
          return { account, end: last ? { guid: last.guid, rowId: last.rowId } : null };
        }
        case "imessage/poll": {
          const params = imessageParams["imessage/poll"].strip().parse(request.params);
          polls.push({ after: params.after, owner: params.owner });
          if (polls.length === 2) secondPoll.resolve();
          if (claim !== null && claim !== params.owner) {
            return { account: "current", claim: "busy", cursor: "valid", rows: [] };
          }
          claim = params.owner;
          return {
            account: params.accountId === account.id ? "current" : "changed",
            claim: "held",
            cursor: "valid",
            rows: rows.filter(({ rowId }) => rowId > params.after.rowId).slice(0, params.limit),
          };
        }
        case "imessage/send": {
          const params = replyIn(request);
          const kept = receipts.get(params.key);
          if (kept) return kept;
          sends.push(params);
          const receipt = { key: params.key, sentAt: new Date().toISOString() };
          receipts.set(params.key, receipt);
          return receipt;
        }
        default:
          return undefined;
      }
    },
    polls,
    secondPoll: secondPoll.promise,
    receive(handle: string, text: string, guid?: string) {
      nextRowId += 1;
      const row = {
        guid: guid ?? `G${nextRowId}`,
        message: { handle, sentAt: new Date().toISOString(), text },
        rowId: nextRowId,
      };
      rows.push(row);
      return row;
    },
    rows,
    sends,
    /** Every iMessage call refused as the app refuses one it has no permission for. */
    withhold(sentence: string) {
      withheld = sentence;
    },
  };
  messages.receive(ownerPhone, "An old text nobody should answer");
  return messages;
}
