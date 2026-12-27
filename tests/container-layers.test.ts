// A Home downloads an image's layer again when one byte of it differs. So an image's third-party
// packages are a layer of their own, the same in every build while the packages are, also in one
// that starts with no cache (deploy/container/split-modules.mjs), and lie below what changes with
// each release.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

const container = join(import.meta.dirname, "../deploy/container");
let work: string;
beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "opensteer-layers-"));
});
afterEach(() => rmSync(work, { recursive: true, force: true }));

/** The workspace the build runs in: three packages of ours, one of them named as a published one. */
beforeEach(() => {
  writeFileSync(join(work, "pnpm-workspace.yaml"), "packages: [apps/*, packages/*]\n");
  for (const [folder, name] of [
    ["apps/runner", "@opensteer/runner"],
    ["packages/core", "@opensteer/core"],
    ["packages/apps", "apps"],
  ] as const) {
    mkdirSync(join(work, folder), { recursive: true });
    writeFileSync(join(work, folder, "package.json"), JSON.stringify({ name }));
  }
});

/** A deployed app as `pnpm deploy` lays it out, made at `time` from our `source`. */
function deployed(name: string, source: string, time: number) {
  const app = join(work, name);
  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(app, path)), { recursive: true });
    writeFileSync(join(app, path), text);
    utimesSync(join(app, path), time, time);
  };
  put("dist/main.js", source);
  put("package.json", "{}");
  put("node_modules/.modules.yaml", `prunedAt: ${time}`);
  put("node_modules/.pnpm/lock.yaml", `core: ${source}`);
  /** A stored package, linked as the app's own dependency and as pnpm's hoisted one. */
  const store = (folder: string, dependency: string, text: string) => {
    const own = `${folder}/node_modules/${dependency}`;
    put(`node_modules/.pnpm/${own}/index.js`, text);
    for (const [from, target] of [
      [`node_modules/${dependency}`, `.pnpm/${own}`],
      [`node_modules/.pnpm/node_modules/${dependency}`, `../${own}`],
    ] as const) {
      mkdirSync(dirname(join(app, from)), { recursive: true });
      symlinkSync(dependency.includes("/") ? `../${target}` : target, join(app, from));
    }
    return own;
  };
  // Ours, one stored with its peers. The app's own hoisted link leads to its source, which is there
  // while the image is built and not in it.
  store("@opensteer+core@file+packages+core", "@opensteer/core", source);
  store("apps@file+packages+apps_ws@8.0.0", "apps", source);
  symlinkSync(
    join(work, "apps/runner"),
    join(app, "node_modules/.pnpm/node_modules/@opensteer/runner"),
  );
  // Not ours: a published package, one vendored as a file, one published in our own scope, and one
  // published under the name of one of ours.
  store("ws@8.0.0", "ws", "ws");
  store("fork@file+vendor+fork", "fork", "fork");
  store("@opensteer+published@1.0.0", "@opensteer/published", "published");
  put("node_modules/.pnpm/apps@3.0.0/node_modules/apps/index.js", "theirs");
  mkdirSync(join(app, "node_modules/.pnpm/ws@8.0.0/node_modules"), { recursive: true });
  symlinkSync(
    "../../apps@3.0.0/node_modules/apps",
    join(app, "node_modules/.pnpm/ws@8.0.0/node_modules/apps"),
  );
  // Two packages that need each other, as pnpm links them: a circle for whoever follows links.
  for (const [from, to] of [
    ["ws@8.0.0", "fork@file+vendor+fork/node_modules/fork"],
    ["fork@file+vendor+fork", "ws@8.0.0/node_modules/ws"],
  ] as const) {
    const inside = join(app, "node_modules/.pnpm", from, "node_modules", from.split("@")[0]!);
    mkdirSync(join(inside, "node_modules"));
    symlinkSync(`../../../../${to}`, join(inside, "node_modules", to.split("/").at(-1)!));
  }
  return app;
}

/** Everything a layer's archive holds of each entry: its name, mode, time, and content or target. */
function entries(root: string, path = ""): string[] {
  const file = join(root, path);
  const { mode, mtimeMs } = lstatSync(file);
  const entry = lstatSync(file);
  const content = entry.isSymbolicLink()
    ? readlinkSync(file)
    : entry.isFile()
      ? createHash("sha256").update(readFileSync(file)).digest("hex")
      : "";
  return [
    `${path} ${mode.toString(8)} ${mtimeMs} ${content}`,
    ...(entry.isDirectory()
      ? readdirSync(file)
          .sort()
          .flatMap((name) => entries(root, join(path, name)))
      : []),
  ];
}

const layerOf = (app: string, modules: string) => {
  const layer = `${app}-layer`;
  const result = spawnSync(
    process.execPath,
    [join(container, "split-modules.mjs"), app, modules, layer],
    { cwd: work, encoding: "utf8" },
  );
  return { ...result, layer };
};
const split = (app: string, modules: string) => {
  const result = layerOf(app, modules);
  expect(result.status, result.stderr).toBe(0);
  return result.layer;
};

