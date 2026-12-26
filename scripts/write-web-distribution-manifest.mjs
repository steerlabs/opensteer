import { createHash } from "node:crypto";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import { brotliCompress, constants } from "node:zlib";
import path from "node:path";
import { fileURLToPath } from "node:url";

const compress = promisify(brotliCompress);

export async function writeWebDistributionManifest({
  buildId,
  directory,
  hostVersion,
  brotli = false,
}) {
  const resolvedDirectory = path.resolve(directory);
  const files = [];
  const paths = await distributionFiles(resolvedDirectory);
  // Only the Linux Home ships these. Desktop loads the original files locally. Record both
  // representations in the same manifest so the Host verifies both before serving either.
  if (brotli) {
    const assets = paths.filter((file) => /^assets\/.*-[\w-]{8,}\.(?:js|css)$/u.test(file));
    for (let index = 0; index < assets.length; index += 4) {
      await Promise.all(
        assets.slice(index, index + 4).map(async (file) => {
          const target = path.join(resolvedDirectory, file);
          const bytes = await readFile(target);
          if (bytes.length < 1024) return;
          const encoded = await compress(bytes, {
            params: { [constants.BROTLI_PARAM_QUALITY]: 11 },
          });
          if (encoded.length >= bytes.length) return;
          await writeFile(target + ".br", encoded, { flag: "wx" });
          paths.push(file + ".br");
        }),
      );
    }
    paths.sort();
  }
  for (const relativePath of paths) {
    if (relativePath === "opensteer-web.json") continue;
    const bytes = await readFile(path.join(resolvedDirectory, ...relativePath.split("/")));
    files.push({
      path: relativePath,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    });
  }
  if (!files.some((file) => file.path === "index.html")) {
    throw new Error("Web distribution does not contain index.html");
  }
  const embedsBuildIdentity = await Promise.all(
    files
      .filter((file) => file.path.endsWith(".js"))
      .map(async (file) =>
        (await readFile(path.join(resolvedDirectory, ...file.path.split("/")))).includes(
          Buffer.from(buildId),
        ),
      ),
  );
  if (!embedsBuildIdentity.some(Boolean)) {
    throw new Error("Web distribution does not embed its expected build identity");
  }
  await writeFile(
    path.join(resolvedDirectory, "opensteer-web.json"),
    `${JSON.stringify({ buildId, files, hostVersion, schemaVersion: 1 })}\n`,
    { mode: 0o444 },
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    console.log(
      "Usage: node scripts/write-web-distribution-manifest.mjs DIRECTORY HOST_VERSION [--brotli]\nWrites the distribution manifest for a built web bundle.",
    );
    process.exit(0);
  }
  const [directory, hostVersion, option] = process.argv.slice(2);
  if (!directory || !hostVersion) {
    throw new Error("Usage: write-web-distribution-manifest.mjs <directory> <host-version>");
  }
  const { personalWebBuildId } = await import("../packages/protocol/src/common.ts");
  await writeWebDistributionManifest({
    buildId: personalWebBuildId,
    directory,
    hostVersion,
    brotli: option === "--brotli",
  });
}

async function distributionFiles(root, relativeDirectory = "") {
  const entries = await readdir(path.join(root, relativeDirectory), { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const relativePath = path.posix.join(relativeDirectory, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await distributionFiles(root, relativePath)));
    } else if (entry.isFile()) {
      files.push(relativePath);
    } else {
      throw new Error(`Web distribution contains a non-file entry: ${relativePath}`);
    }
  }
  return files.sort();
}
