import { everythingAgentGrant } from "@opensteer/core";
import { expect } from "vitest";
import { AgentConnectionStore } from "./agent-connection-store.js";
import { putCompanyInForce } from "./company.test-support.js";
import { openCleanups } from "./connection-disconnect.js";
import { decideBridgeIngress } from "./bridge-ingress.js";
import { runOnMessages } from "./messages-chat.test-support.js";
import { describeStore, testMessagingRunnerId } from "./store.integration.test-support.js";
import { refreshAgentQueues } from "./thread-store.js";

const refused = "Not allowed by Acme.";
const agentsOnly = { name: "Acme", limits: { companyOnly: ["agents"] } };

describeStore("Other agents and chats where the company allows only its own", (it) => {
  it("may do nothing while the limit is in force, and hold what they queued until it goes", async ({
    storeFixture,
  }) => {
    const { database, store, createRunFixture } = storeFixture;
    const { userId, environmentId, harnessInstance, thread } =
      await createRunFixture("company-agents");
    const connections = new AgentConnectionStore(database);
    const agent = await connections.create({
      userId,
      label: "Outside agent",
      clientName: "Outside agent",
      accessMode: "full-access",
      resource: "http://127.0.0.1/mcp",
      expiresAt: new Date(Date.now() + 60 * 60_000),
      grant: everythingAgentGrant,
    });
    await connections.connect(agent.id, { accessHash: "outside" });
    const task = async (key: string, more: object = {}) => {
      const created = await store.createThread({
        createdBy: userId,
        environmentId,
        harnessInstanceId: harnessInstance.id,
        idempotencyKey: key,
        modelSelection: thread.modelSelection,
        title: key,
        ...more,
      });
      const { command } = await store.enqueueThreadInput({
        requestedBy: userId,
        threadId: created.thread.id,
        content: [{ type: "text", text: "Go on" }],
        source: { kind: "human" },
        policy: "queue",
        idempotencyKey: `${key}-turn`,
      });
      return command!.id;
    };
    const theirs = await task("The agent's own task", {
      authority: {
        kind: "connection",
        connectionId: agent.id,
        userId,
        accessMode: "full-access",
      },
    });
    const mine = await task("The person's task");
    const admitted = (subject: Parameters<typeof store.admitExecution>[0]["subject"]) =>
      store.admitExecution({ ownerUserId: userId, subject }).then(
        () => "goes on",
        (error: Error) => error.message,
      );
    const asAgent = () => admitted({ kind: "connection", agentConnectionId: agent.id });
    const leaving = async () => (await store.listPendingCommands()).map(({ id }) => id).toSorted();
    expect(await asAgent()).toBe("goes on");
    expect(await leaving()).toEqual([theirs, mine].toSorted());

    putCompanyInForce(database, agentsOnly);
    expect(await asAgent()).toBe(refused);
    // The person's own work goes on; the agent's waits, whoever hands it out.
    expect(await admitted({ kind: "person" })).toBe("goes on");
    expect(await leaving()).toEqual([mine]);
    expect(await store.claimCommand(theirs, "held")).toBeNull();
    expect(await store.claimCommand(mine, "mine")).not.toBeNull();
    // It is no end: nothing is cleaned up, and the person still sees the agent among theirs.
    expect(await openCleanups(database)).toEqual([]);
    expect((await connections.list(userId)).map(({ id }) => id)).toEqual([agent.id]);
    const { status } = await database
      .selectFrom("runs")
      .innerJoin("commands", "commands.runId", "runs.id")
      .select("runs.status")
      .where("commands.id", "=", theirs)
      .executeTakeFirstOrThrow();
    expect(status).toBe("queued");

    // Another limit is none for them.
    putCompanyInForce(database, { name: "Acme", limits: { companyOnly: ["computers"] } });
    expect(await asAgent()).toBe("goes on");
    expect(await store.claimCommand(theirs, "free")).not.toBeNull();
    // Whoever the person disconnected stays out, with or without a company.
    putCompanyInForce(database, agentsOnly);
    await connections.revoke(userId, agent.id);
    putCompanyInForce(database, null);
    expect(await asAgent()).not.toBe("goes on");
  });

  it("says why a message waits for its agent, and those behind it, while the limit is in force", async ({
    storeFixture,
  }) => {
    const { database, store, createRunFixture } = storeFixture;
    const { userId, environmentId, harnessInstance, thread } =
      await createRunFixture("company-waiting-message");
    const connections = new AgentConnectionStore(database);
    const agent = await connections.create({
      userId,
      label: "Outside agent",
      clientName: "Outside agent",
      accessMode: "full-access",
      resource: "http://127.0.0.1/mcp",
      expiresAt: new Date(Date.now() + 60 * 60_000),
      grant: everythingAgentGrant,
    });
    await connections.connect(agent.id, { accessHash: "waiting-message" });
    const authority = {
      kind: "connection",
      connectionId: agent.id,
      userId,
      accessMode: "full-access",
    } as const;
    const task = async (title: string, more: object = {}) => {
      const created = await store.createThread({
        createdBy: userId,
        environmentId,
        harnessInstanceId: harnessInstance.id,
        idempotencyKey: title,
        modelSelection: thread.modelSelection,
        title,
        ...more,
      });
      return created.thread.id;
    };
    let count = 0;
    const send = (threadId: typeof thread.id, more: object = {}) =>
      store.enqueueThreadInput({
        requestedBy: userId,
        threadId,
        content: [{ type: "text", text: "Go on" }],
        source: { kind: "human" },
        policy: "queue",
        idempotencyKey: `waiting-${count++}`,
        ...more,
      });
    const reasons = async (threadId: typeof thread.id) =>
      (await store.getThreadInputQueue({ threadId, requestedBy: userId })).items.map(
        ({ input }) => input.waitingReason,
      );
    const revision = async (threadId: typeof thread.id) =>
      (await store.getThreadInputQueue({ threadId, requestedBy: userId })).revision;
    const theirs = await task("Begun by the agent", { authority });
    const own = await task("The person's own");
    const plain = await task("Without an agent");
    // Each has a Run to come already, so what follows waits in line.
    for (const threadId of [theirs, own, plain]) await send(threadId);
    await send(theirs);
    await send(own);
    await send(own, {
      source: { kind: "connection", connectionId: agent.id },
      authority,
    });
    await send(own);
    await send(plain);
    const all = () => Promise.all([theirs, own, plain].map(reasons));
    const none = [[undefined], [undefined, undefined, undefined], [undefined]];
    expect(await all()).toEqual(none);

    const before = await revision(theirs);
    putCompanyInForce(database, agentsOnly);
    await refreshAgentQueues(database);
    // The agent's own message holds back what the person wrote after it, and nothing before it.
    expect(await all()).toEqual([[refused], [undefined, refused, refused], [undefined]]);
    // The apps hear it now, not with the next change of the queue.
    expect(BigInt(await revision(theirs))).toBeGreaterThan(BigInt(before));

    putCompanyInForce(database, null);
    const held = await revision(theirs);
    await refreshAgentQueues(database);
    expect(await all()).toEqual(none);
    expect(BigInt(await revision(theirs))).toBeGreaterThan(BigInt(held));
  });

  it("holds a chat's reply, and sends it afterwards", async ({ storeFixture }) => {
    const { insertChannelDelivery, database } = storeFixture;
    const { channels, conversationId, configured } =
      await storeFixture.createChannelDeliveryFixture("company-chat");
    const id = await insertChannelDelivery({
      accountId: configured.account.id,
      conversationId,
      status: "pending",
    });
    const claimed = async () =>
      (await channels.claimDelivery(testMessagingRunnerId))?.delivery.id ?? null;
    putCompanyInForce(database, agentsOnly);
    expect(await claimed()).toBeNull();
    putCompanyInForce(database, null);
    expect(await claimed()).toBe(id);
  });

  it("keeps what waits in a chat through a plugin it does not allow, both ways", async ({
    storeFixture,
  }) => {
    const { insertChannelDelivery, database } = storeFixture;
    const { channels, conversationId, configured, fixture } =
      await storeFixture.createChannelDeliveryFixture("company-messages");
    const { runnerId } = fixture;
    await runOnMessages(database, fixture, configured.connection.id);
    const claimed = () => channels.claimDelivery(runnerId);
    const status = async (id: string) =>
      (
        await database
          .selectFrom("bridgeDeliveries")
          .select("status")
          .where("id", "=", id as never)
          .executeTakeFirstOrThrow()
      ).status;
    const reply = await insertChannelDelivery({
      accountId: configured.account.id,
      conversationId,
      status: "pending",
    });
    const { ingressId } = await channels.commitIngress(configured.connection.id, {
      accountExternalId: "T-company-messages",
      actor: { displayName: "Ann", externalUserId: "U-ann" },
      content: [{ type: "text", text: "Do this later" }],
      conversation: {
        displayName: "#delivery-company-messages",
        externalConversationId: "C-delivery-company-messages",
        externalScopeId: "T-company-messages",
        externalThreadId: null,
        type: "channel",
      },
      eventId: "held",
      occurredAt: new Date().toISOString(),
      provider: "slack",
      providerMessageId: "held",
      trigger: "mention",
    });
    // On its way as the limit comes: it goes back unsent, and is not for good.
    const under = (await claimed())!;
    const message = (await channels.claimIngress("company-worker"))!;
    putCompanyInForce(database, { name: "Acme", limits: { companyOnly: ["plugins"] } });
    await expect(
      channels.startDeliveryAttempt(under.delivery.id, under.claimToken),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(await status(reply)).toBe("pending");
    expect(
      await decideBridgeIngress(database, {
        ingressId: message.id,
        claimToken: message.claimToken,
      }),
    ).toEqual({ kind: "waiting" });
    // Nobody is offered it meanwhile, and nothing is due that would have anybody look again.
    expect(await channels.claimableDeliveryRunners()).toEqual({ nextDue: null, runnerIds: [] });
    expect(await claimed()).toBeNull();
    expect(await channels.claimIngress("company-worker")).toBeNull();
    expect(await channels.nextIngressDeadline(new Date())).toBeNull();

    putCompanyInForce(database, null);
    const again = (await claimed())!;
    expect(again.delivery.id).toBe(reply);
    await channels.startDeliveryAttempt(again.delivery.id, again.claimToken);
    expect(await status(reply)).toBe("attempt-started");
    expect((await channels.claimIngress("company-worker"))?.id).toBe(ingressId);
  });
});
