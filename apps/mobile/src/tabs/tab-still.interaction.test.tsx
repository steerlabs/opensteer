// @vitest-environment happy-dom

import { rememberLocalTabPreview, type HostClient } from "@opensteer/client/host";
import { forgetTabStill, useTabPreviewImage, useTabStill } from "@opensteer/client/react";
import { tabFixture, tabStoreFixture } from "@opensteer/client/test-support";
import { createId, TabIdSchema, type Tab } from "@opensteer/core";
import type { BrowserTabStillResult } from "@opensteer/protocol";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const drawn = vi.hoisted(() => ({ props: [] as Record<string, unknown>[] }));
vi.mock("react-native", () => ({ StyleSheet: { create: <T,>(styles: T) => styles } }));
vi.mock("expo-image", () => ({
  Image: (props: Record<string, unknown>) => {
    drawn.props.push(props);
    return null;
  },
}));
const { TabPicture } = await import("../screens/tab-picture.js");

/*
 * A grid card's still, read from a Home that answers when the test says.
 *
 * What can go wrong:
 *   - a card asks again on every redraw, or never again after the page changed;
 *   - a card asks for the whole picture when it only needs to hear it is current;
 *   - a grid of many cards floods the connection;
 *   - a card that left the screen still spends a read;
 *   - a protected picture the Home dropped comes back from the cache when a card remounts, or
 *     from a read that was under way when it was forgotten;
 *   - a card's picture is not kept on disk by its key, fades in as if live, loses the headers
 *     its address needs, or is fitted so a page's top is cut.
 */

interface Pending {
  readonly tabId: string;
  readonly have: string | undefined;
  readonly answer: (result: BrowserTabStillResult) => void;
  readonly reject: () => void;
}

let pending: Pending[] = [];
let root: Root | null = null;
const seen = new Map<string, string | null>();

// A Home of its own for each test: what one left unanswered is not another's to wait on.
let client: HostClient;
let connected: boolean;
const listeners = new Set<() => void>();
const home = (deploymentId = "dep"): HostClient =>
  ({
    getSnapshot: () => ({ connection: connected ? "connected" : "disconnected", deploymentId }),
    readBrowserTabStill: (tabId: string, have?: string) =>
      new Promise<BrowserTabStillResult>((answer, reject) =>
        pending.push({ answer, have, reject, tabId }),
      ),
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    tabPreviewSource: (tabId: string, preview: NonNullable<Tab["preview"]>) => ({
      cacheKey: `${deploymentId}:${tabId}:${preview.ref}`,
      height: preview.height,
      uri: `https://home.example/tabs/${tabId}/preview/${preview.ref}`,
      width: preview.width,
    }),
  }) as unknown as HostClient;

async function setConnected(value: boolean): Promise<void> {
  await act(async () => {
    connected = value;
    for (const listener of listeners) listener();
  });
}

function Card(props: { readonly stamp: string; readonly tabId: string | null }): ReactNode {
  const still = useTabStill(client, props.tabId, props.stamp);
  if (props.tabId !== null) seen.set(props.tabId, still?.uri ?? null);
  return null;
}

const still = (revision: string): BrowserTabStillResult => ({
  still: { height: 300, image: `data:image/jpeg;base64,${revision}`, revision, width: 400 },
});

async function draw(node: ReactNode): Promise<void> {
  await act(async () => root!.render(node));
}

async function answer(index: number, result: BrowserTabStillResult): Promise<void> {
  const [read] = pending.splice(index, 1);
  await act(async () => read!.answer(result));
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  pending = [];
  connected = true;
  listeners.clear();
  seen.clear();
  drawn.props = [];
  client = home();
  root = createRoot(document.body.appendChild(document.createElement("div")));
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  vi.restoreAllMocks();
});

