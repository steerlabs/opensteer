import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test, vi } from "vitest";
import { buildPlugin } from "@opensteer/plugin-framework/build";
import { CONTRACT_VERSION, type AppEntrypoint } from "../src/contract.ts";

// These tests start the esbuild service and bundle complete plugin modules.
vi.setConfig({ testTimeout: 30_000 });

// Node can load the finished ES module with just the two base classes
// workerd normally provides. describe() needs no database or host services.
async function loadWorker(code: string): Promise<AppEntrypoint> {
  const classes = `export class RpcTarget {}
    export class WorkerEntrypoint {
      constructor(ctx, env) { this.ctx = ctx; this.env = env; }
    }`;
  const url = (text: string) =>
    "data:text/javascript;base64," + Buffer.from(text).toString("base64");
  const source = code.replaceAll('"cloudflare:workers"', JSON.stringify(url(classes)));
  const { default: Worker } = await import(/* @vite-ignore */ url(source));
  return new Worker({}, { OPENSTEER_APP_BUILD: "build-1" });
}

test("the example builds the same module from a directory or the Home's files", async () => {
  const dir = path.resolve(import.meta.dirname, "../example");
  const bundle = await buildPlugin(dir);
  const files = new Map<string, Uint8Array>();
  for (const file of [
    "package.json",
    "index.ts",
    "api.ts",
    "notes-http.ts",
    "skills/notes/SKILL.md",
    "migrations/0003_runs_member.sql",
    "migrations/0002_create_runs.ts",
    "migrations/0001_create_notes.sql",
  ]) {
    files.set(file, await readFile(path.join(dir, file)));
  }
  const memory = await buildPlugin(files);
  expect(memory.digest).toBe(bundle.digest);
  expect(memory.inputs).toEqual(bundle.inputs);
  expect(bundle.bytes).toBe(Buffer.byteLength(bundle.code));
  expect(bundle.digest).toBe(createHash("sha256").update(bundle.code).digest("hex"));
  expect(bundle.inputs).toEqual(
    expect.arrayContaining([
      "src/index.ts",
      "src/runtime.ts",
      "src/providers/openai.ts",
      "migrations/0001_create_notes.sql",
      "migrations/0002_create_runs.ts",
      "migrations/0003_runs_member.sql",
      "skills/notes/SKILL.md",
    ]),
  );
  expect(
    bundle.inputs.some((file) => file.includes("plugin-engine/") || file.includes("effect@4.1.4")),
  ).toBe(false);
  const worker = await loadWorker(bundle.code);
  expect(await worker.build()).toBe("build-1");
  expect(await worker.describe()).toMatchObject({
    contractVersion: CONTRACT_VERSION,
    appsVersion: "2.0.0-next.4",
    effectVersion: "4.1.6",
    mcp: { path: "/mcp", name: "notes" },
    scheduledJobs: [expect.objectContaining({ name: "tick" })],
    workflows: expect.arrayContaining(["Reminder", "Summary"]),
  });
});

test("the in-memory build handles text, nested imports, subpaths and apps/source", async () => {
  const bundle = await buildPlugin(
    {
      "index.ts": `import { Access } from "apps";
      import { Effect, Layer } from "effect";
      import * as Source from "apps/source";
      import { route } from "./routes";
      import guide from "./intro.md" with { type: "text" };
      import query from "./read.sql";
      Access.declare({public:[route, "/" + guide, "/" + query, "/" + Effect.runSync(Source.read("docs/title.txt"))]});
      export const app = Layer.empty;`,
      "routes/index.ts": 'export { route } from "../route.js";',
      "route.ts": 'export const route = "/page";',
      "intro.md": "héllo",
      "read.sql": "SELECT",
      "docs/title.txt": "title",
      "skills/help/SKILL.md": "unimported-skill",
      ".env.json": "private-content",
      "ui/index.html": "page-content",
      "package.json": JSON.stringify({ dependencies: { apps: "next", effect: "^4.1.6" } }),
    },
    { runtimeOptions: { runnerStorage: "memory" } },
  );
  expect(bundle.code).not.toMatch(/unimported-skill|private-content|page-content/u);
  expect(bundle.inputs).toContain("docs/title.txt");
  expect(bundle.inputs).not.toContain(".env.json");
  const worker = await loadWorker(bundle.code);
  expect((await worker.describe()).publicPaths).toEqual(["/page", "/héllo", "/SELECT", "/title"]);
});

test.each([
  "file:../sibling",
  "link:../sibling",
  "git+https://example.org/a.git",
  "git@github.com:owner/name.git",
  "owner/repository",
  "https://example.org/a.tgz",
  "npm:alias@1",
  "../sibling",
  "workspace:*",
])("refuses a non-registry version specifier %s", async (spec) => {
  await expect(
    buildPlugin({
      "index.ts": "export {}",
      "package.json": JSON.stringify({ dependencies: { library: spec } }),
    }),
  ).rejects.toThrow();
});

test("rejects node_modules in either source form, including empty nested directories", async (context) => {
  const dir = await mkdtemp(path.join(tmpdir(), "opensteer-plugin-"));
  context.onTestFinished(() => rm(dir, { force: true, recursive: true }));
  await writeFile(path.join(dir, "index.ts"), "export {}");
  await mkdir(path.join(dir, "nested/node_modules"), { recursive: true });
  await expect(buildPlugin(dir)).rejects.toThrow("node_modules");
  await expect(
    buildPlugin({ "index.ts": "export {}", "nested/node_modules/a.ts": "" }),
  ).rejects.toThrow("node_modules");
});

test("relative imports stay in the source tree", async () => {
  await expect(buildPlugin({ "index.ts": 'import "../package.json";' })).rejects.toThrow(
    "Invalid plugin source path",
  );
  await expect(buildPlugin({ "index.ts": 'import "./missing.ts";' })).rejects.toThrow(
    "Cannot resolve",
  );
  await expect(buildPlugin({})).rejects.toThrow("index.ts");
});
