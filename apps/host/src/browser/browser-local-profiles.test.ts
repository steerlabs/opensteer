import { randomUUID } from "node:crypto";
import { createId } from "@opensteer/core";
import type { BrowserProfileStorage, LocalProfileBinding } from "@opensteer/protocol";
import { expect, it, vi } from "vitest";
import {
  BrowserLocalProfiles,
  type BrowserLocalProfileRepository,
} from "./browser-local-profiles.js";
import type { BrowserRuntimeTarget } from "./browser-service.js";

it("binds an empty profile once, acknowledges readiness durably, and refuses changed placement", async () => {
  let storage: BrowserProfileStorage = { kind: "unbound" };
  const deploymentId = createId("deployment"),
    profileId = createId("browserProfile"),
    runnerId = createId("runner");
  const bind = vi.fn(
    async (binding: LocalProfileBinding) =>
      (storage = { kind: "local", binding, initialized: false }),
  );
  const acknowledge = vi.fn(async (binding: LocalProfileBinding) => {
    if (storage.kind !== "local" || JSON.stringify(binding) !== JSON.stringify(storage.binding))
      throw new Error("binding mismatch");
    storage = { ...storage, initialized: true };
  });
  const repository = {
    getBrowserProfileStorage: async () => storage,
    bindBrowserProfile: bind,
    acknowledgeBrowserProfileReady: acknowledge,
  } as unknown as BrowserLocalProfileRepository;
  const profiles = new BrowserLocalProfiles({
    deploymentId,
    repository,
    baseUrl: new URL("https://host.test"),
  });
  const target = {
    localProfileStorage: { engine: "electron", storageInstanceId: randomUUID() },
  } as BrowserRuntimeTarget;
  const first = await profiles.identity(profileId, runnerId, target);
  expect(first).toMatchObject({
    kind: "profile-local",
    initialized: false,
    readyUrl: `https://host.test/v1/browser-profiles/${profileId}/ready`,
  });
  await profiles.acknowledgeReady(first.binding);
  expect(await profiles.identity(profileId, runnerId, target)).toEqual({
    ...first,
    initialized: true,
  });
  expect(bind).toHaveBeenCalledTimes(1);
  await expect(profiles.identity(profileId, createId("runner"), target)).rejects.toThrow(
    "owning computer",
  );
  await expect(
    profiles.identity(profileId, runnerId, {
      ...target,
      localProfileStorage: { ...target.localProfileStorage!, storageInstanceId: randomUUID() },
    }),
  ).rejects.toThrow("storage changed");
  await expect(
    profiles.identity(profileId, runnerId, {
      ...target,
      localProfileStorage: { ...target.localProfileStorage!, engine: "chromium" },
    }),
  ).rejects.toThrow("original browser engine");
  expect(bind).toHaveBeenCalledTimes(1);
});

it("names a profile without a record, and refreshes open tasks' browser usage after each deleted tombstone's reconciliation commits", async () => {
  const deploymentId = createId("deployment");
  const runnerId = createId("runner");
  const storageInstanceId = randomUUID();
  const binding = (): LocalProfileBinding => ({
    version: 1,
    deploymentId,
    profileId: createId("browserProfile"),
    runnerId,
    storageInstanceId,
    bindingId: randomUUID(),
    engine: "chromium",
  });
  const kept = binding(),
    unrecorded = binding(),
    deleted = binding(),
    // A tombstone the Host already archived, re-sent as every attach does.
    resent = binding();
  const order: string[] = [];
  const repository = {
    reconcileBrowserProfileInventory: vi.fn(async (claim: { binding: LocalProfileBinding }) => {
      order.push(`committed ${claim.binding.profileId}`);
      return {
        archived: claim.binding.profileId === deleted.profileId,
        ...(claim.binding.profileId === unrecorded.profileId ? { unrecorded: true as const } : {}),
      };
    }),
  } as unknown as BrowserLocalProfileRepository;
  const profiles = new BrowserLocalProfiles({
    deploymentId,
    repository,
    baseUrl: new URL("https://host.test"),
    onProfileArchived: () => order.push("refreshed"),
    onUnrecorded: (profileId, holder) => order.push(`unrecorded ${profileId} on ${holder}`),
    onReconciled: async (profileId) => {
      order.push(`reconciled ${profileId}`);
    },
  });
  await profiles.reconcileInventory(
    {
      identity: {
        runnerId,
        modules: { browser: { localProfileStorage: { engine: "chromium", storageInstanceId } } },
      },
    } as never,
    {
      type: "browser.profile.inventory",
      module: "browser",
      engine: "chromium",
      storageInstanceId,
      complete: true,
      profiles: [
        { phase: "ready", binding: unrecorded },
        { phase: "ready", binding: kept },
        { phase: "deleted", binding: deleted, deletionId: randomUUID(), erasure: "deleted" },
        { phase: "deleted", binding: resent, deletionId: randomUUID(), erasure: "deleted" },
      ],
    } as never,
  );
  expect(order).toEqual([
    `committed ${unrecorded.profileId}`,
    `unrecorded ${unrecorded.profileId} on ${runnerId}`,
    `reconciled ${unrecorded.profileId}`,
    `committed ${kept.profileId}`,
    `reconciled ${kept.profileId}`,
    `committed ${deleted.profileId}`,
    "refreshed",
    `reconciled ${deleted.profileId}`,
    `committed ${resent.profileId}`,
    `reconciled ${resent.profileId}`,
  ]);
});
