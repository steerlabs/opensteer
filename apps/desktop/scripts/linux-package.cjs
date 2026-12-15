const { execFileSync } = require("node:child_process");
const {
  chmodSync,
  existsSync,
  lstatSync,
  openSync,
  readSync,
  closeSync,
  readdirSync,
} = require("node:fs");
const { join, resolve } = require("node:path");

/**
 * The Linux half of `after-pack.cjs`: the unpacked app's permissions, the glibc it needs, and
 * the `.deb` that says it is one. Both Linux targets are built from the same unpacked directory,
 * concurrently, so nothing here writes a file into it that only one of them may carry.
 */

/** Release jobs build on Ubuntu 24.04: no packaged binary may need a newer glibc than it has. */
const glibcBuildCeiling = "2.39";

/** The `.deb`'s own marker, installed beside its resources: electron-updater reads it there. */
const debPackageTypeMarker = resolve(__dirname, "..", "build", "linux", "package-type");

function compareVersions(left, right) {
  const a = left.split(".").map(Number);
  const b = right.split(".").map(Number);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

/** The newest non-weak glibc version one `readelf --version-info` output requires. */
function parseGlibcNeeds(output) {
  let inNeeds = false;
  let minimum;
  for (const line of output.split("\n")) {
    if (line.startsWith("Version ")) inNeeds = line.startsWith("Version needs section ");
    if (!inNeeds) continue;
    const name = /\bName:\s+(GLIBC_\S+)/u.exec(line)?.[1];
    // The loader only warns when a WEAK version is missing, so it does not raise the floor.
    if (!name || /\bFlags:[^:]*\bWEAK\b/u.test(line)) continue;
    // DT_RELR's named ABI requirement arrived in glibc 2.36.
    const version =
      name === "GLIBC_ABI_DT_RELR" ? "2.36" : /^GLIBC_(\d+(?:\.\d+)+)$/u.exec(name)?.[1];
    if (!version) throw new Error(`Unhandled glibc requirement: ${name}`);
    if (!minimum || compareVersions(version, minimum) > 0) minimum = version;
  }
  return minimum;
}

function isElf(file) {
  const descriptor = openSync(file, "r");
  try {
    const magic = Buffer.alloc(4);
    return readSync(descriptor, magic, 0, 4, 0) === 4 && magic.equals(Buffer.from("\x7fELF"));
  } finally {
    closeSync(descriptor);
  }
}

/** The glibc floor of every ELF file under the unpacked app, refusing one past the ceiling. */
function scanGlibcFloor(directory, readVersionInfo = readElfVersionInfo) {
  let minimum;
  let elfCount = 0;
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const file = join(current, entry.name);
      if (entry.isDirectory()) {
        walk(file);
        continue;
      }
      if (!entry.isFile() || !isElf(file)) continue;
      elfCount += 1;
      const required = parseGlibcNeeds(readVersionInfo(file));
      if (!required) continue;
      if (compareVersions(required, glibcBuildCeiling) > 0)
        throw new Error(
          `${file} requires GLIBC_${required}, past the build ceiling ${glibcBuildCeiling}.`,
        );
      if (!minimum || compareVersions(required, minimum) > 0) minimum = required;
    }
  };
  walk(directory);
  if (elfCount === 0 || !minimum) throw new Error(`No glibc requirement found in ${directory}.`);
  return minimum;
}

function readElfVersionInfo(file) {
  // readelf reads either release architecture without executing the file.
  return execFileSync("readelf", ["--wide", "--version-info", file], {
    encoding: "utf8",
    env: { ...process.env, LC_ALL: "C" },
    maxBuffer: 16 * 1024 * 1024,
  });
}

/**
 * Electron's Linux archives can carry group- and world-writable files, and electron-builder
 * copies those modes into both packages. Walked by hand: a recursive readdir follows directory
 * links out of the app.
 */
function removeSharedWriteAccess(path) {
  const metadata = lstatSync(path);
  if (metadata.isSymbolicLink()) return;
  if (metadata.mode & 0o022) chmodSync(path, metadata.mode & 0o7755);
  if (!metadata.isDirectory()) return;
  for (const name of readdirSync(path)) removeSharedWriteAccess(join(path, name));
}

/**
 * Finish the unpacked Linux app: no shared write access, and a `.deb` target that depends on
 * the glibc its binaries need and installs the marker that makes it update as a `.deb`. The
 * AppImage carries no marker, so electron-updater treats it as the AppImage it is.
 */
function finishLinuxPackage(context, readVersionInfo) {
  const resources = join(context.appOutDir, "resources");
  if (existsSync(join(resources, "package-type")))
    throw new Error("The unpacked Linux app must not claim a package type.");
  removeSharedWriteAccess(context.appOutDir);
  const deb = (context.targets ?? []).filter((target) => target.name === "deb");
  if (deb.length === 0) return;
  const floor = scanGlibcFloor(context.appOutDir, readVersionInfo);
  const installed = `/opt/${context.packager.appInfo.sanitizedProductName}/resources/package-type`;
  for (const target of deb) {
    const options = target.options;
    if (!options || !Array.isArray(options.depends))
      throw new Error("The Linux deb target must declare its dependencies.");
    // Targets are shared across architectures: replace what an earlier one added.
    options.depends = [
      ...options.depends.filter((dependency) => !dependency.startsWith("libc6 ")),
      `libc6 (>= ${floor})`,
    ];
    const mapping = `${debPackageTypeMarker}=${installed}`;
    options.fpm = [...(options.fpm ?? []).filter((argument) => argument !== mapping), mapping];
  }
}

module.exports = {
  finishLinuxPackage,
  parseGlibcNeeds,
  removeSharedWriteAccess,
  scanGlibcFloor,
};
