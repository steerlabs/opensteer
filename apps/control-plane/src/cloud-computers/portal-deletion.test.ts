import {
  CloudComputerIdSchema,
  ControlPlaneAccountIdSchema,
  type CloudComputerView,
} from "@opensteer/control-plane-protocol";
import Fastify from "fastify";
import { expect, it } from "vitest";
import { deletionView } from "./deletion-view.js";
import { cloudComputerPortalPath } from "./portal-pages.js";
import { registerCloudComputerPortal } from "./portal-routes.js";
import type { CloudComputerStore } from "./store.js";

it("keeps a guest’s recorded deletion dates across the last automatic refresh and a reload", async () => {
  const app = Fastify();
  const preview = { freeUntil: "2030-03-14" };
  let rows: CloudComputerView[] = [];
  const store = {
    preview,
    beforeStart: async () => null,
    previewOf: async () => preview,
    offerFor: async () => null,
    listForAccount: async () => rows,
    browserOnly: { place: async () => null },
    salesClosed: true,
  };
  const requested = new Date("2030-01-13T22:00:00Z");
  const removed = new Date("2030-01-14T01:00:00Z");
  registerCloudComputerPortal(app, {
    cloudComputers: store as unknown as CloudComputerStore,
    accountPath: "/account",
    signOutPath: "/sign-out",
    signInPath: "/sign-in",
    signIn: { googleSignIn: true, appleSignIn: false },
    guard: () => {},
    portalOrigin: new URL("https://portal.example.test"),
    fonts: undefined,
    downloadUrl: undefined,
    readSession: async () => ({
      accountId: ControlPlaneAccountIdSchema.parse("acct_00000000-0000-4000-8000-000000000001"),
      email: "guest@example.test",
      displayName: "Guest",
      accountSessionId: "test",
      accountSessionCreatedAt: requested,
      expiresAt: removed,
    }),
  });
  const get = async () => {
    const response = await app.inject({ method: "GET", url: cloudComputerPortalPath });
    expect(response.statusCode).toBe(200);
    return response;
  };
  const computer = {
    id: CloudComputerIdSchema.parse("cc_00000000-0000-4000-8000-000000000001"),
    given: true,
    personalLinux: true,
    noBrowser: true,
    egress: "pending",
    status: "deleted",
  } as const;
  const report = (finished: Date | null) =>
    deletionView({
      deletionRequestedAt: requested,
      deletedAt: requested,
      vmDestroyedAt: requested,
      backupsUnreadableAt: requested,
      backupObjectsRemovedAt: finished,
    })!;
  try {
    rows = [computer];
    expect((await get()).body).not.toContain("Backup cleanup on our side");
    rows = [{ ...computer, deletion: report(null) }];
    const pending = await get();
    expect(pending.headers.refresh).toBe("5");
    expect(pending.body).toContain("Backup cleanup on our side — Pending since January 13, 2030");
    expect(pending.body).not.toContain("Backup cleanup on our side — Done");

    rows = [{ ...computer, deletion: report(removed) }];
    for (const page of [await get(), await get()]) {
      expect(page.headers.refresh).toBeUndefined();
      expect(page.body).toContain("Computer and disk deleted — Done January 13, 2030");
      expect(page.body).toContain("Copy deletion requested — Done January 13, 2030");
      expect(page.body).toContain("Backup cleanup on our side — Done January 14, 2030");
      expect(page.body).not.toContain("This takes a while");
      expect(page.body).toContain("Get in line");
      expect(page.body.indexOf("Backup cleanup on our side")).toBeLessThan(
        page.body.indexOf("Get in line"),
      );
    }
    rows = [];
    expect((await get()).body).not.toContain("Backup cleanup on our side");
  } finally {
    await app.close();
  }
});
