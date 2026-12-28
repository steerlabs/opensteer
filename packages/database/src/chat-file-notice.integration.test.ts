import type { NormalizedChannelEvent } from "@opensteer/channel-core";
import { describe, expect, it } from "vitest";
import {
  chatMessageText,
  chatNotices,
  decideBridgeIngress,
  recordBridgeIngress,
} from "./bridge-ingress.js";
import { describeStore } from "./store.integration.test-support.js";

describe("chatMessageText", () => {
  it("names artifact attachments to the agent without forwarding bytes", () => {
    const base: Omit<NormalizedChannelEvent, "content"> = {
      accountExternalId: "T1",
      actor: { displayName: "Ada", externalUserId: "U1" },
      conversation: {
        displayName: null,
        externalConversationId: "D1",
        externalScopeId: "T1",
        externalThreadId: null,
        type: "dm",
      },
      eventId: "Ev1",
      occurredAt: "2026-08-10T00:00:00.000Z",
      provider: "slack",
      providerMessageId: "1.1",
      trigger: "direct-message",
    };

    expect(
      chatMessageText({
        ...base,
        content: [
          { text: "Why is this red?", type: "text" },
          { artifactId: "F1", mediaType: "image/png", name: "screen.png", type: "artifact" },
        ],
      }),
    ).toBe("Why is this red?\n[screen.png not forwarded from the chat]");

    expect(
      chatMessageText({
        ...base,
        content: [
          { artifactId: "F2", mediaType: "application/pdf", name: "report.pdf", type: "artifact" },
          {
            artifactId: "F3",
            mediaType: "application/octet-stream",
            name: "   ",
            type: "artifact",
          },
        ],
      }),
    ).toBe("[report.pdf not forwarded from the chat]\n[file not forwarded from the chat]");
  });
});

