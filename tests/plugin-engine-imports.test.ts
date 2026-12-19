import { build } from "esbuild";
import { expect, it } from "vitest";

it("keeps unrelated Home and device schemas out of the plugin engine's startup imports", async () => {
  const { metafile } = await build({
    entryPoints: ["./apps/host/src/plugins/plugin-engine.ts"],
    platform: "node",
    format: "esm",
    bundle: true,
    write: false,
    metafile: true,
    plugins: [
      {
        name: "static-workspace-imports",
        setup(context) {
          context.onResolve({ filter: /.*/ }, ({ path, kind }) => {
            if (kind === "dynamic-import") return { external: true };
            if (
              kind === "entry-point" ||
              path.startsWith(".") ||
              path.startsWith("@opensteer/") ||
              path === "apps" ||
              path.startsWith("apps/")
            )
              return;
            return { external: true };
          });
        },
      },
    ],
  });
  const files = Object.keys(metafile.inputs);
  expect(files).toContain("apps/host/src/plugins/engine-runtime.ts");
  expect(files).toContain("packages/protocol/src/plugins.ts");
  expect(
    files.filter(
      (file) =>
        /^packages\/protocol\/src\/(runner|phone-display|desktop|bootstrap|host-api)\.ts$/u.test(
          file,
        ) ||
        file === "packages/agent-tools/src/tools/index.ts" ||
        file === "packages/integration-catalog/src/definitions/computer-apps.ts" ||
        /^packages\/database\/src\/(plugin-store|personal-mutation|plugin-schedule-store|plugin-workflow-authority-store)\.ts$/u.test(
          file,
        ),
    ),
  ).toEqual([]);
});
