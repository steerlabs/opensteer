import { fileURLToPath } from "node:url";
import { createContext, runInContext } from "node:vm";
import { build } from "esbuild";
import { expect, it } from "vitest";

const app = fileURLToPath(new URL("..", import.meta.url));

/** Stands for the app: its first schema, and its first parse. */
const probe = `
  import { z } from "zod";
  globalThis.parsed = z.object({ name: z.string() }).parse({ name: "Ada" });
  export const App = () => null;
`;

/** Records, in order, what zod is asked. Every object schema reads \`jitless\` as it is built. */
const record = `
  let jitless;
  globalThis.__zod_globalConfig = {
    get jitless() {
      seen.push(jitless ? "schema" : "schema before the setting");
      return jitless;
    },
    set jitless(value) { jitless = value; },
  };
  globalThis.Function = new Proxy(Function, {
    construct(target, parts) {
      seen.push("parser compiled");
      return Reflect.construct(target, parts);
    },
  });
`;

it("builds no schema before zod is told to compile no parsers", async () => {
  const { outputFiles } = await build({
    bundle: true,
    entryPoints: [`${app}index.ts`],
    external: ["expo", "expo-crypto"],
    format: "cjs",
    plugins: [
      {
        name: "probe",
        setup(bundle) {
          bundle.onResolve({ filter: /^\.\/src\/app\.js$/ }, () => ({
            namespace: "probe",
            path: "app",
          }));
          bundle.onLoad({ filter: /.*/, namespace: "probe" }, () => ({
            contents: probe,
            resolveDir: app,
          }));
        },
      },
    ],
    treeShaking: false,
    write: false,
  });
  const seen: string[] = [];
  const context = createContext({
    AbortController,
    AbortSignal,
    module: {},
    require: () => ({ registerRootComponent: () => undefined }),
    seen,
    TextDecoder,
    TextEncoder,
    URL,
  });
  runInContext(record, context);
  runInContext(outputFiles[0]!.text, context);

  expect(context["parsed"]).toEqual({ name: "Ada" });
  expect(new Set(seen)).toEqual(new Set(["schema"]));
});
