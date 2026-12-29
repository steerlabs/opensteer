export { accessRead, saveAccess, watchAccess, type AccessSaveResult } from "./client.js";
export * from "./copy.js";
export * from "./destinations.js";
export * from "./devices.js";
export * from "./computer-use.js";
export * from "./files.js";
export * from "./plugins.js";
export * from "./tools.js";
export * from "./agents.js";
export * from "./setup.js";
export * from "./requests.js";
export {
  draftFromGrant,
  grantFromDraft,
  type AgentGrantDraft,
} from "../host/connected-agent-view.js";
export type {
  AccessChange,
  AccessSetResult,
  AccessTarget,
  AccessView,
  AccessDeviceView,
  AccessPluginSourceView,
  AccessPluginView,
  PluginSource,
  MachineAccessShare,
} from "@opensteer/protocol";
export type { ToolScope, DeviceReachRule, AccessDecision } from "@opensteer/core";
export * from "./available-access.js";
export * from "./agent-use.js";
export * from "./agent-consent.js";
