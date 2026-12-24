/** Preview settings shared by configuration and the mock Host. Keep this entry data-only. */

export const mockCloudComputerScenes = [
  "none",
  "checkout",
  "preparing",
  "ready",
  "attention",
  "suspended",
  /** Suspended because its payment failed: deleted on a date unless billing recovers. */
  "lapsed",
  "refused",
  "signed-out",
  "unreachable",
  "unavailable",
  /** None, and checkout isn't selling one yet: the Account's offer is null. */
  "not-for-sale",
  /** Bought for this Opensteer and waiting for it to move there. */
  "waiting",
] as const;
export type MockCloudComputerScene = (typeof mockCloudComputerScenes)[number];

export const mockConnectedAgentScenes = [
  "seeded",
  "expired",
  "verified",
  "pair",
  "local",
  "long",
  "changed",
  "chats",
  "chats-empty",
  "chats-unreadable",
  "covering",
] as const;
export type MockConnectedAgentScene = (typeof mockConnectedAgentScenes)[number];

export const mockSubagentScenes = [
  "one",
  "three",
  "needs",
  "finished",
  "folded-one-running",
  "workflow",
  "nested",
  "thirty",
  "thirty-running",
] as const;
export type MockSubagentScene = (typeof mockSubagentScenes)[number];

export type MockPluginScenario =
  | "default"
  | "empty"
  | "unavailable"
  | "unsupported"
  | "error"
  | "local-only"
  | "many"
  /** The Mac plugins moved from the older system: macOS has not been asked for any yet. */
  | "upgraded"
  /** An update that could not be installed: in the Home, and on one Mac of two. */
  | "update-failed"
  /** A plugin for each way connecting an account can go. */
  | "connect";
export const mockPluginScenarios = [
  "empty",
  "unavailable",
  "unsupported",
  "error",
  "local-only",
  "many",
  "upgraded",
  "update-failed",
  "connect",
] as const satisfies readonly MockPluginScenario[];