describe("a card's still", () => {
  it("is asked for once, however often the card redraws", async () => {
    await draw(<Card stamp="one" tabId="tab-a" />);
    await draw(<Card stamp="one" tabId="tab-a" />);
    expect(pending.map(({ have, tabId }) => [tabId, have])).toEqual([["tab-a", undefined]]);
    await answer(0, still("r1"));
    expect(seen.get("tab-a")).toBe("data:image/jpeg;base64,r1");
    await draw(<Card stamp="one" tabId="tab-a" />);
    expect(pending).toEqual([]);
  });

  it("asks again when the page may look different, saying what it holds, and keeps it when told it is current", async () => {
    await draw(<Card stamp="one" tabId="tab-b" />);
    await answer(0, still("r1"));
    await draw(<Card stamp="two" tabId="tab-b" />);
    expect(pending.map(({ have }) => have)).toEqual(["r1"]);
    await answer(0, { still: null, unchanged: true });
    expect(seen.get("tab-b")).toBe("data:image/jpeg;base64,r1");
    await draw(<Card stamp="three" tabId="tab-b" />);
    await answer(0, still("r2"));
    expect(seen.get("tab-b")).toBe("data:image/jpeg;base64,r2");
  });

  it("shows nothing for a tab the Home holds no picture of, and drops one it no longer holds", async () => {
    await draw(<Card stamp="one" tabId="tab-c" />);
    await answer(0, { still: null });
    expect(seen.get("tab-c")).toBeNull();
    await draw(<Card stamp="two" tabId="tab-c" />);
    await answer(0, still("r1"));
    await draw(<Card stamp="three" tabId="tab-c" />);
    await answer(0, { still: null });
    expect(seen.get("tab-c")).toBeNull();
  });

  it("asks once more for a change that arrived while its read was under way", async () => {
    await draw(<Card stamp="one" tabId="tab-d" />);
    await draw(<Card stamp="two" tabId="tab-d" />);
    expect(pending).toHaveLength(1);
    await answer(0, still("r1"));
    await vi.waitFor(() => expect(pending.map(({ have }) => have)).toEqual(["r1"]));
  });

  it("reads a few at a time across a grid, and never for a card that is not shown", async () => {
    await draw(
      <>
        {Array.from({ length: 7 }, (_, index) => (
          <Card key={index} stamp="one" tabId={`grid-${index}`} />
        ))}
        <Card stamp="one" tabId={null} />
      </>,
    );
    expect(pending).toHaveLength(4);
    await answer(0, still("r1"));
    // The next card's read starts as one finishes, and no more than that.
    await vi.waitFor(() => expect(pending).toHaveLength(4));
    expect(new Set(pending.map(({ tabId }) => tabId)).size).toBe(4);
  });

  it("cancels queued reads when cards leave and asks again when they return with the same stamp", async () => {
    await draw(
      <>
        {Array.from({ length: 6 }, (_, index) => (
          <Card key={index} stamp="one" tabId={`gone-${index}`} />
        ))}
      </>,
    );
    expect(pending).toHaveLength(4);
    await draw(<></>);
    // Every read under way lands; the two cards still waiting their turn are gone, so
    // neither is asked for.
    let answered = 0;
    while (pending.length > 0) {
      await answer(0, { still: null });
      answered += 1;
    }
    expect(answered).toBe(4);

    await draw(
      <>
        <Card stamp="one" tabId="gone-4" />
        <Card stamp="one" tabId="gone-5" />
        <Card stamp="one" tabId="gone-5" />
      </>,
    );
    expect(pending.map(({ tabId }) => tabId)).toEqual(["gone-4", "gone-5"]);
  });

  it("retries a failed read once on reconnect and preserves the last good revision", async () => {
    await draw(<Card stamp="one" tabId="retry" />);
    await answer(0, still("r1"));
    await draw(<Card stamp="two" tabId="retry" />);
    await act(async () => pending.shift()!.reject());
    expect(pending).toEqual([]);
    expect(seen.get("retry")).toBe("data:image/jpeg;base64,r1");
    await setConnected(false);
    await setConnected(true);
    expect(pending.map(({ have }) => have)).toEqual(["r1"]);
    await answer(0, { still: null, unchanged: true });
    await setConnected(false);
    await setConnected(true);
    expect(pending).toEqual([]);
  });

  it("retries when the old request rejects after reconnect, without looping on failures", async () => {
    await draw(<Card stamp="one" tabId="late" />);
    await setConnected(false);
    await setConnected(true);
    expect(pending).toHaveLength(1);
    await act(async () => pending.shift()!.reject());
    expect(pending.map(({ tabId }) => tabId)).toEqual(["late"]);
    await act(async () => pending.shift()!.reject());
    expect(pending).toEqual([]);
    await draw(null);
    await draw(<Card stamp="one" tabId="late" />);
    expect(pending.map(({ tabId }) => tabId)).toEqual(["late"]);
  });

  it("retries a queued read skipped during a disconnect, and cancels a forgotten one", async () => {
    await draw(
      <>
        {Array.from({ length: 6 }, (_, index) => (
          <Card key={index} stamp="one" tabId={`offline-${index}`} />
        ))}
      </>,
    );
    await act(async () => forgetTabStill(client, "offline-4"));
    await answer(0, still("r1"));
    expect(pending.at(-1)?.tabId).toBe("offline-5");
    await draw(
      <>
        {Array.from({ length: 7 }, (_, index) => (
          <Card key={index} stamp="one" tabId={index === 4 ? null : `offline-${index}`} />
        ))}
      </>,
    );
    await setConnected(false);
    await answer(0, still("r1"));
    expect(pending).toHaveLength(3);
    await setConnected(true);
    expect(pending.at(-1)?.tabId).toBe("offline-6");
  });

  it("forgets a protected still on every card at once, and a card mounted later reads again", async () => {
    await draw(
      <>
        <Card stamp="one" tabId="tab-e" />
        <Card key="other" stamp="one" tabId="tab-e" />
      </>,
    );
    await answer(0, still("r1"));
    expect(seen.get("tab-e")).toBe("data:image/jpeg;base64,r1");
    await act(async () => forgetTabStill(client, "tab-e"));
    expect(seen.get("tab-e")).toBeNull();
    // The cards on screen ask nothing more until the tab may look different.
    expect(pending).toEqual([]);
    // Folded away and shown again, the same stamp asks again, holding nothing.
    await draw(<></>);
    await draw(<Card stamp="one" tabId="tab-e" />);
    expect(seen.get("tab-e")).toBeNull();
    expect(pending.map(({ have, tabId }) => [tabId, have])).toEqual([["tab-e", undefined]]);
    await answer(0, { still: null });
    expect(seen.get("tab-e")).toBeNull();
  });

  it("never restores a forgotten still from a read that was under way", async () => {
    await draw(<Card stamp="one" tabId="tab-f" />);
    await answer(0, still("r1"));
    await draw(<Card stamp="two" tabId="tab-f" />);
    expect(pending).toHaveLength(1);
    await act(async () => forgetTabStill(client, "tab-f"));
    expect(seen.get("tab-f")).toBeNull();
    // The read began before the picture was protected: what it brings back is not shown.
    await answer(0, still("r2"));
    expect(seen.get("tab-f")).toBeNull();
    expect(pending).toEqual([]);
    // A card shown again asks afresh, and shows what the Home holds now.
    await draw(<></>);
    await draw(<Card stamp="two" tabId="tab-f" />);
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    expect(pending[0]!.have).toBeUndefined();
    await answer(0, still("r3"));
    expect(seen.get("tab-f")).toBe("data:image/jpeg;base64,r3");
  });

  it("does not replay a Guest viewer's opening still after its last viewer leaves", async () => {
    const tabs = tabStoreFixture([tabFixture({ tabId: TabIdSchema.parse("guest") })]);
    Object.assign(client, { getSnapshot: () => ({ connection: "connected", tabs }) });
    await draw(<Card stamp="one" tabId="guest" />);
    await answer(0, still("r1"));
    expect(seen.get("guest")).toBe("data:image/jpeg;base64,r1");
    await draw(null);
    await draw(<Card stamp="one" tabId="guest" />);
    expect(seen.get("guest")).toBeNull();
    expect(pending.map(({ have }) => have)).toEqual([undefined]);
  });
});

