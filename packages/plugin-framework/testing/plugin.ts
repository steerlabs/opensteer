import { createRequire } from "node:module";
import path from "node:path";
import type { Plugin } from "vitest/config";

const root =
  path
    .resolve(import.meta.dirname, "..")
    .split(path.sep)
    .join("/") + "/";
const framework = createRequire(import.meta.url);

// Resolve author imports only inside this package. Elsewhere, apps still
// names the original framework. The package's exports define the subpaths.
export const pluginFrameworkTests: Plugin = {
  name: "opensteer-plugin-framework",
  enforce: "pre",
  resolveId(id, importer) {
    if (!importer?.startsWith(root)) return undefined;
    if (id === "@effect/vitest") return path.join(root, "testing/vitest.ts");
    if (id === "apps" || id.startsWith("apps/")) {
      return framework.resolve("@opensteer/plugin-framework" + id.slice("apps".length));
    }
    return undefined;
  },
  transform(code, id) {
    if (id.startsWith(root) && /\.(md|sql)$/u.test(id))
      return { code: `export default ${JSON.stringify(code)};`, map: null };
    return undefined;
  },
};
