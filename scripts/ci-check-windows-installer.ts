import { realpathSync } from "node:fs";
import { lstat, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { z } from "zod";
import {
  extractWindowsInstallerPayload,
  verifyWindowsAppArchive,
  verifyWindowsUpdateFiles,
} from "./desktop-public-release.js";
import { WINDOWS_BLOCKMAP_NAME, WINDOWS_INSTALLER_NAME } from "./release-platforms.cjs";

const usage = `Usage: pnpm exec tsx scripts/ci-check-windows-installer.ts --channel beta|stable --build-inputs PATH --installer PATH --feed PATH [--blockmap PATH]

Verify an unsigned Windows NSIS installer built for PR packaging proof:
  - Extracts $PLUGINSDIR/app-64.7z via 7-Zip and verifies Opensteer.exe and app.asar metadata.
  - Verifies app-update.yml is absent (dev packages must never ship production update feeds).
  - Recomputes the installer blockmap and verifies the update feed (SHA-512 and size).
  - Never writes windows.json or any release evidence.
`;

const buildInputsSchema = z.object({
  version: z.string().regex(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u),
  sourceRevision: z.string().regex(/^[a-f0-9]{40}$/u),
  unsigned: z.literal(true),
});

export async function main(args = process.argv.slice(2)): Promise<void> {
  if (args.length === 0 || args.includes("--help") || args.includes("-h")) {
    process.stdout.write(usage);
    return;
  }
  const { values } = parseArgs({
    args,
    options: {
      channel: { type: "string" },
      "build-inputs": { type: "string" },
      installer: { type: "string" },
      feed: { type: "string" },
      blockmap: { type: "string" },
    },
  });
  const channel = z.enum(["beta", "stable"]).parse(values.channel);
  const buildInputsPath = path.resolve(z.string().min(1).parse(values["build-inputs"]));
  const installer = path.resolve(z.string().min(1).parse(values.installer));
  const feed = path.resolve(z.string().min(1).parse(values.feed));
  const blockmap = values.blockmap ? path.resolve(values.blockmap) : undefined;
  if (path.basename(installer) !== WINDOWS_INSTALLER_NAME)
    throw new Error(`Expected installer named ${WINDOWS_INSTALLER_NAME}, got ${installer}`);

  const buildInputs = buildInputsSchema.parse(JSON.parse(await readFile(buildInputsPath, "utf8")));
  const temp = realpathSync.native(
    await mkdtemp(path.join(tmpdir(), "opensteer-ci-windows-installer-")),
  );
  try {
    const { resources, orderedPrograms } = await extractWindowsInstallerPayload({
      installer,
      temp,
    });
    const appUpdate = await lstat(path.join(resources, "app-update.yml")).catch(() => undefined);
    if (appUpdate)
      throw new Error("Unsigned development installer must not contain resources/app-update.yml");
    await verifyWindowsAppArchive({
      resources,
      channel,
      version: buildInputs.version,
      sourceSha: buildInputs.sourceRevision,
    });
    const { size } = await verifyWindowsUpdateFiles({
      installer,
      feed,
      ...(blockmap ? { blockmap } : {}),
      blockmapOut: path.join(temp, WINDOWS_BLOCKMAP_NAME),
      channel,
      version: buildInputs.version,
    });
    process.stdout.write(
      `Verified unsigned Windows installer (${orderedPrograms.length} PE files, ${size} bytes, version ${buildInputs.version}, source ${buildInputs.sourceRevision}).\n`,
    );
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
