import { expect, test, vi } from "vitest";
import type { UserId } from "@opensteer/core";
import type { PluginHostToolListing } from "@opensteer/database";
import { HostTools, type HostToolsOptions, type HostPlugin } from "./host-tools.js";
import { mergedSearch } from "./host-search.js";

const owner = "usr_test" as UserId;
const caller = { caller: "run", mode: "ask" } as const;
const app = (id: string): HostPlugin => ({
  id,
  namespace: id,
  name: id,
  version: 1,
  generation: 1,
  ownerId: owner,
  mcp: true,
  slots: [],
  host: {
    build: "a".repeat(64),
    sourceDigest: "b".repeat(64),
    appsVersion: "2",
    effectVersion: "4",
    contractVersion: 2,
    bytes: 1,
  },
});
const listing = (
  name: string,
  description: string,
  readOnlyHint = true,
): PluginHostToolListing => ({
  name,
  description,
  annotations: { readOnlyHint },
  title: null,
  meta: {},
  blocked: null,
  inputSchema: {
    type: "object",
    properties: { subject: { type: "string" } },
    required: ["subject"],
  },
  outputSchema: { type: "object", properties: { count: { type: "number" } }, required: ["count"] },
});
const entry = (name: string, description: string) => ({
  path: "tools.notes." + name,
  namespace: { path: "tools.notes", app: "notes" },
  tool: listing(name, description),
});
const engine = {
  items: [{ path: "tools.old.find", description: "Find letters in the archive", input: "{}" }],
  namespaces: [{ path: "tools.old", app: "old" }],
  remaining: 0,
  next: null,
};
test("BM25 rewards matches, splits names, stems plurals and merges the engine page before slicing", () => {
  const tools = [entry("findLetters", "Find letters"), entry("note", "Unrelated")];
  const first = mergedSearch({ query: "letter", limit: 1 }, tools, engine);
  expect(first).toMatchObject({
    items: [{ path: "tools.notes.findLetters" }],
    remaining: 1,
    next: { offset: 1, limit: 1 },
  });
  expect(mergedSearch(first.next!, tools, engine)).toMatchObject({
    items: engine.items,
    namespaces: engine.namespaces,
    remaining: 0,
    next: null,
  });
  expect(mergedSearch({ query: "tools.notes.note" }, tools, engine)).toMatchObject({
    items: [{ path: "tools.notes.note" }],
    remaining: 0,
    next: null,
  });
});
test("visibility and read grants apply before pagination, counts, signatures and closest suggestions", async () => {
  const apps = [app("hidden"), app("notes")];
  const rows = apps.flatMap((a) =>
    [
      listing("add", "Add one", false),
      listing("read", "Read one"),
      listing("readMany", "Read many"),
    ].map((tool) => ({
      ...tool,
      pluginId: a.id,
      build: a.host.build,
      listedAt: new Date(),
    })),
  );
  const read = vi.fn(async () => rows);
  const tools = new HostTools({
    store: { tools: read, settings: async () => [] },
    process: { state: () => ({ status: "ready" }) },
    authority: {
      authorize: async () => ({ allowed: true, visible: ["notes"], readOnlyGrant: ["notes"] }),
    },
  } as unknown as HostToolsOptions);
  vi.spyOn(tools, "plugins").mockResolvedValue(apps);
  vi.spyOn(tools, "hasOtherSources").mockResolvedValue(false);
  const page = await tools.search(owner, caller, { limit: 1 });
  expect(page).toMatchObject({
    items: [{ path: "tools.notes.read" }],
    remaining: 1,
    next: { offset: 1 },
  });
  expect(read).toHaveBeenCalledWith(owner, ["notes"]);
  const detail = await tools.describe(owner, caller, {
    paths: ["tools.notes.read", "tools.notes.add", "tools.hidden.read"],
  });
  expect(detail.items).toHaveLength(1);
  expect(detail.items[0]?.signature).toMatch(/subject.*string.*count.*number/su);
  expect(detail.missing[0]?.matches).not.toContain("tools.notes.add");
  expect(detail.missing[1]?.matches).toEqual([]);
  expect(JSON.stringify(detail.namespaces)).not.toContain("hidden");
  expect(await tools.resolveTools(owner, caller, ["tools.notes.add", "tools.hidden.read"])).toEqual(
    [null, null],
  );
});
