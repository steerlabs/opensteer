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

/** Every standing of a Home with a company (`?mock-company=` on web). */
export const mockCompanyScenes = [
  "none",
  "joined",
  /** Every limit the rules can set. */
  "limited",
  /** Instructions only, and no limit. */
  "plain",
  "problems",
  /** IT took the key of its AI account away, and no other may be used. */
  "no-key",
  "waiting",
  "no-rules",
  "join-again",
  /** A company joined by choice ended access: said once. */
  "ended",
  /** The System folder can't be used. */
  "untrusted",
  /** Rules IT put on the computer, without a server. */
  "folder",
  /** A locked computer that has not joined: the gate. */
  "locked",
  "locked-failed",
  "locked-ended",
  "locked-joined",
] as const;
export type MockCompanyScene = (typeof mockCompanyScenes)[number];
