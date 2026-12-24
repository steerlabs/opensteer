/**
 * Build `opensteer-plugin-app-guard`, which this app asks about the apps it starts for plugins
 * (`src/plugin-apps/guard.ts`), and sign it. Without a signing input it trusts development builds of
 * those apps instead, and its ad-hoc signature is what no release accepts
 * (`mac-program-release.cjs`).
 */
import { execFileSync } from "node:child_process";
import { copyFile, mkdir, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { arch, platform } from "node:os";
import path from "node:path";
import { setFileMode } from "@opensteer/shared/privateFiles";
import { buildSwiftProducts } from "./build-swift-products.js";

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  process.stdout.write(
    "Usage: pnpm --filter @opensteer/desktop build:plugin-app-guard [--help]\n\n" +
      "Builds the plugin app guard into apps/desktop/generated-native/darwin-<arch>/.\n" +
      "Only a Mac has it: any other target is left alone.\n",
  );
  process.exit(0);
}
// Another system's desktop has no such apps.
if ((process.env.OPENSTEER_DESKTOP_TARGET_OS ?? platform()) !== "darwin") process.exit(0);

const require = createRequire(import.meta.url);
const { personalRuntimeSigningOptions, readSigningMode, signingKeychainArguments } =
  require("./signing-input.cjs") as typeof import("./signing-input.cjs");
const desktop = path.resolve(import.meta.dirname, "..");
const target = process.env.OPENSTEER_DESKTOP_TARGET_ARCH ?? (arch() === "x64" ? "amd64" : "arm64");
const mode = readSigningMode();
const development = mode.mode === "development";
const identity = mode.mode === "signed" ? mode.signing.identity : "-";
const products = buildSwiftProducts(
  path.join(desktop, "native", "plugin-app-guard"),
  ["PluginAppGuard"],
  [target === "amd64" ? "x86_64" : "arm64"],
  development ? "debug" : "release",
  development ? ["-Xswiftc", "-DOPENSTEER_DEV_TRUST"] : [],
);
const directory = path.join(desktop, "generated-native", `darwin-${target}`);
const output = path.join(directory, "opensteer-plugin-app-guard");
await mkdir(directory, { mode: 0o700, recursive: true });
await rm(output, { force: true });
await copyFile(path.join(products, "PluginAppGuard"), output);
await setFileMode(output, 0o755);
execFileSync(
  "/usr/bin/codesign",
  [
    "--force",
    ...signingKeychainArguments(),
    "--sign",
    identity,
    ...personalRuntimeSigningOptions(identity),
    "--identifier",
    "com.opensteer.plugin-app-guard",
    output,
  ],
  { stdio: "inherit" },
);
await setFileMode(output, 0o555);
process.stdout.write(`${output}\n`);
