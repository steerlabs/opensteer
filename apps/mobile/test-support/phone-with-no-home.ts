import type { SavedDeviceTabs } from "@opensteer/client/host";
import {
  BrowserProfileIdSchema,
  createId,
  createLocalTabId,
  RunnerIdSchema,
  TabSchema,
  type Tab,
} from "@opensteer/core";
import { LocalProfileBindingSchema } from "@opensteer/protocol/browser";
import { onTestFinished } from "vitest";
import { bindLocalTabs } from "../src/browser/local-tabs.js";
import { FakePhoneBrowserNative } from "../src/phone-browser/fake-native.test-support.js";
import { PhoneBrowserManager } from "../src/phone-browser/manager.js";
import { offlineAttachment } from "./offline-attachment.js";

/**
 * The app launched with no Home to reach: the client the screens are given, holding only what the
 * phone kept, and the phone's own browser with its one saved profile. `titles` are its open tabs,
 * those named "Mac …" on another computer.
 */
export async function phoneWithNoHome(...titles: readonly string[]) {
  const runnerId = RunnerIdSchema.parse(createId("runner"));
  const profileId = BrowserProfileIdSchema.parse(createId("browserProfile"));
  const mac = createId("device");
  const at = "2026-12-20T12:00:00.000Z";
  const rows = titles.map((title): Tab =>
    TabSchema.parse({
      tabId: createLocalTabId(),
      kind: "page",
      title,
      url: `https://${title.toLowerCase().replaceAll(" ", "-")}.example/`,
      ...(title.startsWith("Mac ")
        ? {
            computer: { computerId: mac, name: "Mac" },
            profile: { profileId: createId("browserProfile"), name: "Work" },
          }
        : {
            computer: { computerId: runnerId, name: "iPhone" },
            profile: { profileId, name: "iPhone" },
          }),
      groupId: null,
      state: "open",
      openedBy: "person",
      usedBy: [],
      generation: 1,
      createdAt: at,
      updatedAt: at,
    }),
  );
  const saved: SavedDeviceTabs = {
    deviceId: null,
    tabs: rows,
    layout: { revision: rows.length, items: rows.map(({ tabId }) => ({ kind: "tab", tabId })) },
    records: [],
    profiles: [{ id: profileId, name: "iPhone", homeRunnerId: runnerId }],
  };
  const f = await offlineAttachment(true, true, undefined, undefined, undefined, undefined, saved);
  await f.client.waitForInitialShell();
  const host = f.selection().hostClient!;
  const native = new FakePhoneBrowserNative();
  const binding = LocalProfileBindingSchema.parse({
    version: 1,
    deploymentId: f.deploymentId,
    runnerId,
    storageInstanceId: native.qualification.storageInstanceId,
    profileId,
    bindingId: crypto.randomUUID(),
    engine: "wkwebview",
  });
  native.profiles.set(binding.bindingId, { phase: "ready", binding });
  const manager = new PhoneBrowserManager({
    deploymentId: f.deploymentId,
    runnerId,
    uuid: () => crypto.randomUUID(),
    native,
  });
  await manager.initialize();
  const detach = bindLocalTabs(host, f.deploymentId, manager);
  onTestFinished(async () => {
    detach();
    await manager.dispose();
  });
  return { ...f, host, manager, native, profileId, rows };
}