const page = tabFixture({
  tabId: TabIdSchema.parse("page"),
  profile: { name: "Work", profileId: createId("browserProfile") },
  url: "https://one.example/",
});
const persisted = { ref: "saved", width: 400, height: 300 };

function Preview(props: {
  readonly tab: Tab;
  readonly stamp?: string;
  readonly enabled?: boolean;
}) {
  const { picture, onError } = useTabPreviewImage(client, props.tab, {
    enabled: props.enabled ?? true,
    stamp: props.stamp ?? "one",
  });
  seen.set(props.tab.tabId, picture?.uri ?? null);
  return picture ? (
    <TabPicture fallback="No picture" onError={onError} picture={picture} />
  ) : (
    "No picture"
  );
}

function imageError(): () => void {
  return drawn.props.at(-1)!["onError"] as () => void;
}

describe("a grid card's preview", () => {
  it("asks once after a load settles even when the catalog stamp did not change", async () => {
    await draw(<Preview tab={page} />);
    await answer(0, { still: null });
    await draw(<Preview tab={{ ...page, pendingUrl: page.url }} />);
    await draw(<Preview tab={{ ...page, loading: true }} />);
    expect(pending).toEqual([]);
    await draw(<Preview tab={page} />);
    expect(pending).toHaveLength(1);
    await answer(0, still("loaded"));
    expect(seen.get(page.tabId)).toBe("data:image/jpeg;base64,loaded");
  });

  it("versions the image cache by still revision and keeps updates behind a modal private", async () => {
    await draw(<Preview tab={page} />);
    await answer(0, still("r1"));
    const key = drawn.props.at(-1)!["recyclingKey"];
    await draw(<Preview stamp="two" tab={page} />);
    await answer(0, still("r2"));
    expect(drawn.props.at(-1)!["recyclingKey"]).not.toBe(key);
    await draw(<Preview enabled={false} stamp="three" tab={page} />);
    expect(seen.get(page.tabId)).toBe("data:image/jpeg;base64,r2");
    expect(pending).toEqual([]);
    await act(async () => forgetTabStill(client, page.tabId));
    expect(seen.get(page.tabId)).toBeNull();
  });

  it("drops the old picture across navigation and ignores a late response from the old page", async () => {
    await draw(<Preview tab={page} />);
    await answer(0, still("r1"));
    await draw(<Preview stamp="two" tab={page} />);
    const next = { ...page, url: "https://two.example/" };
    await draw(<Preview stamp="two" tab={next} />);
    expect(seen.get(page.tabId)).toBeNull();
    await answer(0, still("old"));
    expect(seen.get(page.tabId)).toBeNull();
    expect(pending.map(({ have }) => have)).toEqual([undefined]);
    await answer(0, still("new"));
    expect(seen.get(page.tabId)).toBe("data:image/jpeg;base64,new");
    await draw(<Preview enabled={false} tab={next} />);
    client = home("another");
    await draw(<Preview enabled={false} tab={next} />);
    expect(seen.get(page.tabId)).toBeNull();
    expect(pending).toEqual([]);
  });

  it("uses only a fresh in-memory still for a visible Guest, even after a late read", async () => {
    const guest = { ...page, profile: null };
    await draw(<Preview tab={guest} />);
    await answer(0, still("visible"));
    expect(seen.get(page.tabId)).toBe("data:image/jpeg;base64,visible");
    expect(drawn.props.at(-1)!["cachePolicy"]).toBe("memory");
    await draw(<Preview stamp="refresh" tab={guest} />);
    await draw(<Preview enabled={false} tab={guest} />);
    expect(seen.get(page.tabId)).toBeNull();
    await draw(<Preview tab={guest} />);
    expect(pending.map(({ have }) => have)).toEqual(["visible", undefined]);
    await answer(0, still("late"));
    expect(seen.get(page.tabId)).toBeNull();
    await answer(0, still("new"));
    expect(seen.get(page.tabId)).toBe("data:image/jpeg;base64,new");
  });

  it.each([
    { ...page, profile: null, preview: persisted },
    { ...page, state: "unavailable" as const, unavailableCode: "protected" as const },
  ])(
    "does not replay a saved picture or the old still after a Guest or protected row ($state)",
    async (blocked) => {
      await draw(<Preview tab={page} />);
      await answer(0, still("r1"));
      await act(async () => {
        rememberLocalTabPreview(client, page.tabId, { uri: "local", width: 400, height: 300 });
      });
      await draw(<Preview tab={blocked} />);
      expect(seen.get(page.tabId)).toBeNull();
      expect(pending).toEqual([]);
      await draw(<Preview tab={page} />);
      expect(seen.get(page.tabId)).toBeNull();
      expect(pending.map(({ have }) => have)).toEqual([undefined]);
    },
  );

  it("withholds a persisted image until the Host replaces a protected ref, including across remounts", async () => {
    const tab = { ...page, preview: persisted };
    await draw(<Preview tab={tab} />);
    expect(seen.get(page.tabId)).toContain("/preview/saved");
    await act(async () => forgetTabStill(client, page.tabId));
    expect(seen.get(page.tabId)).toBeNull();
    await draw(null);
    await draw(<Preview tab={tab} />);
    expect(seen.get(page.tabId)).toBeNull();
    expect(pending).toEqual([]);
    await draw(<Preview tab={{ ...page, preview: { ...persisted, ref: "fresh" } }} />);
    expect(seen.get(page.tabId)).toContain("/preview/fresh");
  });

  it("can use the same persisted preview when the computer comes back online", async () => {
    const tab = { ...page, preview: persisted };
    await draw(<Preview tab={tab} />);
    await draw(
      <Preview tab={{ ...tab, state: "unavailable", unavailableCode: "computer-offline" }} />,
    );
    expect(seen.get(page.tabId)).toBeNull();
    await draw(<Preview tab={tab} />);
    expect(seen.get(page.tabId)).toContain("/preview/saved");
    expect(pending).toEqual([]);
  });

  it("does not keep the previous site's persisted ref while the catalog catches up", async () => {
    const tab = { ...page, preview: persisted };
    await draw(<Preview tab={tab} />);
    await draw(<Preview tab={{ ...tab, url: "https://other.example/" }} />);
    expect(seen.get(page.tabId)).toBeNull();
    expect(pending).toEqual([]);
    await draw(<Preview tab={{ ...tab, url: "https://other.example/", preview: null }} />);
    expect(pending.map(({ have }) => have)).toEqual([undefined]);
  });

  it("retries a sleeping tab's missing disk image once on reconnect without waking the tab", async () => {
    await setConnected(false);
    const tab = { ...page, state: "asleep" as const, preview: persisted };
    await draw(<Preview tab={tab} />);
    const key = drawn.props.at(-1)!["recyclingKey"];
    await act(async () => imageError()());
    expect(seen.get(page.tabId)).toBeNull();
    await setConnected(true);
    expect(pending).toHaveLength(0);
    expect(seen.get(page.tabId)).toContain("/preview/saved");
    expect(drawn.props.at(-1)!["recyclingKey"]).toBe(key);
    await act(async () => imageError()());
    await answer(0, { still: null });
    await draw(<Preview tab={tab} />);
    expect(seen.get(page.tabId)).toBeNull();
    expect(pending).toHaveLength(0);
  });

  it("does not retry protected pictures across a reconnect", async () => {
    await draw(<Preview tab={{ ...page, preview: persisted }} />);
    await setConnected(false);
    await act(async () => forgetTabStill(client, page.tabId));
    await setConnected(true);
    expect(seen.get(page.tabId)).toBeNull();
    expect(pending).toHaveLength(0);
  });

  it("asks once for the settled same-site destination when the old saved reference lingers", async () => {
    const before = { ...page, url: "https://one.example/login", preview: persisted };
    const after = { ...before, url: "https://one.example/account" };
    await draw(<Preview tab={before} />);
    await draw(<Preview tab={{ ...before, loading: true, pendingUrl: after.url }} />);
    expect(pending).toHaveLength(0);
    await draw(<Preview tab={after} />);
    expect(seen.get(page.tabId)).toBeNull();
    expect(pending).toHaveLength(1);
    await answer(0, still("account"));
    await draw(<Preview tab={after} />);
    expect(seen.get(page.tabId)).toContain("base64,account");
    expect(pending).toHaveLength(0);
    await draw(<Preview tab={{ ...after, preview: { ...persisted, ref: "new" } }} />);
    expect(seen.get(page.tabId)).toContain("/preview/new");
  });

  it("falls back from a failed persisted preview once, then draws the next revision", async () => {
    const tab = { ...page, preview: persisted };
    await draw(<Preview tab={tab} />);
    expect(seen.get(page.tabId)).toContain("/preview/saved");
    expect(pending).toEqual([]);
    const fail = imageError();
    await act(async () => {
      fail();
      fail();
    });
    expect(pending).toHaveLength(1);
    await answer(0, still("r1"));
    expect(seen.get(page.tabId)).toBe("data:image/jpeg;base64,r1");
    await act(async () => imageError()());
    expect(document.body.textContent).toBe("No picture");
    expect(pending).toEqual([]);
    const before = drawn.props.length;
    await draw(<Preview tab={tab} />);
    expect(drawn.props).toHaveLength(before);
    await draw(<Preview tab={{ ...page, preview: { ...persisted, ref: "new" } }} />);
    expect(seen.get(page.tabId)).toContain("/preview/new");
    expect(document.body.textContent).toBe("");
    expect(pending).toEqual([]);
  });

  it("refreshes a stale Authorization header at most once per connection lifecycle even with rotating credentials", async () => {
    const tokens = ["Bearer expired", "Bearer fresh-1", "Bearer fresh-2", "Bearer fresh-3"];
    let index = 0;
    const refresh = vi.fn(async () => {
      index = Math.min(index + 1, tokens.length - 1);
      return tokens[index]!;
    });
    client = {
      ...home(),
      tabPreviewSource: (tabId: string, preview: NonNullable<Tab["preview"]>) => ({
        cacheKey: `dep:${tabId}:${preview.ref}`,
        headers: { Authorization: tokens[index]! },
        height: preview.height,
        uri: `https://home.example/tabs/${tabId}/preview/${preview.ref}`,
        width: preview.width,
      }),
      refreshTabPreviewAuth: refresh,
    } as unknown as HostClient;
    const tab = { ...page, preview: persisted };
    await draw(<Preview tab={tab} />);
    expect((drawn.props.at(-1)!["source"] as { headers?: Record<string, string> }).headers).toEqual(
      {
        Authorization: "Bearer expired",
      },
    );
    // First 401 triggers refreshTabPreviewAuth and retries once with the fresh header & same cacheKey.
    await act(async () => imageError()());
    expect(refresh).toHaveBeenCalledOnce();
    expect(pending).toEqual([]);
    expect((drawn.props.at(-1)!["source"] as { headers?: Record<string, string> }).headers).toEqual(
      {
        Authorization: "Bearer fresh-1",
      },
    );
    expect(drawn.props.at(-1)!["recyclingKey"]).toBe(`dep:${page.tabId}:saved`);
    expect(document.body.textContent).toBe("");

    // Even if the provider would keep rotating credentials (fresh-2, fresh-3), a second error on the
    // same (connection lifecycle, cacheKey) does NOT refresh again and immediately falls back.
    await act(async () => imageError()());
    expect(refresh).toHaveBeenCalledOnce();
    expect(pending).toHaveLength(1);
    await answer(0, still("fallback"));
    expect(seen.get(page.tabId)).toBe("data:image/jpeg;base64,fallback");
  });

  it("keeps legacy still fallback withheld after untilCleanCapture protection even when preview ref is null", async () => {
    const noPreview = { ...page, preview: null };
    client = {
      ...home(),
      getSnapshot: () => ({
        ...home().getSnapshot(),
        tabs: { get: (id: string) => (id === noPreview.tabId ? noPreview : undefined) },
      }),
    } as unknown as HostClient;
    forgetTabStill(client, noPreview.tabId, { untilCleanCapture: true });
    await draw(<Preview tab={noPreview} />);
    expect(seen.get(noPreview.tabId)).toBeNull();
    expect(pending).toHaveLength(0);
  });
});

