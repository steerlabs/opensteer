import { createId, TabIdSchema } from "@opensteer/core";
import { describe, expect, it, vi } from "vitest";
import { tabFixture, tabStoreFixture } from "../test-support/tab-fixtures.js";
import type { HostClient } from "./client.js";
import {
  bindLocalTabPreviewRef,
  forgetLocalTabPreview,
  getLocalTabPreview,
  getTabPreview,
  rememberLocalTabPreview,
  subscribeLocalTabPreview,
} from "./tab-preview.js";

function fakeClient(deploymentId = "dep_0192f4a1-1111-4000-8000-000000000001"): HostClient {
  return {
    getSnapshot: () => ({ deploymentId }),
  } as unknown as HostClient;
}

describe("tab-preview local write-through cache", () => {
  const page = tabFixture({
    tabId: TabIdSchema.parse("tab-preview"),
    profile: { name: "Work", profileId: createId("browserProfile") },
    url: "https://one.example/start",
    preview: { ref: "old", width: 320, height: 240 },
  });
  const shot = { uri: "data:image/jpeg;base64,AAAA", width: 320, height: 240 };

  it("keeps a fresh capture over the previous Host ref until the upload arrives, and respects a clear", () => {
    const snapshot = { deploymentId: "one", tabs: tabStoreFixture([page]) };
    const client = { getSnapshot: () => snapshot } as unknown as HostClient;
    const id = page.tabId;
    rememberLocalTabPreview(client, id, shot);
    const first = getLocalTabPreview(client, id, "old");
    expect(first?.uri).toBe(shot.uri);
    bindLocalTabPreviewRef(client, id, { ref: "uploaded", width: 320, height: 240 });
    expect(getLocalTabPreview(client, id, "old")).toBe(first);
    expect(getLocalTabPreview(client, id, "uploaded")).toBe(first);
    expect(getLocalTabPreview(client, id, null)).toBeNull();

    rememberLocalTabPreview(client, id, shot);
    expect(getLocalTabPreview(client, id, null)).toBeNull();
  });

  it("versions successive local captures and never replays them after a page or deployment change", () => {
    const snapshot = { deploymentId: "one", tabs: tabStoreFixture([page]) };
    const client = { getSnapshot: () => snapshot } as unknown as HostClient;
    const id = page.tabId;
    vi.spyOn(Date, "now").mockReturnValue(1);
    rememberLocalTabPreview(client, id, shot);
    const first = getLocalTabPreview(client, id, "old");
    rememberLocalTabPreview(client, id, { ...shot, uri: "data:image/jpeg;base64,BBBB" });
    expect(getLocalTabPreview(client, id, "old")?.cacheKey).not.toBe(first?.cacheKey);
    snapshot.tabs = tabStoreFixture([{ ...page, url: "https://one.example/next" }]);
    expect(getLocalTabPreview(client, id, "old")).toBeNull();
    rememberLocalTabPreview(client, id, shot);
    snapshot.deploymentId = "two";
    expect(getLocalTabPreview(client, id, "old")).toBeNull();
  });

  it("can show a fresh local capture while still withholding the previous site's ref", () => {
    const snapshot = { deploymentId: "one", tabs: tabStoreFixture([page]) };
    const client = { getSnapshot: () => snapshot } as unknown as HostClient;
    const previous = { ...shot, uri: "persisted", cacheKey: "old" };
    const id = page.tabId;
    expect(getTabPreview(client, id, "old", "https://one.example", previous)).toBe(previous);
    snapshot.tabs = tabStoreFixture([{ ...page, url: "https://two.example/" }]);
    expect(getTabPreview(client, id, "old", "https://two.example", previous)).toBeNull();
    rememberLocalTabPreview(client, id, { ...shot, origin: "https://two.example" });
    expect(getTabPreview(client, id, "old", "https://two.example", previous)).toMatchObject({
      uri: shot.uri,
    });
    forgetLocalTabPreview(client, id);
    expect(getTabPreview(client, id, "old", "https://two.example", previous)).toBeNull();
  });

  it("refuses captures for Guest, protected and missing rows", () => {
    const snapshot = { deploymentId: "one", tabs: tabStoreFixture([{ ...page, profile: null }]) };
    const client = { getSnapshot: () => snapshot } as unknown as HostClient;
    const id = page.tabId;
    const protectedTab = tabFixture({
      ...page,
      state: "unavailable",
      unavailableCode: "protected",
      unavailableReason: "Protected",
    });
    for (const tabs of [snapshot.tabs, tabStoreFixture([protectedTab]), tabStoreFixture([])]) {
      snapshot.tabs = tabs;
      rememberLocalTabPreview(client, id, shot);
      snapshot.tabs = tabStoreFixture([page]);
      expect(getLocalTabPreview(client, id, "old")).toBeNull();
    }
  });

  it("stores local previews immediately, notifies subscribers, and invalidates on Host clear, cross-origin, or newer Host ref", () => {
    const client = fakeClient();
    const tabId = "tab_00000000-0000-4000-8000-000000000001";
    const listener = vi.fn();
    const stop = subscribeLocalTabPreview(client, tabId, listener);

    rememberLocalTabPreview(client, tabId, {
      uri: "data:image/jpeg;base64,AAAA",
      width: 512,
      height: 384,
      origin: "https://a.example",
    });
    expect(listener).toHaveBeenCalledTimes(1);
    const hit = getLocalTabPreview(client, tabId, null, "https://a.example");
    expect(hit).toMatchObject({
      uri: "data:image/jpeg;base64,AAAA",
      width: 512,
      height: 384,
    });

    // Binding the uploaded ref keeps serving the local capture without re-downloading.
    bindLocalTabPreviewRef(client, tabId, { ref: "ref-v1", width: 512, height: 384 });
    expect(getLocalTabPreview(client, tabId, "ref-v1", "https://a.example")).toEqual(hit);

    // Once confirmed on Host, a Host clear (e.g. protection or cross-origin clear) invalidates local cache.
    expect(getLocalTabPreview(client, tabId, null, "https://a.example")).toBeNull();

    // Cross-origin navigation invalidates even an unconfirmed local capture.
    rememberLocalTabPreview(client, tabId, {
      uri: "data:image/jpeg;base64,BBBB",
      width: 512,
      height: 384,
      origin: "https://a.example",
    });
    expect(getLocalTabPreview(client, tabId, null, "https://b.example")).toBeNull();

    // Newer Host ref yields to the newer Host preview.
    rememberLocalTabPreview(client, tabId, {
      uri: "data:image/jpeg;base64,CCCC",
      width: 512,
      height: 384,
    });
    bindLocalTabPreviewRef(client, tabId, { ref: "ref-v1", width: 512, height: 384 });
    expect(getLocalTabPreview(client, tabId, "ref-v2")).toBeNull();

    // Explicit forget clears and notifies subscribers.
    rememberLocalTabPreview(client, tabId, {
      uri: "data:image/jpeg;base64,DDDD",
      width: 512,
      height: 384,
    });
    const beforeForget = listener.mock.calls.length;
    forgetLocalTabPreview(client, tabId);
    expect(listener).toHaveBeenCalledTimes(beforeForget + 1);
    expect(getLocalTabPreview(client, tabId, null)).toBeNull();
    stop();
  });
});