describeStore("chat messages with files", (storeIt) => {
  storeIt(
    "names the file to the agent and tells an admitted sender that files in chat are not read",
    async ({ storeFixture }) => {
      const bridge = await storeFixture.createBridgeFixture("file-notice");
      const { channels, configured, fixture } = bridge;
      const { database } = storeFixture;

      const statusLines = async () =>
        (
          await database
            .selectFrom("bridgeDeliveries")
            .select("content")
            .where("bridgeId", "=", bridge.bridge.id)
            .where("kind", "=", "status")
            .orderBy("createdAt")
            .execute()
        ).map(({ content }) => (content as readonly { readonly text: string }[])[0]?.text);

      // A plain text message queues no file notice.
      const plainCommitted = await channels.commitIngress(
        configured.connection.id,
        bridge.event({ eventId: "plain", text: "Hello" }),
      );
      const plainClaim = await channels.claimIngress("file-notice-worker");
      expect(plainClaim?.id).toBe(plainCommitted.ingressId);
      const plainDecision = await decideBridgeIngress(database, {
        ingressId: plainClaim!.id,
        claimToken: plainClaim!.claimToken,
      });
      expect(plainDecision).toMatchObject({ kind: "work", text: "Hello" });
      if (plainDecision.kind !== "work") throw new Error("Expected work decision");
      await recordBridgeIngress(database, {
        ingressId: plainClaim!.id,
        claimToken: plainClaim!.claimToken,
        conversationId: plainDecision.conversationId,
        taskId: fixture.thread.id,
      });
      expect(await statusLines()).toEqual([]);

      // A file-only message names the file to the agent and tells the sender once on adoption.
      const fileEvent: NormalizedChannelEvent = {
        ...bridge.event({ eventId: "file-only" }),
        content: [
          { artifactId: "F1", mediaType: "image/png", name: "screen.png", type: "artifact" },
        ],
      };
      const fileCommitted = await channels.commitIngress(configured.connection.id, fileEvent);
      const fileClaim = await channels.claimIngress("file-notice-worker");
      expect(fileClaim?.id).toBe(fileCommitted.ingressId);
      const fileDecision = await decideBridgeIngress(database, {
        ingressId: fileClaim!.id,
        claimToken: fileClaim!.claimToken,
      });
      expect(fileDecision).toMatchObject({
        kind: "work",
        text: "[screen.png not forwarded from the chat]",
      });
      if (fileDecision.kind !== "work") throw new Error("Expected work decision");
      await recordBridgeIngress(database, {
        ingressId: fileClaim!.id,
        claimToken: fileClaim!.claimToken,
        conversationId: fileDecision.conversationId,
        taskId: fixture.thread.id,
      });
      expect(await statusLines()).toEqual([chatNotices.filesNotRead]);

      // An unauthorized stranger sending a file hears nothing.
      const strangerEvent: NormalizedChannelEvent = {
        ...bridge.event({ eventId: "stranger-file", externalUserId: "U-STRANGER" }),
        content: [
          { artifactId: "F2", mediaType: "image/png", name: "secret.png", type: "artifact" },
        ],
      };
      const strangerCommitted = await channels.commitIngress(
        configured.connection.id,
        strangerEvent,
      );
      const strangerClaim = await channels.claimIngress("file-notice-worker");
      expect(strangerClaim?.id).toBe(strangerCommitted.ingressId);
      const strangerDecision = await decideBridgeIngress(database, {
        ingressId: strangerClaim!.id,
        claimToken: strangerClaim!.claimToken,
      });
      expect(strangerDecision.kind).toBe("ignored");
      expect(await statusLines()).toEqual([chatNotices.filesNotRead]);
    },
  );

  storeIt(
    "skips the file notice in recordBridgeIngress when the sender may no longer write",
    async ({ storeFixture }) => {
      const bridge = await storeFixture.createBridgeFixture("file-notice-recheck");
      const { channels, configured, fixture } = bridge;
      const { database } = storeFixture;

      const statusLines = async () =>
        (
          await database
            .selectFrom("bridgeDeliveries")
            .select("content")
            .where("bridgeId", "=", bridge.bridge.id)
            .where("kind", "=", "status")
            .orderBy("createdAt")
            .execute()
        ).map(({ content }) => (content as readonly { readonly text: string }[])[0]?.text);

      const fileEvent: NormalizedChannelEvent = {
        ...bridge.event({ eventId: "file-before-unlink" }),
        content: [
          { artifactId: "F1", mediaType: "image/png", name: "screen.png", type: "artifact" },
        ],
      };
      const committed = await channels.commitIngress(configured.connection.id, fileEvent);
      const claim = await channels.claimIngress("file-notice-recheck-worker");
      expect(claim?.id).toBe(committed.ingressId);
      const decision = await decideBridgeIngress(database, {
        ingressId: claim!.id,
        claimToken: claim!.claimToken,
      });
      expect(decision.kind).toBe("work");
      if (decision.kind !== "work") throw new Error("Expected work decision");

      // The sender is unlinked before recordBridgeIngress commits.
      await database
        .updateTable("channelIdentities")
        .set({ linkedUserId: null, status: "unlinked", updatedAt: new Date() })
        .where("accountId", "=", configured.account.id)
        .where("externalUserId", "=", fileEvent.actor.externalUserId)
        .execute();

      await recordBridgeIngress(database, {
        ingressId: claim!.id,
        claimToken: claim!.claimToken,
        conversationId: decision.conversationId,
        taskId: fixture.thread.id,
      });
      expect(await statusLines()).toEqual([]);
    },
  );

  storeIt(
    "treats stop with an attached file as an interrupt on an open task",
    async ({ storeFixture }) => {
      const bridge = await storeFixture.createBridgeFixture("stop-with-file");
      const { channels, configured, fixture } = bridge;
      const { database } = storeFixture;

      // Without an open task, stop with a file attached does not start a new task.
      const beforeOpen: NormalizedChannelEvent = {
        ...bridge.event({ eventId: "stop-before-open" }),
        content: [
          { text: "stop", type: "text" },
          { artifactId: "F0", mediaType: "image/png", name: "screen.png", type: "artifact" },
        ],
      };
      const beforeCommitted = await channels.commitIngress(configured.connection.id, beforeOpen);
      const beforeClaim = await channels.claimIngress("stop-with-file-worker");
      expect(beforeClaim?.id).toBe(beforeCommitted.ingressId);
      expect(
        await decideBridgeIngress(database, {
          ingressId: beforeClaim!.id,
          claimToken: beforeClaim!.claimToken,
        }),
      ).toEqual({ kind: "ignored", reason: "Nothing is running here to stop" });

      // Bind an open task belonging to this bridge to the conversation.
      await database
        .updateTable("threads")
        .set({ originConnectionId: bridge.bridge.id })
        .where("id", "=", fixture.thread.id)
        .execute();
      const startCommitted = await channels.commitIngress(
        configured.connection.id,
        bridge.event({ eventId: "start-task", text: "Start working" }),
      );
      const startClaim = await channels.claimIngress("stop-with-file-worker");
      expect(startClaim?.id).toBe(startCommitted.ingressId);
      const startDecision = await decideBridgeIngress(database, {
        ingressId: startClaim!.id,
        claimToken: startClaim!.claimToken,
      });
      expect(startDecision.kind).toBe("work");
      if (startDecision.kind !== "work") throw new Error("Expected work decision");
      await recordBridgeIngress(database, {
        ingressId: startClaim!.id,
        claimToken: startClaim!.claimToken,
        conversationId: startDecision.conversationId,
        taskId: fixture.thread.id,
      });

      const stopEvent: NormalizedChannelEvent = {
        ...bridge.event({ eventId: "stop-with-file" }),
        content: [
          { text: "stop", type: "text" },
          { artifactId: "F1", mediaType: "image/png", name: "screen.png", type: "artifact" },
        ],
      };
      const stopCommitted = await channels.commitIngress(configured.connection.id, stopEvent);
      const stopClaim = await channels.claimIngress("stop-with-file-worker");
      expect(stopClaim?.id).toBe(stopCommitted.ingressId);
      const stopDecision = await decideBridgeIngress(database, {
        ingressId: stopClaim!.id,
        claimToken: stopClaim!.claimToken,
      });
      expect(stopDecision).toMatchObject({
        kind: "work",
        action: "interrupt",
        taskId: fixture.thread.id,
      });
    },
  );
});
