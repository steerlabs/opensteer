const { lstatSync } = require("node:fs");
const signing = require("./windows-signing.cjs");

// electron-updater replaces the installed app in place, so the installer's name carries no
// version: the update feed, its blockmap and the public download all name this one file.
const windowsInstallerName = "Opensteer-win-x64-setup.exe";

module.exports = async function verifyWindowsInstaller(result) {
  const release = process.env.OPENSTEER_DESKTOP_RELEASE === "1";
  const buildsWindows = [...result.platformToTargets.keys()].some(
    (platform) => platform.name === "windows",
  );
  if (!buildsWindows) return [];
  const artifacts = result.artifactPaths ?? [];
  const installers = artifacts.filter((artifact) => /\.exe$/iu.test(artifact));
  if (!release && installers.length === 0) return [];
  if (installers.length !== 1 || basename(installers[0]) !== windowsInstallerName) {
    throw new Error(
      `Windows ${release ? "release" : "installer build"} must emit exactly one ${release ? "signed " : ""}NSIS installer, ${windowsInstallerName}.`,
    );
  }
  const [installer] = installers;
  // The update downloads only the blocks that changed, against the installer's blockmap.
  const blockmap = `${installer}.blockmap`;
  if (!artifacts.includes(blockmap))
    throw new Error(`Windows release must emit ${windowsInstallerName}.blockmap.`);
  for (const file of [installer, blockmap]) {
    const metadata = lstatSync(file, { throwIfNoEntry: false });
    if (!metadata?.isFile()) throw new Error(`${file} must be a real regular file.`);
  }
  if (!release) return [];
  // An installer any valid certificate signed would not pass the update's publisher check.
  const publisher = process.env.OPENSTEER_WINDOWS_PUBLISHER_NAME?.trim();
  if (!publisher)
    throw new Error("OPENSTEER_WINDOWS_PUBLISHER_NAME is required to verify a Windows release.");
  signing.verifyWindowsSignatures([installer], { expectedPublisher: publisher });
  return [];
};

module.exports.windowsInstallerName = windowsInstallerName;

function basename(file) {
  return file.split(/[\\/]/u).at(-1);
}
