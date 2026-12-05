import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { assertRegularFile } from "@opensteer/shared/privateFiles";
import { spawn } from "node:child_process";
import { setFileMode } from "@opensteer/shared/privateFiles";
import { mkdir } from "node:fs/promises";
import { arch as hostArchitecture, platform as hostPlatform } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const usage = `Usage: pnpm --filter @opensteer/desktop build:iphone-bridge [--help]

Builds the macOS opensteer-iphone-bridge binary from apps/desktop/iphone-bridge into
apps/desktop/generated-native/darwin-<arch>/ (unsigned in development; packaged desktop
refuses a bridge without its release.json digest and Developer ID signature).
Never discovers or contacts a physical iPhone.

Synthetic tests (no phone required):
  go -C apps/desktop/iphone-bridge test ./...
  go -C apps/desktop/iphone-bridge/third_party/go-ios test ./...
  pnpm --filter @opensteer/runner build:native-fs:test
  pnpm exec vitest run apps/desktop/iphone-bridge/ipc.test.ts apps/desktop/src/iphone apps/runner/src/computer-apps/iphone-screen-driver.test.ts

Diagnostics: desktop writes scrubbed bridge stderr to logs/iphone-bridge.log in its data dir.
`;

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  process.stdout.write(usage);
  process.exit(0);
}

const desktopDirectory = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const sourceDirectory = path.join(desktopDirectory, "iphone-bridge");
const operatingSystem = normalizedOperatingSystem(
  process.env.OPENSTEER_DESKTOP_TARGET_OS ?? process.env.GOOS ?? hostPlatform(),
);
const architecture = normalizedArchitecture(
  process.env.OPENSTEER_DESKTOP_TARGET_ARCH ?? process.env.GOARCH ?? hostArchitecture(),
);
const outputDirectory = path.join(
  desktopDirectory,
  "generated-native",
  `${operatingSystem}-${architecture}`,
);
const output = path.join(
  outputDirectory,
  operatingSystem === "windows" ? "opensteer-iphone-bridge.exe" : "opensteer-iphone-bridge",
);

if (operatingSystem !== "darwin") {
  process.stdout.write("iPhone bridge is macOS-only; skipped.\n");
} else {
  const reviewedSource = process.env.OPENSTEER_IPHONE_BRIDGE_BINARY_SOURCE;
  // Explicit reviewed inputs are immutable in contributor builds too; lifecycle
  // hooks must not rebuild the producer’s bytes after their digest was pinned.
  if (process.env.OPENSTEER_DESKTOP_RELEASE === "1" || reviewedSource !== undefined) {
    if (!reviewedSource || !process.env.OPENSTEER_IPHONE_BRIDGE_BINARY_SHA256)
      throw new Error("Release requires a reviewed iPhone bridge input");
    await assertRegularFile(reviewedSource, "Reviewed iPhone bridge input");
    if (
      createHash("sha256")
        .update(await readFile(reviewedSource))
        .digest("hex") !== process.env.OPENSTEER_IPHONE_BRIDGE_BINARY_SHA256
    )
      throw new Error("Reviewed iPhone bridge input digest differs");
    process.stdout.write(`${reviewedSource} (reviewed release input)\n`);
  } else {
    await mkdir(outputDirectory, { mode: 0o700, recursive: true });
    await runGo([
      "build",
      "-trimpath",
      "-buildvcs=false",
      `-ldflags=-s -w -buildid=opensteer-iphone-bridge-v1-darwin-${architecture} -B gobuildid`,
      "-o",
      output,
      ".",
    ]);
    await setFileMode(output, 0o555);
    process.stdout.write(`${output}\n`);
  }
}

function normalizedOperatingSystem(value: string): "darwin" | "linux" | "windows" {
  switch (value.trim().toLowerCase()) {
    case "darwin":
      return "darwin";
    case "linux":
      return "linux";
    case "win32":
    case "windows":
      return "windows";
    default:
      throw new Error(`Unsupported iphone-bridge operating system: ${value}`);
  }
}

function normalizedArchitecture(value: string): "amd64" | "arm64" {
  switch (value.trim().toLowerCase()) {
    case "amd64":
    case "x64":
    case "x86_64":
      return "amd64";
    case "aarch64":
    case "arm64":
      return "arm64";
    default:
      throw new Error(`Unsupported iphone-bridge architecture: ${value}`);
  }
}

async function runGo(arguments_: readonly string[]): Promise<void> {
  const targetArch = architecture === "amd64" ? "x86_64" : "arm64";
  const minOS = "14.0";
  await new Promise<void>((resolvePromise, rejectPromise) => {
    const child = spawn("go", [...arguments_], {
      cwd: sourceDirectory,
      env: {
        ...process.env,
        CGO_ENABLED: "1",
        MACOSX_DEPLOYMENT_TARGET: minOS,
        CGO_CFLAGS: `-O2 -g -arch ${targetArch} -mmacosx-version-min=${minOS}`,
        CGO_LDFLAGS: `-O2 -g -arch ${targetArch} -mmacosx-version-min=${minOS}`,
        GOFLAGS: "-mod=readonly",
        GOARCH: architecture,
        GOOS: operatingSystem,
      },
      shell: false,
      stdio: "inherit",
      windowsHide: true,
    });
    child.once("error", rejectPromise);
    child.once("exit", (code, signal) => {
      if (code === 0) resolvePromise();
      else {
        rejectPromise(
          new Error(`Go iphone-bridge build failed (${signal ?? `exit ${code ?? "unknown"}`}).`),
        );
      }
    });
  });
}
