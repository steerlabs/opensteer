#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import path from "node:path";
import { writeInterfaceStamp } from "../../../scripts/interface-stamp.mjs";

// `expo export` with these arguments, then what the export was made from at the root of its
// output (`--output-dir`, by default `dist`), which the Home records when it is published.
const args = process.argv.slice(2);
const exported = spawnSync("expo", ["export", ...args], { stdio: "inherit" });
if (exported.status !== 0 || args.includes("--help") || args.includes("-h"))
  process.exit(exported.status ?? 1);
let output = "dist";
for (const [index, arg] of args.entries()) {
  if (arg === "--output-dir") output = args[index + 1] ?? output;
  else if (arg.startsWith("--output-dir=")) output = arg.slice("--output-dir=".length);
}
writeInterfaceStamp(path.resolve(import.meta.dirname, "../../.."), path.resolve(output));
