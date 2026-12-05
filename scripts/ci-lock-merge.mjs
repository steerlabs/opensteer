import { closeSync, openSync, readFileSync, writeSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { findConflictingApplicationLockCycles } from "../packages/database/src/lock-order-cycles.mjs";

const lockModes = new Set(["KEY SHARE", "SHARE", "NO KEY UPDATE", "UPDATE"]);

function assertString(value, field) {
  if (typeof value !== "string") throw new Error(`Invalid lock graph edge: ${field}`);
  return value;
}

function parseEdge(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw new Error("Invalid lock graph edge");
  if (raw.type !== "edge") throw new Error("Invalid lock graph edge: type");
  const database = assertString(raw.database, "database");
  if (!database.length) throw new Error("Invalid lock graph edge: database");
  const from = assertString(raw.from, "from");
  const to = assertString(raw.to, "to");
  if (!lockModes.has(raw.heldMode)) throw new Error("Invalid lock graph edge: heldMode");
  if (!lockModes.has(raw.requestedMode)) throw new Error("Invalid lock graph edge: requestedMode");
  return {
    type: "edge",
    database,
    from,
    to,
    heldMode: raw.heldMode,
    requestedMode: raw.requestedMode,
    heldKey: assertString(raw.heldKey, "heldKey"),
    requestedKey: assertString(raw.requestedKey, "requestedKey"),
    statement: assertString(raw.statement, "statement"),
    previous: assertString(raw.previous, "previous"),
    stack: assertString(raw.stack, "stack"),
    previousStack: assertString(raw.previousStack, "previousStack"),
  };
}

function parseGraph(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw new Error("Invalid lock graph");
  if (raw.mode !== "enforce") throw new Error("Invalid lock graph: mode");
  if (!Array.isArray(raw.errors) || raw.errors.length !== 0)
    throw new Error("Invalid lock graph: errors");
  if (raw.violations !== 0) throw new Error("Invalid lock graph: violations");
  if (!Array.isArray(raw.edges)) throw new Error("Invalid lock graph: edges");
  return {
    mode: "enforce",
    errors: [],
    violations: 0,
    edges: raw.edges.map(parseEdge),
  };
}

/** Consume only completed enforcing summaries from the existing collector. */
export function mergeLockGraphs(files) {
  if (!files.length || new Set(files).size !== files.length)
    throw new Error("Missing or duplicate lock graphs");
  const edges = files.flatMap((file) => parseGraph(JSON.parse(readFileSync(file, "utf8"))).edges);
  const cycles = findConflictingApplicationLockCycles(edges);
  if (cycles.length) throw new Error(`Combined lock graph: ${cycles.length} conflicting cycles`);
  return { edges, cycles };
}

/** Writes edge by edge: the shards' combined edges exceed V8's maximum string length. */
export function writeLockGraph(path, merged) {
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

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url)
  writeLockGraph("combined-lock-graph.json", mergeLockGraphs(process.argv.slice(2)));
