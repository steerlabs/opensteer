// @vitest-environment happy-dom
import { BrowserProfileIdSchema } from "@opensteer/core";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { startPageIndex, startPageInput } from "../host/start-page-model.js";
import { MockHostClient } from "../mock/mock-host-client.js";
import { useSearchSuggestions } from "./use-search-suggestions.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

type Answer = { ok: true; data: string[] };
let client: MockHostClient;
let root: Root;
let shown: readonly string[];
/** Each request the Home was sent, with when, and how to answer it. */
let asked: { query: string; at: number; answer: (rows: string[]) => void; fail: () => void }[];

beforeEach(async () => {
  client = new MockHostClient({ latencyMs: 0 });
  await client.load();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  asked = [];
  listen(client);
  root = createRoot(document.createElement("div"));
});
afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
  client.dispose();
});

function listen(host: MockHostClient) {
  Object.defineProperty(host.rpc, "browser.searchSuggestions.get", {
    value: ({ query }: { query: string }) =>
      new Promise<Answer>((resolve, reject) =>
        asked.push({
          answer: (data) => resolve({ data, ok: true }),
          at: performance.now(),
          fail: () => reject(new Error("Unavailable")),
          query,
        }),
      ),
  });
}
/** Pages the person typed the address of before, in their first profile. */
let history: readonly string[] = [];
function Probe(props: { readonly typed: string; readonly active: boolean }): null {
  const snapshot = client.getSnapshot();
  const input = startPageInput(startPageIndex({ snapshot }), {
    query: props.typed,
    history: history.map((url) => ({
      lastVisitAt: new Date(0).toISOString(),
      profileId: BrowserProfileIdSchema.parse(snapshot.browserProfiles[0]!.id),
      title: "",
      typedCount: 1,
      url,
      visitCount: 1,
    })),
  });
  shown = useSearchSuggestions(client, input, props.active);
  return null;
}
const type = (typed: string, active = true) =>
  act(async () => root.render(createElement(Probe, { active, typed })));
const pass = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));

it("spaces its requests, drops an answer to words since changed, and keeps the last until the next", async () => {
  await type("ho");
  await pass(0);
  expect(asked.map(({ query }) => query)).toEqual(["ho"]);
  await act(async () => asked[0]!.answer(["hotels", "home depot", "house"]));
  expect(shown).toEqual(["hotels", "home depot", "house"]);

  // The rows stay while the search is typed on, and letters typed quickly ask once.
  await type("hot");
  expect(shown).toEqual(["hotels", "home depot", "house"]);
  await pass(20);
  await type("hote");
  await pass(200);
  expect(asked.map(({ query }) => query)).toEqual(["ho", "hote"]);
  expect(asked[1]!.at - asked[0]!.at).toBeGreaterThanOrEqual(100);

  // Even once none of them starts with it.
  await type("hotel san francisco");
  await act(async () => asked[1]!.answer(["hotels near me"]));
  expect(shown).toEqual(["hotels", "home depot", "house"]);
  await pass(200);
  await act(async () => asked[2]!.answer(["hotel san francisco airport"]));
  expect(shown).toEqual(["hotel san francisco airport"]);
});

it("lets an answer go with its search, a failure, or another Home", async () => {
  const answered = async () => {
    await type("ho");
    await pass(200);
    await act(async () => asked.at(-1)!.answer(["hotels", "home depot"]));
    expect(shown).toEqual(["hotels", "home depot"]);
  };
  for (const end of ["", "hotels.com"]) {
    await answered();
    await type(end);
    expect(shown).toEqual([]);
    await type("hotels");
    expect(shown).toEqual([]);
  }
  await answered();
  await type("hot");
  await pass(200);
  await act(async () => asked.at(-1)!.fail());
  expect(shown).toEqual([]);

  await answered();
  const first = client;
  client = new MockHostClient({ latencyMs: 0 });
  try {
    listen(client);
    await type("ho");
    expect(shown).toEqual([]);
  } finally {
    client.dispose();
    client = first;
  }
});

it("never asks for an address, for more than 200 letters, while inactive, once turned off or offline", async () => {
  history = ["http://intranet/payroll"];
  for (const typed of [
    "example.org",
    "https://example.org/a",
    "intranet/payroll",
    "a".repeat(201),
    "  ",
  ]) {
    await type(typed);
    await pass(200);
  }
  expect(asked).toEqual([]);
  await type("coffee", false);
  await pass(200);
  client.browserPreferences.showSearchSuggestions = false;
  await type("coffee shops");
  await pass(200);
  client.browserPreferences.showSearchSuggestions = true;
  // Gone, and not back while this looks.
  vi.spyOn(client, "openConnection").mockImplementation(() => new Promise(() => undefined));
  await act(async () => client.goOffline());
  await type("coffee shops near me");
  await pass(200);
  expect(asked).toEqual([]);
  expect(shown).toEqual([]);
});
