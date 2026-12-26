import { execFileSync } from "node:child_process";
import { join, resolve } from "node:path";
import { personalWebBuildId } from "@opensteer/protocol";
import { writeWebDistributionManifest } from "../../../../scripts/write-web-distribution-manifest.mjs";

/** Build the production app and the manifest the test Home verifies before serving it. */
export async function buildTestWeb(directory: string) {
  const repositoryRoot = resolve(import.meta.dirname, "../../../..");
  const expectedHostVersion = "0.0.0-host-e2e";
  execFileSync(
    "pnpm",
    [
      "--filter",
      "@opensteer/web",
      "exec",
      "vite",
      "build",
      // Vite refuses a second build of one project at a time. Test files that run side by side each
      // build into a directory of their own.
      "--bypass-lock",
      "--outDir",
      directory,
      "--emptyOutDir",
    ],
    { cwd: repositoryRoot, stdio: "pipe", timeout: 240_000 },
  );
  await writeWebDistributionManifest({
    buildId: personalWebBuildId,
    directory,
    hostVersion: expectedHostVersion,
  });
  return { directory, expectedHostVersion, manifestPath: join(directory, "opensteer-web.json") };
}
