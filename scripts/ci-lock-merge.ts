import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { mergeLockGraphs, writeLockGraph } from "./ci-lock-merge.mjs";

export { mergeLockGraphs, writeLockGraph };

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url)
  writeLockGraph("combined-lock-graph.json", mergeLockGraphs(process.argv.slice(2)));
