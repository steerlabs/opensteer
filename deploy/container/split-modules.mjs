#!/usr/bin/env node
// node split-modules.mjs APP MODULES LAYER, in the workspace's root: moves a deployed app's third-party
// packages (its node_modules, MODULES inside APP) to LAYER/app/MODULES, one layer its image copies to /
// before the app. A Home downloads a layer again when a single byte of it differs, so this one leaves
// out this workspace's own packages, which the app's bundle has, and pnpm's records of the install, and
// has one fixed time on every entry. That includes the folders above: COPY into a folder an image
// already has would write it again with the time of the build.
import {
  existsSync,
  globSync,
  lutimesSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  unlinkSync,
} from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { parse } from "yaml";

const [app, modules, layer] = process.argv.slice(2);
if (!app || !modules || !layer) throw new Error("usage: split-modules.mjs APP MODULES LAYER");
const root = join(layer, "app", modules);
mkdirSync(dirname(root), { recursive: true });
renameSync(join(app, modules), root);

const workspace = parse(readFileSync("pnpm-workspace.yaml", "utf8"));
const ours = globSync(workspace.packages.map((folder) => `${folder}/package.json`)).map((file) => ({
  folder: dirname(file).split(sep).join("/"),
  name: JSON.parse(readFileSync(file, "utf8")).name,
}));
const names = new Set(ours.map(({ name }) => name));

for (const record of [".modules.yaml", ".pnpm-workspace-state-v1.json", ".pnpm/lock.yaml"])
  rmSync(join(root, record), { force: true });
// pnpm stores a deployed workspace package as NAME@file+FOLDER, "+" for "/", then "_" and its peers.
const stored = ours.map(({ folder, name }) => `${name}@file+${folder}`.replaceAll("/", "+"));
const store = join(root, ".pnpm");
for (const entry of existsSync(store) ? readdirSync(store) : [])
  if (stored.some((own) => entry === own || entry.startsWith(`${own}_`)))
    rmSync(join(store, entry), { recursive: true });

// Whether a link leads to something in the image: the build's own folders are not in it.
const leads = (path) =>
  resolve(dirname(path), readlinkSync(path)).startsWith(resolve(layer) + sep) && existsSync(path);
// Never into a link, which Node's own recursive listing follows: packages link to each other in circles.
const settle = (folder) => {
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) settle(path);
    else if (entry.isSymbolicLink() && !leads(path)) {
      // What led to one of ours goes with it. Any other such link is a package this app misses.
      const name = path.slice(path.lastIndexOf(`node_modules${sep}`) + 13).replaceAll(sep, "/");
      if (!names.has(name))
        throw new Error(`${path} leads nowhere, and ${name} is no package of this workspace.`);
      unlinkSync(path);
    } else lutimesSync(path, 0, 0);
  }
  lutimesSync(folder, 0, 0);
};
settle(layer);
