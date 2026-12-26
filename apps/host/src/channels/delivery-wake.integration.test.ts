import { ChannelStore } from "@opensteer/database";
import { createStoreFixture, testMessagingRunnerId } from "@opensteer/database/test-support/store";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ChannelService } from "./channel-service.js";

/**
 * A messaging computer asks for work when the Host says there is some. What the Host announces is
 * read with the conditions a claim is, so everything here also claims: an announced delivery is
 * handed out, and one that would not be is never announced.
 */
describe("ChannelService announcing deliveries", () => {
  let storeFixture: Awaited<ReturnType<typeof createStoreFixture>>;
  let service: ChannelService;
  let channels: ChannelStore;
  const deliveriesAvailable = vi.fn();
  const errors: unknown[] = [];
  const announced = (within = 5_000) =>
    vi.waitFor(() => expect(deliveriesAvailable).toHaveBeenCalledWith(testMessagingRunnerId), {
      timeout: within,
      interval: 10,
    });
  /** How many times the Host has read what there is to announce. It reads one at a time. */
  const reads = { ended: 0, started: 0 };
  /** A read that began after everything before this call has ended. */
  const settled = async () => {
    const { started } = reads;
    service.wakeDeliveries();
    await vi.waitFor(() => expect(reads.ended).toBeGreaterThan(started), {
      timeout: 5_000,
      interval: 10,
    });
  };

  beforeAll(async () => {
    storeFixture = await createStoreFixture();
    channels = new ChannelStore(storeFixture.database);
    const drain = channels.claimableDeliveryRunners.bind(channels);
    const probe = channels.hasOpenDeliveries.bind(channels);
    channels.hasOpenDeliveries = async () => {
      reads.started += 1;
      const open = await probe();
      if (!open) reads.ended += 1;
      return open;
    };
    channels.claimableDeliveryRunners = async () => {
      const found = await drain();
      reads.ended += 1;
      return found;
    };
    service = new ChannelService({
      channels,
      credentials: { materializeForChannelRuntime: async () => ({}) } as never,
      relay: { connectedRunnerIds: () => [], deliveriesAvailable } as never,
      store: storeFixture.store,
      bridgeTools: () => ({}) as never,
      onError: (error) => errors.push(error),
    });
    storeFixture.observePersonalReactions({
      notice: () => undefined,
      reaction: ({ type }) => {
        if (type === "channelDeliveriesChanged") service.wakeDeliveries();
      },
    });
    service.start();
  }, 120_000);

  afterAll(async () => {
    await service?.close();
    await storeFixture?.close();
    expect(errors).toEqual([]);
  }, 60_000);

  it("follows one conversation from its commit through a retry, a pause, a seal and a lost lease", async () => {
    const { configured, conversationId } = await storeFixture.createChannelDeliveryFixture("wake");
    const { database } = storeFixture;
    const claim = async () => {
      const claimed = await service.claimDelivery(testMessagingRunnerId, 30);
      if (!claimed) throw new Error("Nothing was handed out");
      return { claimToken: claimed.claimToken, deliveryId: claimed.delivery.id };
    };
    const started = async () => {
      const claimed = await claim();
      await service.startDeliveryAttempt(claimed.deliveryId, claimed.claimToken);
      return claimed;
    };

    await settled();
    expect(deliveriesAvailable).not.toHaveBeenCalled();

    // Committed: announced by the commit alone.
    await storeFixture.sayInChannel(conversationId, "first");
    await announced();
    const first = await started();
    // In flight, it holds its conversation: what is said behind it is not announced yet.
    deliveriesAvailable.mockClear();
    await storeFixture.sayInChannel(conversationId, "second");
    await settled();
    expect(deliveriesAvailable).not.toHaveBeenCalled();
    expect(await service.claimDelivery(testMessagingRunnerId, 30)).toBeNull();

    // A refusal to be retried: announced when its time comes, and not before.
    let announcedAt = 0;
    deliveriesAvailable.mockImplementationOnce(() => {
      announcedAt = Date.now();
    });
    await service.finishDelivery({
      ...first,
      error: "slow down",
      outcome: "retryable-failed",
      retryAfterSeconds: 1,
    });
    const { nextAttemptAt } = await database
      .selectFrom("bridgeDeliveries")
      .select("nextAttemptAt")
      .where("id", "=", first.deliveryId as never)
      .executeTakeFirstOrThrow();
    await announced(20_000);
    // The database stamps a retry on its own clock, which may differ a little from this one.
    expect(announcedAt).toBeGreaterThan(nextAttemptAt.getTime() - 500);
    const retried = await started();
    expect(retried.deliveryId).toBe(first.deliveryId);

    // Sent: its computer claims the one behind it by itself, as it does after every send.
    await service.finishDelivery({ ...retried, outcome: "sent", receipt: {} });

    // Its account is not connected: held, not announced. Connected again, it is.
    const health = (status: "connecting" | "connected") =>
      service.handleRuntimeRequest(testMessagingRunnerId, {
        operation: "connection.health",
        payload: { connectionId: configured.connection.id, detail: null, reason: null, status },
      } as never);
    await health("connecting");
    expect(await service.claimDelivery(testMessagingRunnerId, 30)).toBeNull();
    deliveriesAvailable.mockClear();
    await health("connected");
    await announced();

    // Sealed for a move, nothing leaves; unsealed, the Host wakes its work and it goes.
    await database
      .insertInto("mainComputer")
      .values({
        singletonKey: "primary",
        leaseUntil: new Date(Date.now() + 60 * 60_000),
        sealedAt: new Date(),
        sealedTransferId: "trf_delivery_wake",
        change: null,
      })
      .execute();
    deliveriesAvailable.mockClear();
    service.wakeDeliveries();
    expect(await service.claimDelivery(testMessagingRunnerId, 30)).toBeNull();
    expect(deliveriesAvailable).not.toHaveBeenCalled();
    await database
      .updateTable("mainComputer")
      .set({ sealedAt: null, sealedTransferId: null })
      .execute();
    service.wake();
    await announced();

    // Claimed by a computer that then goes silent before it sends: the lease runs out, the reply
    // goes back to wait, and that is announced too.
    const lost = await claim();
    deliveriesAvailable.mockClear();
    await database
      .updateTable("bridgeDeliveries")
      .set({ claimExpiresAt: new Date(Date.now() + 1_000) })
      .where("id", "=", lost.deliveryId as never)
      .execute();
    service.wakeDeliveries();
    await announced(10_000);
    const last = await started();
    expect(last.deliveryId).toBe(lost.deliveryId);
    await service.finishDelivery({ ...last, outcome: "sent", receipt: {} });

    // All sent, once each: nothing is left to announce, or to look at again.
    await settled();
    deliveriesAvailable.mockClear();
    await settled();
    expect(deliveriesAvailable).not.toHaveBeenCalled();
    expect(await channels.claimableDeliveryRunners()).toEqual({ nextDue: null, runnerIds: [] });
    expect(
      await database
        .selectFrom("bridgeDeliveries")
        .select(["attempts", "status"])
        .where("conversationId", "=", conversationId)
        .orderBy("createdAt")
        .execute(),
    ).toEqual([
      { attempts: 2, status: "sent" },
      { attempts: 1, status: "sent" },
    ]);
  }, 120_000);

  it("announces to the computer that holds the account, and to no other", async () => {
    const { configured, conversationId } =
      await storeFixture.createChannelDeliveryFixture("wake-moved");
    const { database } = storeFixture;
    const other = "rnr_00000000-0000-4000-8000-0000000000c7";
    await storeFixture.enrollMessagingRunner(other as never, "Another messaging service");
    await storeFixture.insertChannelDelivery({
      accountId: configured.account.id,
      conversationId,
      status: "pending",
    });
    expect((await channels.claimableDeliveryRunners()).runnerIds).toEqual([testMessagingRunnerId]);
    await database
      .updateTable("channelConnections")
      .set({ runnerId: other as never })
      .where("id", "=", configured.connection.id)
      .execute();
    expect((await channels.claimableDeliveryRunners()).runnerIds).toEqual([other]);
    // Held by none, it waits for whichever takes over.
    await database
      .updateTable("channelConnections")
      .set({ runnerId: null })
      .where("id", "=", configured.connection.id)
      .execute();
    expect(await channels.claimableDeliveryRunners()).toEqual({ nextDue: null, runnerIds: [] });
  }, 60_000);
});
