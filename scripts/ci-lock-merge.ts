import { closeSync, openSync, readFileSync, writeSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
// Check runs this under plain Node with no install, so it imports only Node and this module.
import {
  findConflictingApplicationLockCycles,
  type LockOrderEdge,
  type RowLockMode,
} from "../packages/database/src/lock-order-cycles.ts";

const modes: readonly unknown[] = ["KEY SHARE", "SHARE", "NO KEY UPDATE", "UPDATE"];
const isMode = (value: unknown): value is RowLockMode => modes.includes(value);
const record = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Not an object");
  return value as Record<string, unknown>;
};
function text(raw: Record<string, unknown>, field: string, nonEmpty = false): string {
  const value = raw[field];
  if (typeof value !== "string" || (nonEmpty && !value))
    throw new Error(`Invalid lock graph edge: ${field}`);
  return value;
}
function edge(value: unknown): LockOrderEdge {
  const raw = record(value);
  const { heldMode, requestedMode } = raw;
  if (raw.type !== "edge") throw new Error("Invalid lock graph edge: type");
  if (!isMode(heldMode) || !isMode(requestedMode)) throw new Error("Invalid lock graph edge: mode");
  return {
    type: "edge",
    database: text(raw, "database", true),
    from: text(raw, "from", true),
    to: text(raw, "to", true),
    heldMode,
    requestedMode,
    heldKey: text(raw, "heldKey"),
    requestedKey: text(raw, "requestedKey"),
    statement: text(raw, "statement"),
    previous: text(raw, "previous"),
    stack: text(raw, "stack"),
    previousStack: text(raw, "previousStack"),
  };
}
/** Only a completed enforcing summary: no errors, no violations. */
function graphEdges(value: unknown): LockOrderEdge[] {
  const raw = record(value);
  if (
    raw.mode !== "enforce" ||
    !Array.isArray(raw.errors) ||
    raw.errors.length !== 0 ||
    raw.violations !== 0 ||
    !Array.isArray(raw.edges)
  )
    throw new Error("Invalid lock graph: not a completed enforcing summary");
  return raw.edges.map(edge);
}
/** Consume only completed enforcing summaries from the existing collector. */
export function mergeLockGraphs(files: readonly string[]) {
  if (!files.length || new Set(files).size !== files.length)
    throw new Error("Missing or duplicate lock graphs");
  const edges = files.flatMap((file) => graphEdges(JSON.parse(readFileSync(file, "utf8"))));
  const cycles = findConflictingApplicationLockCycles(edges);
  if (cycles.length) throw new Error(`Combined lock graph: ${cycles.length} conflicting cycles`);
  return { edges, cycles };
}
/** Writes edge by edge: the shards' combined edges exceed V8's maximum string length. */
export function writeLockGraph(path: string, merged: ReturnType<typeof mergeLockGraphs>) {
  const fd = openSync(path, "w");
  try {
    writeSync(fd, `{"cycles":${JSON.stringify(merged.cycles)},"edges":[`);
    merged.edges.forEach((item, index) =>
      writeSync(fd, `${index === 0 ? "" : ","}\n${JSON.stringify(item)}`),
    );
    writeSync(fd, "\n]}\n");
  } finally {
    closeSync(fd);
  }
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    console.log(
      "Usage: pnpm exec tsx scripts/ci-lock-merge.ts LOCK_GRAPH.json...\nCombines lock graphs and rewrites combined-lock-graph.json.",
    );
    process.exit(0);
  }
  writeLockGraph("combined-lock-graph.json", mergeLockGraphs(process.argv.slice(2)));
}
