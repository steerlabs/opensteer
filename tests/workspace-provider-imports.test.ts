import { build } from "esbuild";
import { expect, it } from "vitest";

it("bundles only two Account reads for a standalone workspace provider", async () => {
  // The provider imports just these reads. Check what ships after tree shaking, including
  // top-level initializers in modules reached only through otherwise unused imports.
  const { metafile } = await build({
    stdin: {
      contents: `
        export { homeMayStartWork } from "./apps/control-plane/src/main-computer/lease.ts";
        export { connectLastSeen } from "./apps/control-plane/src/account/connect-last-seen.ts";
      `,
      resolveDir: process.cwd(),
      loader: "ts",
    },
    platform: "node",
    format: "esm",
    bundle: true,
    minify: true,
    write: false,
    metafile: true,
  });
  const inputs = Object.values(metafile.outputs).flatMap((output) => Object.keys(output.inputs));
  expect(inputs.filter((file) => file.startsWith("apps/control-plane/src/")).sort()).toEqual([
    "apps/control-plane/src/account/connect-last-seen.ts",
    "apps/control-plane/src/main-computer/lease.ts",
  ]);
});
