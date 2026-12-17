import { createId, TabIdSchema } from "@opensteer/core";
import { describe, expect, it, vi } from "vitest";
import { tabFixture, tabStoreFixture } from "../test-support/tab-fixtures.js";
import type { HostClient } from "./client.js";
import {
  bindLocalTabPreviewRef,
  forgetLocalTabPreview,
  getLocalTabPreview,
  getTabPreview,
  releaseLocalTabPreviewUpload,
  rememberLocalTabPreview,
  subscribeLocalTabPreview,
  withholdTabPreview,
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

  it("keeps a newer local capture when a superseded prior upload's Host ref arrives first, while still evicting on server clear", () => {
    const tab = tabFixture({
      tabId: TabIdSchema.parse("tab-phone-race"),
      profile: { name: "iPhone", profileId: createId("browserProfile") },
      url: "https://example.test/page",
      preview: null,
    });
    const snapshot = { deploymentId: "dep-1", tabs: tabStoreFixture([tab]) };
    const client = { getSnapshot: () => snapshot } as unknown as HostClient;
    const id = tab.tabId;

    // Shot 1 captured locally (upload #1 still in flight).
    rememberLocalTabPreview(client, id, {
      uri: "file:///shot-1.jpg",
      width: 390,
      height: 844,
      url: "https://example.test/page",
    });
    // Shot 2 replaces shot 1 locally before upload #1 finishes.
    const shot2Key = rememberLocalTabPreview(client, id, {
      uri: "file:///shot-2.jpg",
      width: 390,
      height: 844,
      url: "https://example.test/page",
    });
    expect(shot2Key).toEqual(expect.any(String));

    // Upload #1's catalog ref arrives before upload #2 finishes: shot 2 stays mounted!
    expect(getLocalTabPreview(client, id, "ref-from-shot-1")?.uri).toBe("file:///shot-2.jpg");

    // Upload #2 finishes and binds ref-from-shot-2 onto shot 2 cleanly.
    bindLocalTabPreviewRef(
      client,
      id,
      { ref: "ref-from-shot-2", width: 390, height: 844 },
      shot2Key,
    );
    expect(getLocalTabPreview(client, id, "ref-from-shot-2")?.uri).toBe("file:///shot-2.jpg");

    // A subsequent server clear (e.g. protection) still evicts immediately.
    expect(getLocalTabPreview(client, id, null)).toBeNull();
  });

  it("handles both uploads binding before catalog A arrives and never ignores foreign replacements after failed uploads", () => {
    const tab = tabFixture({
      tabId: TabIdSchema.parse("tab-phone-exact-refs"),
      profile: { name: "iPhone", profileId: createId("browserProfile") },
      url: "https://example.test/page",
      preview: null,
    });
    const snapshot = { deploymentId: "dep-1", tabs: tabStoreFixture([tab]) };
    const client = { getSnapshot: () => snapshot } as unknown as HostClient;
    const id = tab.tabId;

    // Scenario 1: Both upload A and upload B bind BEFORE catalog A arrives.
    const keyA = rememberLocalTabPreview(client, id, {
      uri: "file:///shot-a.jpg",
      width: 390,
      height: 844,
      url: "https://example.test/page",
    });
    const keyB = rememberLocalTabPreview(client, id, {
      uri: "file:///shot-b.jpg",
      width: 390,
      height: 844,
      url: "https://example.test/page",
    });
    bindLocalTabPreviewRef(client, id, { ref: "ref-A", width: 390, height: 844 }, keyA);
    bindLocalTabPreviewRef(client, id, { ref: "ref-B", width: 390, height: 844 }, keyB);
    // Delayed catalog A arrives: recognized as our own superseded ref -> shot B stays!
    expect(getLocalTabPreview(client, id, "ref-A")?.uri).toBe("file:///shot-b.jpg");
    // Catalog B arrives: matches shot B's own ref -> shot B stays!
    expect(getLocalTabPreview(client, id, "ref-B")?.uri).toBe("file:///shot-b.jpg");
    // Legitimate foreign ref arrives afterwards -> evicts shot B immediately!
    expect(getLocalTabPreview(client, id, "ref-foreign")).toBeNull();

    // Scenario 2: Foreign ref arrives BEFORE pending uploads fail and release -> reconciling
    // the provisional ref once pending uploads settle immediately evicts local B and notifies subscribers.
    const listener = vi.fn();
    const stop = subscribeLocalTabPreview(client, id, listener);
    const failA = rememberLocalTabPreview(client, id, {
      uri: "file:///fail-a.jpg",
      width: 390,
      height: 844,
      url: "https://example.test/page",
    });
    const failB = rememberLocalTabPreview(client, id, {
      uri: "file:///fail-b.jpg",
      width: 390,
      height: 844,
      url: "https://example.test/page",
    });
    // Foreign catalog ref arrives while failA and failB are both still uploading (provisionally absorbed).
    expect(getLocalTabPreview(client, id, "ref-foreign-early")?.uri).toBe("file:///fail-b.jpg");
    const callsBeforeRelease = listener.mock.calls.length;
    // failA fails and releases; failB is still actively uploading so provisional ref waits for failB.
    releaseLocalTabPreviewUpload(client, id, failA);
    expect(getLocalTabPreview(client, id, "ref-foreign-early")?.uri).toBe("file:///fail-b.jpg");
    // failB fails and releases: no remaining pending upload explains ref-foreign-early -> evicts & notifies!
    releaseLocalTabPreviewUpload(client, id, failB);
    expect(listener.mock.calls.length).toBe(callsBeforeRelease + 1);
    expect(getLocalTabPreview(client, id, "ref-foreign-early")).toBeNull();
    stop();
  });

  it("retains active capture when its own catalog echo beats bind, evicts on foreign echo, fences by generation and documentKey, and notifies on LRU eviction", () => {
    const id = TabIdSchema.parse("tab-active-echo");
    const profile = { name: "Work", profileId: createId("browserProfile") };
    let tab = tabFixture({
      tabId: id,
      profile,
      url: "https://example.test/page",
      generation: 1,
    });
    const client = {
      getSnapshot: () => ({
        deploymentId: "dep_1",
        tabs: tabStoreFixture([tab]),
      }),
    } as unknown as HostClient;

    // 1. Active upload's own catalog echo arrives BEFORE bindLocalTabPreviewRef runs -> kept & confirmed!
    const keyOwn = rememberLocalTabPreview(client, id, {
      uri: "file:///own-shot.jpg",
      width: 390,
      height: 844,
      url: "https://example.test/page",
      generation: 1,
      documentKey: "1:doc-1",
    });
    expect(getLocalTabPreview(client, id, "ref-own")?.uri).toBe("file:///own-shot.jpg");
    bindLocalTabPreviewRef(client, id, { ref: "ref-own", width: 390, height: 844 }, keyOwn);
    expect(getLocalTabPreview(client, id, "ref-own")?.uri).toBe("file:///own-shot.jpg");

    // 2. Foreign catalog echo arrives while active upload is on the wire, then active upload binds a different ref -> evicts & notifies!
    const listener = vi.fn();
    const stop = subscribeLocalTabPreview(client, id, listener);
    tab = { ...tab, preview: { ref: "ref-own", width: 390, height: 844 } };
    const keyMine = rememberLocalTabPreview(client, id, {
      uri: "file:///mine.jpg",
      width: 390,
      height: 844,
      url: "https://example.test/page",
      generation: 1,
      documentKey: "1:doc-1",
    });
    expect(getLocalTabPreview(client, id, "ref-foreign-race")?.uri).toBe("file:///mine.jpg");
    const callsBeforeBind = listener.mock.calls.length;
    bindLocalTabPreviewRef(client, id, { ref: "ref-mine", width: 390, height: 844 }, keyMine);
    expect(listener.mock.calls.length).toBe(callsBeforeBind + 1);
    expect(getLocalTabPreview(client, id, "ref-foreign-race")).toBeNull();
    stop();

    // 3. Same-URL generation bump invalidates cached local preview immediately.
    rememberLocalTabPreview(client, id, {
      uri: "file:///gen-1.jpg",
      width: 390,
      height: 844,
      url: "https://example.test/page",
      generation: 1,
      documentKey: "1:doc-1",
    });
    tab = { ...tab, generation: 2 };
    expect(getLocalTabPreview(client, id, "ref-own")).toBeNull();

    // 4. Same-URL documentKey change resets upload tracking instead of inheriting prior document's uploads.
    const doc1Key = rememberLocalTabPreview(client, id, {
      uri: "file:///doc-1.jpg",
      width: 390,
      height: 844,
      url: "https://example.test/page",
      generation: 2,
      documentKey: "2:doc-a",
    });
    const doc2Key = rememberLocalTabPreview(client, id, {
      uri: "file:///doc-2.jpg",
      width: 390,
      height: 844,
      url: "https://example.test/page",
      generation: 2,
      documentKey: "2:doc-b",
    });
    bindLocalTabPreviewRef(client, id, { ref: "ref-doc-2", width: 390, height: 844 }, doc2Key);
    // doc-2 settled cleanly without inheriting doc-1's pending key, so a delayed ref-doc-1 evicts.
    expect(doc1Key).toBeTruthy();
    expect(getLocalTabPreview(client, id, "ref-doc-1")).toBeNull();

    // 5. LRU eviction beyond 32 tabs notifies the evicted tab's subscriber.
    const lruRows: ReturnType<typeof tabFixture>[] = [];
    const lruClient = {
      getSnapshot: () => ({ deploymentId: "dep_lru", tabs: tabStoreFixture(lruRows) }),
    } as unknown as HostClient;
    const firstId = TabIdSchema.parse("tab-lru-0");
    const firstListener = vi.fn();
    const stopFirst = subscribeLocalTabPreview(lruClient, firstId, firstListener);
    for (let i = 0; i < 33; i++) {
      const tid = TabIdSchema.parse(`tab-lru-${i}`);
      lruRows.push(tabFixture({ tabId: tid, profile, url: `https://example.test/${i}` }));
      rememberLocalTabPreview(lruClient, tid, {
        uri: `file:///lru-${i}.jpg`,
        width: 390,
        height: 844,
        url: `https://example.test/${i}`,
      });
    }
    // 1 call when firstId was stored + 1 call when 33rd tab evicted firstId.
    expect(firstListener).toHaveBeenCalledTimes(2);
    expect(getLocalTabPreview(lruClient, firstId, null)).toBeNull();
    stopFirst();
  });

  it("isolates late releases across documentKey/generation changes, preserves true LRU on read, and fences late echoes after protection", () => {
    const profile = { name: "Work", profileId: createId("browserProfile") };

    // 1. Late release from earlier documentKey or generation never poisons new document's priorRefs.
    for (const change of ["documentKey", "generation", "same-document"] as const) {
      const id = TabIdSchema.parse(`tab-late-${change}`);
      let tab = tabFixture({
        tabId: id,
        profile,
        url: "https://test.example/page",
        generation: 1,
      });
      const client = {
        getSnapshot: () => ({ deploymentId: "dep", tabs: tabStoreFixture([tab]) }),
      } as unknown as HostClient;
      const oldKey = rememberLocalTabPreview(client, id, {
        uri: "file:///a.jpg",
        width: 100,
        height: 100,
        generation: tab.generation,
        url: "https://test.example/page",
        documentKey: "A",
      });
      if (change === "generation") tab = { ...tab, generation: 2 };
      const currentKey = rememberLocalTabPreview(client, id, {
        uri: "file:///b.jpg",
        width: 100,
        height: 100,
        generation: tab.generation,
        url: "https://test.example/page",
        documentKey: change === "documentKey" ? "B" : "A",
      });
      releaseLocalTabPreviewUpload(client, id, oldKey, "ref-A");
      bindLocalTabPreviewRef(client, id, { ref: "ref-B", width: 100, height: 100 }, currentKey);
      const after = getLocalTabPreview(client, id, "ref-A");
      expect(Boolean(after)).toBe(change === "same-document");
    }

    // 2. True LRU: reading entry 0 promotes it so entry 1 is evicted when entry 32 arrives.
    const lruRows: ReturnType<typeof tabFixture>[] = [];
    const lruClient = {
      getSnapshot: () => ({ deploymentId: "dep_true_lru", tabs: tabStoreFixture(lruRows) }),
    } as unknown as HostClient;
    for (let i = 0; i < 32; i++) {
      const tid = TabIdSchema.parse(`tab-true-lru-${i}`);
      lruRows.push(tabFixture({ tabId: tid, profile, url: `https://lru.test/${i}` }));
      rememberLocalTabPreview(lruClient, tid, {
        uri: `file:///shot-${i}.jpg`,
        width: 100,
        height: 100,
        url: `https://lru.test/${i}`,
      });
    }
    expect(getLocalTabPreview(lruClient, TabIdSchema.parse("tab-true-lru-0"), null)?.uri).toBe(
      "file:///shot-0.jpg",
    );
    const id32 = TabIdSchema.parse("tab-true-lru-32");
    lruRows.push(tabFixture({ tabId: id32, profile, url: "https://lru.test/32" }));
    rememberLocalTabPreview(lruClient, id32, {
      uri: "file:///shot-32.jpg",
      width: 100,
      height: 100,
      url: "https://lru.test/32",
    });
    expect(getLocalTabPreview(lruClient, TabIdSchema.parse("tab-true-lru-0"), null)?.uri).toBe(
      "file:///shot-0.jpg",
    );
    expect(getLocalTabPreview(lruClient, TabIdSchema.parse("tab-true-lru-1"), null)).toBeNull();

    // 3. Explicit protection fence suppresses late catalog echoes until a clean capture or navigation.
    const protId = TabIdSchema.parse("tab-protected-echo");
    let protTab = tabFixture({
      tabId: protId,
      profile,
      url: "https://bank.example/verify",
      generation: 1,
    });
    const protClient = {
      getSnapshot: () => ({ deploymentId: "dep_prot", tabs: tabStoreFixture([protTab]) }),
    } as unknown as HostClient;
    const persisted = {
      uri: "https://host/preview/ref-late",
      cacheKey: "dep:prot:ref-late",
      width: 390,
      height: 844,
    };
    withholdTabPreview(protClient, protId, { untilCleanCapture: true });
    // Even with a null Host ref, withholding suppresses legacy still fallback until clean capture or navigation.
    expect(
      getTabPreview(
        protClient,
        protId,
        null,
        "https://bank.example",
        null,
        "https://bank.example/verify",
      ),
    ).toBe("withheld");
    // Late upload lands on catalog with a brand-new ref on the same URL/generation -> still withheld!
    expect(
      getTabPreview(
        protClient,
        protId,
        "ref-late",
        "https://bank.example",
        persisted,
        "https://bank.example/verify",
      ),
    ).toBe("withheld");
    // Navigating to a different URL clears the protection fence cleanly.
    protTab = { ...protTab, url: "https://bank.example/home" };
    const homePersisted = {
      ...persisted,
      uri: "https://host/preview/ref-home",
      cacheKey: "dep:prot:ref-home",
    };
    expect(
      getTabPreview(
        protClient,
        protId,
        "ref-home",
        "https://bank.example",
        homePersisted,
        "https://bank.example/home",
      ),
    ).toEqual(homePersisted);
  });
});
