// Opt-in media-plane benchmark, offscreen only. OUT caches the Swift binary by source hash.
// OPENSTEER_MAC_BENCH_SCENARIO=lan,4g,weak-cell,edge,handover,mixed
// OPENSTEER_MAC_BENCH_FPS=60 OPENSTEER_MAC_BENCH_DURATION=20
// OPENSTEER_MAC_BENCH_OUT=<scratch directory>
import { spawn } from "node:child_process";

if (process.platform !== "darwin")
  throw new Error("Mac display benchmark requires macOS VideoToolbox");
const child = spawn(
  "pnpm",
  ["exec", "vitest", "run", "--config", "scripts/mac-display.vitest.config.ts"],
  {
    stdio: "inherit",
    env: process.env,
  },
);
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => child.kill(signal));
child.once("error", (error) => {
  throw error;
});
child.once("exit", (code) => {
  process.exitCode = code ?? 1;
});
