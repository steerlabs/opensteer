import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create } from "tar";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import type { Compile } from "../src/protocol.ts";
import { Home } from "./home.ts";

// Every test here drives a real workerd child: the unit default assumes in-process work.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const home = new Home();
const empty = 'import { Layer } from "effect"; export const app=Layer.empty;';
const files = { "index.ts": empty };
const compile = (files: Compile["files"], packageJson: Compile["packageJson"] = {}) =>
  home.control("/__host/compile", { files, packageJson });
const refused = async (
  files: Compile["files"],
  error: RegExp,
  packageJson?: Compile["packageJson"],
) => {
  expect(await compile(files, packageJson)).toMatchObject({
    ok: false,
    error: expect.stringMatching(error),
  });
};
beforeAll(() => home.worker.start());
afterAll(() => home.worker.stop());

test("the digest covers immutable bytes and is independent of file map order", async () => {
  const plugin = "source";
  const files = {
    "index.ts": `
      import * as Source from "apps/source";
      import {Accounts} from "apps";
      import {OpenAI} from "apps/providers/openai";
      import * as Layer from "effect/Layer";
      import { Effect } from "effect";
      import {HttpRouter,HttpServerResponse} from "effect/http";
      export const accounts=Accounts.declare({user:{ai:OpenAI}});
      export const app=Layer.mergeAll(HttpRouter.add("GET","/guide",
        Effect.map(Source.read("docs/setup.md"),HttpServerResponse.jsonUnsafe))); `,
    "docs/setup.md": "A guide",
    "skills/example.md": "private skill text",
    "docs/.env.txt": "private environment text",
  };
  const dependencies = { apps: "^1", effect: "^3" };
  const result = await home.stage(plugin, files, { dependencies });
  expect(result.digest).toBe(createHash("sha256").update(result.bundle).digest("hex"));
  expect(result.bytes).toBe(Buffer.byteLength(result.bundle));
  expect(result.bundle).not.toContain("private skill text");
  expect(result.bundle).not.toContain("private environment text");
  expect(result.warnings).toEqual(
    expect.arrayContaining([
      expect.stringContaining("apps 2."),
      expect.stringContaining("effect 4.1.6"),
    ]),
  );
  expect(
    await compile(Object.fromEntries(Object.entries(files).reverse()), { dependencies }),
  ).toMatchObject({ ok: true, digest: result.digest });
  const { description } = await home.install(plugin);
  expect(description.accounts[0]?.provider.hosts).toEqual(["api.openai.com"]);
  expect(await home.decode(await home.request("/guide", {}, { plugin }))).toBe("A guide");
  expect(home.provider).toEqual([]);
});

test("rejects unsafe source paths, non-text modules and ambiguous migrations", async () => {
  await refused({}, /index.ts/u);
  for (const name of [
    "../file",
    "/file",
    "a/../file",
    "C:/file",
    "a\\file",
    "a//file",
    "__plugin_entry.ts",
  ])
    await refused({ ...files, [name]: "" }, /Invalid plugin source path/u);
  await refused({ ...files, "nested/node_modules/foo/index.ts": "" }, /node_modules/u);
  await refused({ ...files, "ui/page.ts": "" }, /publish a pages part/u);
  await refused({ ...files, "main.ts": { encoding: "base64", content: "//8=" } }, /UTF-8/u);
  await refused({ ...files, "migrations/bad.sql": "" }, /Invalid migration name/u);
  await refused(
    { ...files, "migrations/1_x.sql": "", "migrations/0001_y.ts": "" },
    /duplicate migration number/u,
  );
  expect(
    await compile({ ...files, "public/icon.bin": { encoding: "base64", content: "//8=" } }),
  ).toMatchObject({ ok: true });
});

test("enforces the source count, source byte and compiled module limits", async () => {
  await refused(
    { ...files, ...Object.fromEntries(Array.from({ length: 500 }, (_, i) => [i, ""])) },
    /500 files/u,
  );
  await refused({ ...files, "large.txt": "x".repeat(20 * 1024 * 1024) }, /20 MiB/u);
  await refused({ "index.ts": empty + " ".repeat(2_000_001) }, /2 MB/u);
});

test("refuses non-registry dependency specifiers before any network access", async () => {
  const before = home.provider.length;
  for (const dep of [
    "file:../local",
    "link:../local",
    "workspace:*",
    "npm:other@1",
    "git+https://git.example.com/pkg",
    "github:user/package",
    "user/package",
    "https://cdn.example.com/x.tgz",
    "http://cdn.example.com/x.tgz#sha256-AAAA",
  ])
    await refused(files, /npm version/u, { dependencies: { dep } });
  await refused(
    { ...files, "package.json": JSON.stringify({ dependencies: { a: "file:../local" } }) },
    /npm version/u,
  );
  expect(home.provider).toHaveLength(before);
});

