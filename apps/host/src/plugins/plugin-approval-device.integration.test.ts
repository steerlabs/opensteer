import { requestSettlementLabel } from "@opensteer/core";
import { requestSettlementActor } from "@opensteer/database";
import { describeStore } from "@opensteer/database/test-support/store";
import { expect } from "vitest";
import { testHostApiContext } from "../server/test-host-api-context.js";
import { recordPluginApprovalDevice } from "./plugin-approval-device.js";

describeStore("plugin approval history", (it) => {
  it("labels browser approvals and preserves a known device", async ({ storeFixture }) => {
    const { database } = storeFixture;
    const { userId } = await storeFixture.startRunFixture("plugin-approval-device");
    for (const [initialDevice, headers, expected] of [
      ["Unknown device", { origin: "https://host.example.test" }, "Web browser"],
      ["Unknown device", { "user-agent": "Mozilla/5.0 (Macintosh) Chrome/141.0" }, "Chrome on Mac"],
      ["iPhone", { origin: "https://host.example.test" }, "iPhone"],
    ] as const) {
      const session = testHostApiContext(userId).session!;
      const now = new Date();
      await database
        .insertInto("authSessions")
        .values({
          id: session.id,
          userId,
          token: crypto.randomUUID(),
          expiresAt: new Date(session.expiresAt),
          absoluteExpiresAt: new Date(session.absoluteExpiresAt),
          deviceLabel: initialDevice,
          lastSeenAt: now,
          createdAt: now,
          updatedAt: now,
          ipAddress: null,
          userAgent: null,
        })
        .execute();

      await recordPluginApprovalDevice(database, session, headers);
      const settlementProvenance = await database
        .transaction()
        .execute((tx) => requestSettlementActor(tx, userId, session.id));
      expect(requestSettlementLabel({ status: "fulfilled", settlementProvenance })).toBe(
        `Allowed on ${expected}`,
      );
      expect(requestSettlementLabel({ status: "declined", settlementProvenance })).toBe(
        `Declined on ${expected}`,
      );
    }
  });
});
