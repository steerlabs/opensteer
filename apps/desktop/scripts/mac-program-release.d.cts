interface PackagedMacProgram {
  architecture: "arm64" | "amd64";
  release: boolean;
  teamId?: string | undefined;
}
interface PinnedMacProgram {
  schemaVersion: 1;
  operatingSystem: "darwin";
  architecture: "arm64" | "amd64";
  binarySha256: string;
}
export function verifyIphoneBridgeRelease(
  directory: string,
  options: PackagedMacProgram,
): PinnedMacProgram & { protocolVersion: 1 };
export function verifyPluginAppGuardRelease(
  directory: string,
  options: PackagedMacProgram,
): PinnedMacProgram;
