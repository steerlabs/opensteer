import { spawn } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { arch as hostArchitecture, platform as hostPlatform } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setFileMode } from "@opensteer/shared/privateFiles";

const usage = `Usage: pnpm --filter @opensteer/desktop build:chrome-native-host [--help]

Builds the macOS opensteer-chrome-native-host binary from apps/desktop/chrome-native-host
into apps/desktop/generated-native/darwin-<arch>/ (unsigned in development; signed as part
of the macOS app bundle when packaged).
`;

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  process.stdout.write(usage);
  process.exit(0);
}

const desktopDirectory = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const sourceDirectory = path.join(desktopDirectory, "chrome-native-host");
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
const output = path.join(outputDirectory, "opensteer-chrome-native-host");

if (operatingSystem !== "darwin") {
  process.stdout.write("Chrome native messaging host is macOS-only; skipped.\n");
} else {
  await mkdir(outputDirectory, { mode: 0o700, recursive: true });
  await runGo([
    "build",
    "-trimpath",
    "-buildvcs=false",
    `-ldflags=-s -w -buildid=opensteer-chrome-native-host-v1-darwin-${architecture} -B gobuildid`,
    "-o",
    output,
    ".",
  ]);
  await setFileMode(output, 0o555);
  process.stdout.write(`${output}\n`);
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
      throw new Error(`Unsupported chrome-native-host operating system: ${value}`);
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
      throw new Error(`Unsupported chrome-native-host architecture: ${value}`);
  }
}

async function runGo(arguments_: readonly string[]): Promise<void> {
  const targetArch = architecture === "amd64" ? "x86_64" : "arm64";
  const minOS = "13.0";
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
          new Error(
            `Go chrome-native-host build failed (${signal ?? `exit ${code ?? "unknown"}`}).`,
          ),
        );
      }
    });
  });
}