test("rejects a missing app and a provider without hosts", async () => {
  await refused(
    { "index.ts": 'import {Layer} from "effect";export default Layer.empty;' },
    /default export/u,
  );
  await refused(
    {
      "index.ts":
        empty +
        'import {Accounts,Provider} from "apps";export const accounts=Accounts.declare({user:{foo:Provider.apiKey({name:"Foo",label:"Key"})}});',
    },
    /hosts/u,
  );
});

test("describes settings without defaults, for the Home to decide which it can supply", async () => {
  const compiled = await compile({
    "index.ts":
      empty +
      'import {Settings} from "apps";export const settings=Settings.declare({KEY:Settings.secret("Secret"),SIGNING:Settings.generated()});',
  });
  if (!compiled.ok) throw new Error(compiled.error);
  expect(compiled.description.settings).toMatchObject([
    { name: "KEY", kind: "secret", default: null },
    { name: "SIGNING", kind: "generated", default: null },
  ]);
});

test("describes with no provider, network or database access", async () => {
  const before = home.provider.length;
  const plugin = "offline";
  const { digest: build } = await home.stage(plugin, {
    "index.ts": `
    import {Effect,Layer} from "effect";
    export const app=Layer.effectDiscard(Effect.promise(()=>fetch("https://api.example.com/"))); `,
  });
  const { description } = await home.control("/__host/prepare", { build }, { plugin });
  expect(description.startFailure?.reason).toBe("start-failed");
  expect(home.provider).toHaveLength(before);
});

test("migrations are forward-only, with hashes preserved across rollbacks", async () => {
  const plugin = "upgrade";
  const prepare = async (migrations: Record<string, string>) => {
    const { digest: build } = await home.stage(plugin, { ...files, ...migrations });
    return home.control("/__host/prepare", { build }, { plugin });
  };
  const init = { "migrations/0002_init.sql": "CREATE TABLE things (n INTEGER)" };
  expect((await prepare(init)).migrated.applied).toEqual([[2, "init"]]);
  await expect(prepare({ "migrations/0002_init.sql": "SELECT 1" })).rejects.toThrow(
    "Cannot change applied",
  );
  await expect(prepare({ ...init, "migrations/0001_old.sql": "SELECT 1" })).rejects.toThrow(
    "lower-numbered",
  );
  expect(
    (await prepare({ ...init, "migrations/0003_add.sql": "INSERT INTO things VALUES (4)" }))
      .migrated.applied,
  ).toEqual([[3, "add"]]);
  expect((await prepare(init)).migrated.unknown).toEqual([[3, "add"]]);
  expect(await home.rows(plugin, "SELECT * FROM things")).toEqual([[4]]);
});

test("rejects build files that do not match their digest", async () => {
  const plugin = "corrupt";
  const build = "0".repeat(64);
  await home.worker.put(build, "{}");
  await expect(home.control("/__host/prepare", { build }, { plugin, build })).rejects.toThrow(
    "digest check",
  );
});

test("fetches npm metadata and integrity-checked code only through the public service", async () => {
  const dir = await mkdtemp(join(tmpdir(), "plugin-registry-"));
  const manifest = { name: "fixture", version: "1.0.0", main: "index.js" };
  const before = home.provider.length;
  try {
    await mkdir(join(dir, "package"));
    await writeFile(join(dir, "package/package.json"), JSON.stringify(manifest));
    await writeFile(join(dir, "package/index.js"), "export const answer = 42;");
    const chunks: Uint8Array[] = [];
    for await (const chunk of create({ cwd: dir, gzip: true }, ["package"])) chunks.push(chunk);
    const bytes = Buffer.concat(chunks);
    const integrity = "sha512-" + createHash("sha512").update(bytes).digest("base64");
    const tarball = "https://cdn.example.com/fixture.tgz";
    home.registry = (url, res) => {
      if (url.href === tarball) res.end(bytes);
      else if (url.href === "https://packages.example.com/fixture")
        res.end(
          JSON.stringify({
            name: "fixture",
            "dist-tags": { latest: "1.0.0" },
            versions: { "1.0.0": { ...manifest, dist: { tarball, integrity } } },
          }),
        );
      else res.writeHead(404).end();
    };
    const plugin = "installed";
    const files = {
      "index.ts": `
      import {HttpRouter,HttpServerResponse} from "effect/http";
      import {answer} from "fixture";
      export const app=HttpRouter.add("GET","/",HttpServerResponse.jsonUnsafe({answer}));`,
    };
    await home.stage(plugin, files, { dependencies: { fixture: "^1.0.0" } });
    expect(await home.decode(await home.request("/", {}, { plugin }))).toEqual({ answer: 42 });
    expect(home.provider.slice(before).map((r) => r.url.href)).toEqual([
      "https://packages.example.com/fixture",
      tarball,
    ]);
    await refused(files, /integrity|digest/iu, {
      dependencies: { fixture: tarball + "#sha512-AAAA" },
    });
  } finally {
    delete home.registry;
    await rm(dir, { recursive: true, force: true });
  }
});
