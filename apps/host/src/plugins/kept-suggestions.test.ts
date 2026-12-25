import { createId } from "@opensteer/core";
import type { PluginCallResult } from "@opensteer/protocol";
import { describe, expect, it } from "vitest";
import { KeptSuggestions } from "./kept-suggestions.js";

const owner = createId("user");
const now = Date.parse("2026-12-24T12:00:00Z");
const plugin = {
  id: "plg_suggestions",
  source: {
    origin: "catalog" as const,
    id: "suggestions",
    installed: { version: 2, digest: "d" },
  },
  activeVersion: 2,
  activationGeneration: 5,
};
const get = { tool: "get", input: {} };
const item = (id: string, expiresAt?: string) => ({
  id,
  title: id,
  detail: "",
  text: id,
  ...(expiresAt ? { expiresAt } : {}),
});
const answered = (setup: string, ...items: ReturnType<typeof item>[]): PluginCallResult => ({
  status: "completed",
  value: { setup, items },
});
/** Suggestions the plugin answered with once, and what is kept of them for a call. */
function kept(result = answered("done", item("a"), item("b"))) {
  const suggestions = new KeptSuggestions();
  suggestions.read(owner, plugin, get, now)!.keep(result);
  const answer = (change: Partial<typeof plugin> = {}, who = owner, at = now) =>
    suggestions.read(who, { ...plugin, ...change }, get, at)?.answer;
  return { suggestions, answer };
}

describe("KeptSuggestions", () => {
  it("answers the same person and activation until the data changes", () => {
    const { suggestions, answer } = kept();
    expect(answer()).toEqual(answered("done", item("a"), item("b")));
    suggestions.changed("plg_other");
    expect(answer()).toBeDefined();
    suggestions.changed(plugin.id);
    expect(answer()).toBeUndefined();
  });

  it("answers nobody else, no other activation and no other plugin", () => {
    const { answer } = kept();
    expect(answer({}, createId("user"))).toBeUndefined();
    expect(answer({ activationGeneration: 6 })).toBeUndefined();
    expect(answer({ id: "plg_again" })).toBeUndefined();
  });

  it("knows only the catalog's version asked what it has", () => {
    const suggestions = new KeptSuggestions();
    const read = (change: Partial<typeof plugin>, call = get) =>
      suggestions.read(owner, { ...plugin, ...change }, call, now);
    expect(read({})).toBeDefined();
    // A version somebody made since may read anything.
    expect(read({ activeVersion: 3 })).toBeUndefined();
    expect(read({ source: { ...plugin.source, id: "mail" } })).toBeUndefined();
    expect(read({}, { ...get, tool: "upsert" })).toBeUndefined();
    expect(read({}, { ...get, input: { all: true } })).toBeUndefined();
  });

  it("does not keep what was read before a change", () => {
    const suggestions = new KeptSuggestions();
    const read = suggestions.read(owner, plugin, get, now)!;
    suggestions.changed(plugin.id);
    read.keep(answered("done", item("dismissed meanwhile")));
    expect(suggestions.read(owner, plugin, get, now)!.answer).toBeUndefined();
  });

  it("keeps no answer that is not one", () => {
    expect(kept({ status: "failed", reason: "No" }).answer()).toBeUndefined();
    expect(kept({ status: "completed", value: "text" }).answer()).toBeUndefined();
  });

  it("asks again once a suggestion expired, as another may take its place", () => {
    const { answer } = kept(answered("done", item("a"), item("b", "2026-12-24T12:00:01.000Z")));
    expect(answer()).toBeDefined();
    expect(answer({}, owner, now + 1_000)).toBeUndefined();
  });

  it("asks again once the clock was set back, as what had expired may stand again", () => {
    const { answer } = kept();
    expect(answer({}, owner, now - 1)).toBeUndefined();
  });
});
