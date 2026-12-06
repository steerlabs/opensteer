// @vitest-environment happy-dom

import type { HostClient } from "@opensteer/client/host";
import { forgetTabStill, useTabStill } from "@opensteer/client/react";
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
}

let pending: Pending[] = [];
let root: Root | null = null;
const seen = new Map<string, string | null>();

// A Home of its own for each test: what one left unanswered is not another's to wait on.
let client: HostClient;
const home = (): HostClient =>
  ({
    getSnapshot: () => ({ connection: "connected" }),
    readBrowserTabStill: (tabId: string, have?: string) =>
      new Promise<BrowserTabStillResult>((answer) => pending.push({ answer, have, tabId })),
    subscribe: () => () => undefined,
  }) as unknown as HostClient;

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

  it("spends no read on a card that left the screen before its turn", async () => {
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
    expect(drawn.props.at(-1)!["recyclingKey"]).toBe("data:image/jpeg;base64,r1");
  });
});
