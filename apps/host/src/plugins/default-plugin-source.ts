import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

export interface DefaultPluginFile {
  readonly path: string;
  readonly content: string;
}

/** Each default plugin's source files, by folder name under `apps/host/default-plugins`. */
export type DefaultPluginSources = Readonly<Record<string, readonly DefaultPluginFile[]>>;

/** Every Host bundle defines this through `hostBuildPlugins`. */
declare const __OPENSTEER_DEFAULT_PLUGIN_SOURCES__: DefaultPluginSources | undefined;

const root = fileURLToPath(new URL("../../default-plugins/", import.meta.url));

/** A plugin folder's files, by `/`-separated path, in a stable order and without dotfiles. */
function readPluginFiles(folder: string): DefaultPluginFile[] {
  return readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && !entry.name.startsWith("."))
    .map((entry) => relative(folder, join(entry.parentPath, entry.name)).split(sep).join("/"))
    .toSorted()
    .map((path) => ({
      path,
      content: readFileSync(join(folder, path), "utf8"),
    }));
}

/** The default plugins as the checkout has them: what source runs read and each build embeds. */
export function readDefaultPluginSources(): DefaultPluginSources {
  return Object.fromEntries(
    readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map(({ name }) => name)
      .toSorted()
      .map((name) => [name, readPluginFiles(join(root, name))]),
  );
}

/**
 * The default plugins' source files. Resolved as the Host loads, so a bundle
 * built without them never starts instead of never seeding them.
 */
export const defaultPluginSources: DefaultPluginSources = (() => {
  if (typeof __OPENSTEER_DEFAULT_PLUGIN_SOURCES__ !== "undefined")
    return __OPENSTEER_DEFAULT_PLUGIN_SOURCES__;
  try {
    return readDefaultPluginSources();
  } catch (cause) {
    throw new Error(
      "This Host carries no default plugin sources: bundle it with hostBuildPlugins (scripts/host-build-options.ts)",
      { cause },
    );
  }
})();
