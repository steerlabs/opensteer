import { desktopAppSigner, desktopAppStorageKey, type AgentGrant } from "@opensteer/core";
import type { AccessTarget } from "@opensteer/protocol";
import type { ComputerRow } from "./device-access-compiler.js";

/** A named grant still reaches the saved rule while the approval is paused. It lends no tools. */
export function reachesAccessTarget(
  grant: AgentGrant | null,
  target: AccessTarget,
  rows: readonly ComputerRow[],
) {
  if (!grant || grant.scope === "everything") return true;
  if (target.kind === "plugin" && target.source.kind !== "device") {
    const source = target.source;
    return grant.resources.some(
      (r) =>
        r.kind === "plugin" &&
        r.target.kind === "installed" &&
        r.target.pluginId === target.pluginId &&
        (!r.accounts ||
          (source.kind === "account" && r.accounts.some((a) => a.accountId === source.accountId))),
    );
  }
  const deviceId =
    target.kind === "plugin"
      ? target.source.kind === "device"
        ? target.source.deviceId
        : null
      : target.deviceId;
  if (grant.resources.some((r) => r.kind === "device" && r.deviceId === deviceId)) return true;
  switch (target.kind) {
    case "device":
      return false;
    case "files":
      return grant.files?.includes(target.deviceId) ?? false;
    case "apps":
    case "app":
      if (grant.resources.some((r) => r.kind === "device-apps" && r.deviceId === deviceId))
        return true;
      if (target.kind === "apps") return false;
      return grant.resources.some(
        (r) =>
          r.kind === "computer-app" &&
          r.deviceId === deviceId &&
          r.app.kind === "mac-app" &&
          "bundleId" in target.app &&
          r.app.teamId === target.app.teamId &&
          r.app.bundleId === target.app.bundleId.toLowerCase() &&
          rows.some(
            (row) =>
              row.id === r.approvalId &&
              row.deviceId === deviceId &&
              row.computerAppKey === desktopAppStorageKey(target.app) &&
              row.computerApp !== null &&
              desktopAppSigner(row.computerApp) === desktopAppSigner(target.app),
          ),
      );
    case "screen":
      return grant.resources.some(
        (r) =>
          r.kind === "computer-app" &&
          r.deviceId === deviceId &&
          r.app.kind === "phone-screen" &&
          rows.some(
            (row) =>
              row.id === r.approvalId &&
              row.deviceId === deviceId &&
              r.app.kind === "phone-screen" &&
              row.integrationDefinitionId === r.app.definitionId,
          ),
      );
    case "plugin":
      return grant.resources.some(
        (r) =>
          r.kind === "plugin" &&
          r.target.kind === "device-account" &&
          rows.some(
            (row) =>
              row.deviceId === deviceId &&
              row.integrationDefinitionId === target.pluginId &&
              r.target.kind === "device-account" &&
              r.target.integrationConnectionId === row.id,
          ),
      );
  }
}