describe("a card's picture", () => {
  it("is kept in memory and on disk by its key, with the headers its address needs", async () => {
    await draw(
      <TabPicture
        picture={{
          cacheKey: "dep:tab-a:ref-1",
          headers: { authorization: "Bearer t" },
          height: 800,
          uri: "https://home.example/tabs/tab-a/preview/ref-1",
          width: 600,
        }}
      />,
    );
    expect(drawn.props.at(-1)).toMatchObject({
      cachePolicy: "memory-disk",
      contentFit: "cover",
      contentPosition: { left: 0, top: 0 },
      recyclingKey: "dep:tab-a:ref-1",
      source: {
        cacheKey: "dep:tab-a:ref-1",
        headers: { authorization: "Bearer t" },
        uri: "https://home.example/tabs/tab-a/preview/ref-1",
      },
      transition: 0,
    });
  });

  it("draws a bare still as it comes, with nothing it does not have", async () => {
    await draw(
      <TabPicture picture={{ height: 300, uri: "data:image/jpeg;base64,r1", width: 400 }} />,
    );
    const source = drawn.props.at(-1)!["source"];
    expect(source).toEqual({ uri: "data:image/jpeg;base64,r1" });
    expect(drawn.props.at(-1)!["cachePolicy"]).toBe("memory");
    expect(drawn.props.at(-1)!["recyclingKey"]).toBe("data:image/jpeg;base64,r1");
  });

  it("reports a failed key once and ignores late image events after a source change", async () => {
    const report = vi.fn();
    const displayed = vi.fn();
    const picture = (key: string) => (
      <TabPicture
        fallback="Unavailable"
        onDisplay={displayed}
        onError={report}
        picture={{
          cacheKey: key,
          headers: { authorization: "Bearer t" },
          height: 300,
          uri: `https://home.example/${key}`,
          width: 400,
        }}
      />
    );
    await draw(picture("first"));
    const failFirst = imageError();
    const displayFirst = drawn.props.at(-1)!["onDisplay"] as () => void;
    await draw(picture("second"));
    displayFirst();
    expect(displayed).not.toHaveBeenCalled();
    await act(async () => failFirst());
    expect(report).not.toHaveBeenCalled();
    const failSecond = imageError();
    await act(async () => {
      failSecond();
      failSecond();
    });
    expect(document.body.textContent).toBe("Unavailable");
    expect(report).toHaveBeenCalledExactlyOnceWith("second");
    await draw(picture("second"));
    expect(document.body.textContent).toBe("Unavailable");
    // A refreshed Authorization header value starts a new attempt for the same cacheKey.
    await draw(
      <TabPicture
        fallback="Unavailable"
        onDisplay={displayed}
        onError={report}
        picture={{
          cacheKey: "second",
          headers: { authorization: "Bearer fresh" },
          height: 300,
          uri: "https://home.example/second",
          width: 400,
        }}
      />,
    );
    expect(document.body.textContent).toBe("");
    await draw(picture("third"));
    expect(document.body.textContent).toBe("");
    expect(drawn.props.at(-1)!["recyclingKey"]).toBe("third");
    (drawn.props.at(-1)!["onDisplay"] as () => void)();
    expect(displayed).toHaveBeenCalledOnce();
  });
});