it("gives the same packages layer to two builds that differ in our own source and in time", () => {
  const first = split(deployed("first", "one", 1_700_000_000), "node_modules");
  const second = split(deployed("second", "two", 1_800_000_000), "node_modules");
  expect(entries(second)).toEqual(entries(first));
  // Every entry carries the one time, the folders above the packages included.
  for (const entry of entries(first)) expect(entry).toMatch(/^\S* \d+ 0 /u);
  // What stays behind is the app.
  expect(readdirSync(join(work, "first")).sort()).toEqual(["dist", "package.json"]);
});

it("takes out this workspace's packages and pnpm's records, and nothing else", () => {
  const modules = join(split(deployed("app", "one", 1_700_000_000), "node_modules"), "app");
  const inside = (path: string) => readdirSync(join(modules, "node_modules", path)).sort();
  expect(inside(".pnpm")).toEqual([
    "@opensteer+published@1.0.0",
    "apps@3.0.0",
    "fork@file+vendor+fork",
    "node_modules",
    "ws@8.0.0",
  ]);
  for (const folder of ["", ".pnpm/node_modules"]) {
    expect(inside(folder).filter((name) => name !== ".pnpm")).toEqual(["@opensteer", "fork", "ws"]);
    expect(inside(join(folder, "@opensteer"))).toEqual(["published"]);
  }
  // Each kept package is found where it is asked for.
  const read = (path: string) => readFileSync(join(modules, "node_modules", path), "utf8");
  expect(read("ws/index.js")).toBe("ws");
  expect(read("fork/index.js")).toBe("fork");
  expect(read("@opensteer/published/index.js")).toBe("published");
  expect(read(".pnpm/ws@8.0.0/node_modules/apps/index.js")).toBe("theirs");
});

it.each([
  ["to nothing", () => "../../gone@1.0.0/node_modules/gone"],
  ["to a folder only the build has", () => join(work, "apps/runner")],
])("fails the build on a link %s that is not to one of our packages", (_case, target) => {
  const app = deployed("app", "one", 1_700_000_000);
  symlinkSync(target(), join(app, "node_modules/.pnpm/ws@8.0.0/node_modules/gone"));
  const refused = layerOf(app, "node_modules");
  expect(refused.status).not.toBe(0);
  expect(refused.stderr).toContain("leads nowhere, and gone is no package of this workspace.");
});

it("splits the Host's staged packages out of its dist, which keeps the rest", () => {
  const app = join(work, "host");
  mkdirSync(join(app, "dist/node_modules/ws"), { recursive: true });
  writeFileSync(join(app, "dist/node_modules/ws/index.js"), "ws");
  writeFileSync(join(app, "dist/main.js"), "main");
  const layer = split(app, "dist/node_modules");
  expect(existsSync(join(layer, "app/dist/node_modules/ws/index.js"))).toBe(true);
  expect(readdirSync(join(app, "dist"))).toEqual(["main.js"]);
});

it("copies every part that does not depend on the app before the app, in each image", () => {
  const stages = readFileSync(join(container, "Containerfile"), "utf8")
    .split(/^FROM /mu)
    .slice(1);
  const names = {
    host: ["cloudflared", "runner-native-fs-build", "process-supervisor-build", "host-build"],
    runner: ["claude-code", "runner-native-fs-build", "process-supervisor-build", "runner-build"],
    "channel-runtime": ["channel-runtime-build"],
    "control-plane": ["control-plane-build"],
    "browser-egress": ["browser-runtime-build"],
    "browser-runtime-base": ["browser-runtime-build"],
  };
  for (const [name, parts] of Object.entries(names)) {
    const stage = stages.find((text) => text.split("\n", 1)[0]?.endsWith(` AS ${name}`))!;
    const copies = stage.split("\n").filter((line) => line.startsWith("COPY --from="));
    const app = copies.findIndex((line) => / \/output\/\S+ \.\/$/u.test(line));
    expect(app, name).toBeGreaterThan(0);
    for (const part of parts) {
      const at = copies.indexOf(`COPY --from=${part} /layer/ /`);
      expect(at, `${name}: ${part}`).toBeGreaterThanOrEqual(0);
      expect(at, `${name}: ${part}`).toBeLessThan(app);
    }
    if (name === "host")
      expect(copies.findIndex((line) => line.includes("--from=web-build "))).toBeLessThan(app);
  }
  // Each of those stages puts one time on what it leaves in /layer.
  for (const part of new Set(Object.values(names).flat())) {
    const stage = stages.find((text) => text.split("\n", 1)[0]?.endsWith(` AS ${part}`))!;
    expect(stage, part).toMatch(
      /find \/layer -exec touch -h -d @0 \{\} \+|node split-modules\.mjs \S+ \S+ \/layer(?: &&|$)/mu,
    );
  }
});

it("normalizes Account files across checkout times", () => {
  expect(readFileSync(join(container, "Containerfile"), "utf8")).toContain(
    "find /output/control-plane -exec touch -h -d @0 {} +",
  );
});

it("preserves identical gateway and application bytes across checkout times", () => {
  const file = readFileSync(join(container, "Containerfile"), "utf8");
  expect(file).toContain("touch -t 197001010000 /caddy");
  for (const app of ["channel-runtime", "host"]) {
    expect(file).toContain(`find /output/${app} -exec touch -h -d @0 {} +`);
  }
});
