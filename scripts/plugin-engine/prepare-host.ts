import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  console.log(
    "Usage: pnpm exec tsx scripts/plugin-engine/prepare-host.ts [BRIDGE.json]\nWrites the workerd bridge bundle for the Host at the supplied path or its default cache path.",
  );
  process.exit(0);
}

// Imported after the help check, which then needs none of the engine.
const [{ Effect }, NodeServices, { writeWorkerdHostBundle }] = await Promise.all([
  import("effect"),
  import("@effect/platform-node/NodeServices"),
  import("@opensteer/plugin-engine-sdk/node/build"),
]);
const file = resolve(process.argv[2] ?? "apps/host/node_modules/.cache/plugin-engine-bridge.json");
await mkdir(dirname(file), { recursive: true });
await Effect.runPromise(writeWorkerdHostBundle(file).pipe(Effect.provide(NodeServices.layer)));
