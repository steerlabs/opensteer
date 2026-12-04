import {
  DesktopLocalExecutionStatusSchema,
  type DesktopLocalExecutionStatus,
} from "@opensteer/protocol/desktop";

export function localExecutionPlatform(
  platform: NodeJS.Platform,
): DesktopLocalExecutionStatus["platform"] {
  if (platform === "darwin") return "macos";
  if (platform === "linux") return "linux";
  if (platform === "win32") return "windows";
  return "unsupported";
}

export function localExecutionStatus(
  deploymentId: DesktopLocalExecutionStatus["deploymentId"],
  runner: DesktopLocalExecutionStatus["runner"],
  computer: {
    readonly computerName: string;
  },
  platform: NodeJS.Platform = process.platform,
): DesktopLocalExecutionStatus {
  return DesktopLocalExecutionStatusSchema.parse({
    available: true,
    computerName: computer.computerName,
    deploymentId,
    platform: localExecutionPlatform(platform),
    runner,
    schemaVersion: 5,
  });
}
