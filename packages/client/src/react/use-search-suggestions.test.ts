// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MockHostClient } from "../mock/mock-host-client.js";
import { useSearchSuggestions } from "./use-search-suggestions.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

type Answer = { ok: true; data: string[] };
let client: MockHostClient;
let root: Root;
let shown: readonly string[];
/** Each request the Home was sent, with when, and how to answer it. */
let asked: { query: string; at: number; answer: (rows: string[]) => void }[];

beforeEach(async () => {
  client = new MockHostClient({ latencyMs: 0 });
  await client.load();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  asked = [];
  Object.defineProperty(client.rpc, "browser.searchSuggestions.get", {
    value: ({ query }: { query: string }) =>
      new Promise<Answer>((resolve) =>
        asked.push({
          answer: (data) => resolve({ data, ok: true }),
          at: performance.now(),
          query,
        }),
      ),
  });
  root = createRoot(document.createElement("div"));
});
afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
  client.dispose();
});

function Probe(props: { readonly typed: string; readonly active: boolean }): null {
  shown = useSearchSuggestions(client, props.typed, props.active);
  return null;
}
const type = (typed: string, active = true) =>
  act(async () => root.render(createElement(Probe, { active, typed })));
const pass = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));

it("spaces its requests, drops an answer to words since changed, and keeps rows that still fit", async () => {
  await type("ho");
  await pass(0);
  expect(asked.map(({ query }) => query)).toEqual(["ho"]);
  await act(async () => asked[0]!.answer(["hotels", "home depot", "house"]));
  expect(shown).toEqual(["hotels", "home depot", "house"]);

  // Between two letters the list keeps what still fits, and letters typed quickly ask once.
  await type("hot");
  expect(shown).toEqual(["hotels"]);
  await pass(20);
  await type("hote");
  await pass(200);
  expect(asked.map(({ query }) => query)).toEqual(["ho", "hote"]);
  expect(asked[1]!.at - asked[0]!.at).toBeGreaterThanOrEqual(100);

  await type("gr");
  expect(shown).toEqual([]);
  await act(async () => asked[1]!.answer(["hotels near me"]));
  expect(shown).toEqual([]);
  await pass(200);
  await act(async () => asked[2]!.answer(["groupon"]));
  expect(shown).toEqual(["groupon"]);
});

it("never asks for an address, for more than 200 letters, while inactive, once turned off or offline", async () => {
  for (const typed of ["example.org", "https://example.org/a", "a".repeat(201), "  "]) {
    await type(typed);
    await pass(200);
  }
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
