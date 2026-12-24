const { createHash } = require("node:crypto");
const childProcess = require("node:child_process");
const { lstatSync, readFileSync, realpathSync } = require("node:fs");
const { join } = require("node:path");
const { isDeepStrictEqual } = require("node:util");
const { developerIdRequirement, requirementOption } = require("./signing-input.cjs");

const iphoneBridge = {
  identifier: "com.opensteer.iphone-bridge",
  label: "iPhone bridge",
  name: "opensteer-iphone-bridge",
  pins: { protocolVersion: 1 },
};
/** Its build signs it only when it was made to trust released apps alone. */
const pluginAppGuard = {
  identifier: "com.opensteer.plugin-app-guard",
  label: "Plugin app guard",
  name: "opensteer-plugin-app-guard",
  pins: {},
};

/**
 * One program sealed in the Mac app with the signature its own build gave it: exactly the bytes its
 * `release.json` pins, and in a release Opensteer's.
 */
function verifyMacProgram(program, directory, { architecture, release, teamId }) {
  const { identifier, label } = program;
  const read = (file, executable = false) => {
    const stat = lstatSync(file);
    if (
      !stat.isFile() ||
      stat.isSymbolicLink() ||
      realpathSync(file) !== file ||
      (executable && ((stat.mode & 0o111) === 0 || stat.size > 128 * 1024 * 1024))
    )
      throw new Error(`${label} resource must be a regular file.`);
    return readFileSync(file);
  };
  const binary = join(directory, program.name);
  const bytes = read(binary, true);
  const manifest = JSON.parse(read(join(directory, "release.json")).toString("utf8"));
  const pinned = {
    ...program.pins,
    architecture,
    binarySha256: createHash("sha256").update(bytes).digest("hex"),
    operatingSystem: "darwin",
    schemaVersion: 1,
  };
  if (
    !["arm64", "amd64"].includes(architecture) ||
    !isDeepStrictEqual(manifest, pinned) ||
    bytes.length < 32 ||
    bytes.readUInt32LE(0) !== 0xfeedfacf ||
    bytes.readUInt32LE(4) !== (architecture === "arm64" ? 0x0100000c : 0x01000007)
  )
    throw new Error(`${label} release manifest, digest or architecture is invalid.`);
  if (release) {
    if (!/^[A-Z0-9]{10}$/u.test(teamId ?? ""))
      throw new Error(`${label} requires a release Team ID.`);
    const run = (file, args, input) =>
      childProcess.execFileSync(file, args, {
        encoding: "utf8",
        stdio: ["pipe", "pipe", "pipe"],
        timeout: 10000,
        maxBuffer: 65536,
        input,
      });
    run("/usr/bin/codesign", [
      "--verify",
      "--strict",
      requirementOption(developerIdRequirement(teamId, identifier)),
      binary,
    ]);
    // codesign descriptions are emitted on stderr, even on success.
    const detail = childProcess.spawnSync("/usr/bin/codesign", ["-dv", "--verbose=4", binary], {
      encoding: "utf8",
      timeout: 10000,
      maxBuffer: 65536,
    });
    if (detail.error) throw detail.error;
    const description = `${detail.stdout ?? ""}${detail.stderr ?? ""}`;
    if (
      detail.status !== 0 ||
      !description.split(/\r?\n/u).includes(`Identifier=${identifier}`) ||
      !description.split(/\r?\n/u).includes(`TeamIdentifier=${teamId}`) ||
      !/^Authority=Developer ID Application:/mu.test(description) ||
      !/^CodeDirectory .* flags=.*\(runtime\)/mu.test(description) ||
      !/^Timestamp=.+/mu.test(description)
    )
      throw new Error(`${label} must carry its Developer ID, hardened runtime and timestamp.`);
    const xml = run("/usr/bin/codesign", ["-d", "--entitlements", "-", "--xml", binary]).trim();
    if (
      xml &&
      Object.keys(JSON.parse(run("/usr/bin/plutil", ["-convert", "json", "-o", "-", "-"], xml)))
        .length
    )
      throw new Error(`${label} must carry no entitlements.`);
  }
  return manifest;
}
function verifyIphoneBridgeRelease(directory, options) {
  return verifyMacProgram(iphoneBridge, directory, options);
}
function verifyPluginAppGuardRelease(directory, options) {
  return verifyMacProgram(pluginAppGuard, directory, options);
}
// Names alone: Node finds what an ES module may import from here by reading this, not running it.
module.exports = { verifyIphoneBridgeRelease, verifyPluginAppGuardRelease };
