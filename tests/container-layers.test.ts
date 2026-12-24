// A Home downloads an image's layer again when one byte of it differs. So an image's third-party
// packages are a layer of their own, the same in every build while the packages are, also in one
// that starts with no cache (deploy/container/split-modules.sh), and lie below what changes with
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

/** A deployed app as `pnpm deploy` lays it out, made at `time` from our `source`. */
function deployed(name: string, source: string, time: number) {
  const app = join(work, name);
  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(app, path)), { recursive: true });
    writeFileSync(join(app, path), text);
    utimesSync(join(app, path), time, time);
  };
  const link = (target: string, path: string) => {
    mkdirSync(dirname(join(app, path)), { recursive: true });
    symlinkSync(target, join(app, path));
  };
  const own = ".pnpm/@opensteer+core@file+packages+core/node_modules";
  put("dist/main.js", source);
  put("package.json", "{}");
  put(`node_modules/${own}/@opensteer/core/src/index.ts`, source);
  put("node_modules/.pnpm/ws@8.0.0/node_modules/ws/index.js", "ws");
  put("node_modules/.modules.yaml", `prunedAt: ${time}`);
  put("node_modules/.pnpm/lock.yaml", `core: ${source}`);
  link(".pnpm/ws@8.0.0/node_modules/ws", "node_modules/ws");
  link(`../${own}/@opensteer/core`, "node_modules/@opensteer/core");
  link(`../../${own.slice(6)}/@opensteer/core`, "node_modules/.pnpm/node_modules/@opensteer/core");
  link("../../ws@8.0.0/node_modules/ws", `node_modules/${own}/ws`);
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

const split = (app: string, modules: string) => {
  const layer = `${app}-layer`;
  const result = spawnSync("sh", [join(container, "split-modules.sh"), app, modules, layer], {
    encoding: "utf8",
  });
  expect(result.status, result.stderr).toBe(0);
  return layer;
};

it("gives the same packages layer to two builds that differ in our own source and in time", () => {
  const first = split(deployed("first", "one", 1_700_000_000), "node_modules");
  const second = split(deployed("second", "two", 1_800_000_000), "node_modules");
  expect(entries(second)).toEqual(entries(first));
  // Every entry carries the one time, the folders above the packages included.
  for (const entry of entries(first)) expect(entry).toMatch(/^\S* \d+ 0 /u);
  // The third-party package is there and found; our own packages and pnpm's records are not.
  const modules = join(first, "app/node_modules");
  expect(readFileSync(join(modules, "ws/index.js"), "utf8")).toBe("ws");
  expect(readdirSync(modules).sort()).toEqual([".pnpm", "ws"]);
  expect(readdirSync(join(modules, ".pnpm")).sort()).toEqual(["node_modules", "ws@8.0.0"]);
  // What stays behind is the app.
  expect(readdirSync(join(work, "first")).sort()).toEqual(["dist", "package.json"]);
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
      /find \/layer -exec touch -h -d @0 \{\} \+|sh split-modules\.sh \S+ \S+ \/layer$/mu,
    );
  }
});
