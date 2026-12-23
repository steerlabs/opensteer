const { execFileSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } = require("node:fs");
const { dirname, join, resolve } = require("node:path");
const {
  developerIdRequirement,
  requirementOption,
  readSigningMode,
  signingKeychainArguments,
} = require("./signing-input.cjs");

const appId = "com.opensteer.opensteer";
function exitPlist(team) {
  const requirement = developerIdRequirement(team, appId);
  return `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>Label</key><string>com.opensteer.home-exit</string>
<key>BundleProgram</key><string>Contents/Library/HelperTools/opensteer-home-exit</string>
<key>ProgramArguments</key><array>
<string>Contents/Library/HelperTools/opensteer-home-exit</string><string>daemon</string>
<string>--socket</string><string>/var/run/opensteer/home-exit.sock</string>
<string>--state-dir</string><string>/var/db/opensteer-home-exit</string>
<string>--peer-requirement</string><string>${requirement}</string>
</array>
<key>AssociatedBundleIdentifiers</key><array><string>${appId}</string></array>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
<key>ProcessType</key><string>Background</string>
</dict></plist>
`;
}
function reviewedBytes(source, digest) {
  if (!source || !lstatSync(source).isFile()) throw Error("Expected a reviewed helper file");
  const bytes = readFileSync(source);
  if (!bytes.length || createHash("sha256").update(bytes).digest("hex") !== digest)
    throw Error("Home exit digest mismatch");
  return bytes;
}
function targetArchitectures(architecture) {
  if (architecture === undefined || architecture === "universal") return ["arm64", "x86_64"];
  const parts = String(architecture).trim().split(/\s+/u).filter(Boolean);
  const mapped = parts.map((part) => (part === "amd64" ? "x86_64" : part));
  if (
    mapped.length === 0 ||
    mapped.length > 2 ||
    new Set(mapped).size !== mapped.length ||
    mapped.some((part) => part !== "arm64" && part !== "x86_64")
  ) {
    throw Error(`Unsupported home exit architecture: ${architecture}`);
  }
  return mapped.sort();
}
function homeExitRelease(contents, stage, release, options = {}) {
  const source = process.env.OPENSTEER_HOME_EXIT_BINARY_SOURCE;
  const digest = process.env.OPENSTEER_HOME_EXIT_BINARY_SHA256;
  const daemon = join(contents, "Library/HelperTools/opensteer-home-exit");
  const plist = join(contents, "Library/LaunchDaemons/com.opensteer.home-exit.plist");
  const bridge = join(contents, "Resources/home-exit/service.node");
  if (!source && !digest && ![daemon, plist, bridge].some((p) => existsSync(p))) return;
  const mode = readSigningMode();
  if (!release || !source || mode.mode !== "signed")
    throw Error("Home exit requires a signed release");
  const arches = targetArchitectures(options.architecture);
  const expectedArches = arches.join(" ");
  const run = options.run ?? execFileSync;
  const { identity, teamId } = mode.signing;
  const programs = [
    [daemon, "com.opensteer.home-exit"],
    [bridge, "com.opensteer.home-exit.service"],
  ];
  if (stage) {
    const bytes = reviewedBytes(source, digest);
    for (const file of [daemon, plist, bridge]) mkdirSync(dirname(file), { recursive: true });
    writeFileSync(daemon, bytes, { flag: "wx", mode: 0o755 });
    writeFileSync(plist, exitPlist(teamId), { flag: "wx" });
    run("/usr/bin/xcrun", [
      "clang",
      "-bundle",
      "-undefined",
      "dynamic_lookup",
      "-fobjc-arc",
      "-mmacosx-version-min=13.0",
      ...arches.flatMap((arch) => ["-arch", arch]),
      "-framework",
      "Foundation",
      "-framework",
      "ServiceManagement",
      "-I",
      resolve(dirname(process.execPath), "../include/node"),
      join(__dirname, "home-exit-service.m"),
      "-o",
      bridge,
    ]);
    for (const [program, id] of programs)
      run("/usr/bin/codesign", [
        "--force",
        "--sign",
        identity,
        ...signingKeychainArguments(),
        "--options",
        "runtime",
        "--timestamp",
        "--identifier",
        id,
        program,
      ]);
  }
  if (readFileSync(plist, "utf8") !== exitPlist(teamId))
    throw Error("Unexpected home exit service");
  for (const [program, id] of programs) {
    run("/usr/bin/codesign", [
      "--verify",
      "--strict",
      requirementOption(developerIdRequirement(teamId, id)),
      program,
    ]);
    const actualArches = String(run("/usr/bin/lipo", ["-archs", program], { encoding: "utf8" }))
      .trim()
      .split(/\s+/u)
      .filter(Boolean)
      .sort()
      .join(" ");
    if (actualArches !== expectedArches) {
      throw Error(
        `Home exit program architecture ${actualArches || "none"} does not match ${expectedArches}`,
      );
    }
  }
}
module.exports = { homeExitRelease, exitPlist, reviewedBytes, targetArchitectures };
