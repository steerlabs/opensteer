import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** Whether a Mac plugin is its own released app, served by the catalog: no development build is. */
const released = ({ entry, document }) => {
  const launch = document.server?.launch;
  return (
    !launch ||
    (launch.bundleId === `com.opensteer.plugin.${entry.id}` &&
      launch.url === `https://catalog.opensteer.com/blobs/${launch.sha256}.zip`)
  );
};

/**
 * Why a Host built from these files may not be released: it would give every Home a Mac plugin
 * whose app was never built or is not the released one, which also stops a Home's upgrade, or
 * refuse the catalog because it knows no key that signs it.
 */
export function unreleasablePlugins(lock, keys) {
  const names = (plugins) => plugins.map(({ entry }) => entry.id).join(", ");
  const unbuilt = lock.plugins.filter(({ fixture }) => fixture);
  const unreleased = lock.plugins.filter((plugin) => !released(plugin));
  return [
    ...(unbuilt.length
      ? [
          `plugins/defaults.lock.json names no real app for ${names(unbuilt)}: run pnpm plugins:lock --artifacts <dir>`,
        ]
      : []),
    ...(unreleased.length
      ? [
          `plugins/defaults.lock.json does not name the released app of ${names(unreleased)}: run pnpm plugins:lock --artifacts with the Mac plugins workflow's artifact`,
        ]
      : []),
    ...(keys.length
      ? []
      : ["plugins/catalog-keys.json is empty: run pnpm catalog:key and commit the public key"]),
  ];
}

// Through a link too: a gate that ends without looking would let the release pass.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--help")) {
    console.log(
      "Usage: node .github/scripts/release-plugins.mjs\nFails when the plugins or catalog keys a Host build carries are not ready to release.",
    );
    process.exit(0);
  }
  const read = (file) =>
    JSON.parse(readFileSync(new URL(`../../plugins/${file}`, import.meta.url), "utf8"));
  const problems = unreleasablePlugins(read("defaults.lock.json"), read("catalog-keys.json"));
  for (const problem of problems) console.error(problem);
  if (problems.length) process.exitCode = 1;
}
