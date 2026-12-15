const { authenticodeIdentity } = require("./windows-signing.cjs");

module.exports = async function verifyWindowsInstaller(result) {
  if (process.env.OPENSTEER_DESKTOP_RELEASE !== "1") return [];
  const buildsWindows = [...result.platformToTargets.keys()].some(
    (platform) => platform.name === "windows",
  );
  if (!buildsWindows) return [];
  const installers = (result.artifactPaths ?? []).filter((artifact) =>
    /(?:^|[\\/])opensteer-[^\\/]+-setup\.exe$/iu.test(artifact),
  );
  if (installers.length !== 1) {
    throw new Error("Windows release must emit exactly one signed NSIS installer.");
  }
  authenticodeIdentity(installers[0]);
  return [];
};
