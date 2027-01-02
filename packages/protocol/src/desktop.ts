import type { AgentConnectionAuthorizationTarget } from "./agent-connections.js";
// The sandboxed preload may import only this subpath: the root barrel pulls in Node modules.
export {
  AgentConnectionAuthorizationTargetSchema,
  type AgentConnectionAuthorizationTarget,
} from "./agent-connections.js";
export {
  type ComputerUseInstalledAppsParams,
  ComputerUseInstalledAppsParamsSchema,
  ComputerUseInstalledAppsResultSchema,
} from "./computer-use.js";
import { BrowserOpenIdentitySchema } from "./browser.js";
import { BrowserPlacementSelectorSchema } from "./browser-tabs.js";
import { type RealtimeFrameDiagnostic, type RendererFailureDiagnostic } from "./common.js";
import { type DisplayClientDiagnostic } from "./display-stream.js";
import type { DictationPort } from "./dictation.js";
export { DisplayClientDiagnosticSchema } from "./display-stream.js";
export { RealtimeFrameDiagnosticSchema, RendererFailureDiagnosticSchema } from "./common.js";
import { HostCapabilitySchema } from "@opensteer/deployment-authority";
import { ComputerViewRefSchema } from "./computer-view.js";
import { ComputerAppIdentitySchema, PresenceProofSchema } from "@opensteer/core";
import {
  BrowserNavigationErrorSchema,
  BrowserProfileIdSchema,
  BrowserTabHistorySchema,
  PageOpenUrlSchema,
  AccountSignInProviderSchema,
  BrowserSessionIdSchema,
  BrowserSurfaceIdSchema,
  CanonicalOriginSchema,
  DeploymentIdSchema,
  DevicePermissionKeySchema,
  DevicePermissionsMapSchema,
  MacPermissionSchema,
  MacPluginAppSchema,
  MacPluginPermissionsSchema,
  devicePermissionKeys,
  macPermissionKeys,
  UserIdSchema,
  MessageIdSchema,
  DeploymentDisplayKindSchema,
  EnvironmentIdSchema,
  IsoDateTimeSchema,
  NotificationIdSchema,
  NotificationViewSchema,
  RequestIdSchema,
  RunnerIdSchema,
  ThreadIdSchema,
  MarkColorSchema,
  IconNameSchema,
  isBareOrigin,
  isSecureOrLoopbackOrigin,
} from "@opensteer/core";
import type { DeploymentId } from "@opensteer/core";
import { z } from "zod";
import { PointCropSchema } from "./point.js";
import { UiBuildIdSchema } from "./ui-builds.js";
import {
  CloudComputerIdSchema,
  LinuxWorkspaceChangeRequestSchema,
  CloudComputerListResponseSchema,
  CloudComputerViewSchema,
  companySignInHint,
} from "@opensteer/control-plane-protocol";
import {
  RendererTelemetryPayloadSchema,
  type RendererTelemetryPayload,
} from "@opensteer/control-plane-protocol/telemetry";
export { RendererTelemetryPayloadSchema, type RendererTelemetryPayload };
import {
  IntegrationAuthorizationAttemptIdSchema,
  IntegrationAuthorizationReturnPortSchema,
  IntegrationAuthorizationReturnProofSchema,
} from "@opensteer/integration-core";
import {
  type ComputerUseInstalledAppsParams,
  type ComputerUseInstalledAppsResultSchema,
  computerUseIconMaxBase64Length,
} from "./computer-use.js";
import { AgentPhoneArtifactManifestSchema, agentPhoneApkMaxBytes } from "./android-phone.js";

export {
  DesktopConfigurePersonalRemoteAccessInputSchema,
  DesktopPersonalRemoteAccessPhaseSchema,
  DesktopPersonalRemoteAccessStatusSchema,
  PersonalRemoteAccessModeSchema,
} from "./personal-remote-access.js";
export type {
  DesktopConfigurePersonalRemoteAccessInput,
  DesktopPersonalRemoteAccessPhase,
  DesktopPersonalRemoteAccessStatus,
  PersonalRemoteAccessMode,
} from "./personal-remote-access.js";
import type { DesktopPasswordsStatus } from "./desktop-passwords.js";
import { PersonFillRoleSchema, personFillMaxAccounts } from "./person-fill.js";
export { DesktopPasswordsStatusSchema } from "./desktop-passwords.js";
export type { DesktopPasswordsStatus } from "./desktop-passwords.js";

export const DesktopLocalExecutionPlatformSchema = z.enum([
  "linux",
  "macos",
  "windows",
  "unsupported",
]);

export const DesktopRunnerStateSchema = z.enum([
  "disabled",
  "starting",
  "running",
  "stopping",
  "failed",
]);

export const DesktopDeviceMembershipSchema = z.strictObject({
  state: z.enum(["none", "active", "waiting", "leaving", "removed"]),
  runnerId: RunnerIdSchema.nullable(),
  generation: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  leaveUnconfirmed: z.boolean().optional(),
  /** The removal left the passwords saved on this computer; the Runner's detail says so. */
  passwordsKept: z.boolean().optional(),
  enrolled: z.boolean().optional(),
  sessionState: z.enum(["ready", "confirming", "sign-in-again", "bind-failed"]).optional(),
  sessionDetail: z.string().min(1).max(2_000).optional(),
});
export type DesktopDeviceMembership = z.infer<typeof DesktopDeviceMembershipSchema>;

export const DesktopLocalExecutionStatusSchema = z
  .strictObject({
    membership: DesktopDeviceMembershipSchema.optional(),
    available: z.boolean(),
    /** The operating system's name for this computer; the default machine name. */
    computerName: z.string().trim().min(1).max(120),
    deploymentId: DeploymentIdSchema,
    platform: DesktopLocalExecutionPlatformSchema,
    runner: z.strictObject({
      detail: z.string().min(1).max(2_000),
      enrolled: z.boolean(),
      environmentId: EnvironmentIdSchema.nullable(),
      runnerId: RunnerIdSchema.nullable(),
      state: DesktopRunnerStateSchema,
    }),
    schemaVersion: z.literal(5),
  })
  .superRefine((status, context) => {
    if (
      !status.available &&
      (status.runner.enrolled ||
        status.runner.environmentId !== null ||
        status.runner.runnerId !== null ||
        status.runner.state !== "disabled")
    ) {
      context.addIssue({
        code: "custom",
        message: "Unavailable local execution must be an inert status",
        path: ["available"],
      });
    }
  });
export type DesktopLocalExecutionStatus = z.infer<typeof DesktopLocalExecutionStatusSchema>;

export const DesktopLocalExecutionInputSchema = z.strictObject({
  deploymentId: DeploymentIdSchema,
});
export type DesktopLocalExecutionInput = z.infer<typeof DesktopLocalExecutionInputSchema>;

/** What the window asks this Mac to prove: the person present for one command, in one session. */
export const DesktopPresenceProveInputSchema = z.strictObject({
  deploymentId: DeploymentIdSchema,
  sessionId: z.string().min(1).max(255),
  command: z.string().min(1).max(100),
  inputDigest: z.string().regex(/^[A-Za-z0-9_-]{43}$/u),
  /** The action in plain words, shown in the Touch ID prompt. */
  reason: z.string().min(1).max(200),
  /**
   * The whole command being proven. With it, Desktop works out the digest and the prompt's words
   * itself (a window that names one command cannot have another signed), and one Touch ID may
   * cover the next few changes the person makes to the same device. Without it (an older
   * window), Desktop signs `command` and `inputDigest` as given and asks every time.
   */
  subject: z
    .strictObject({
      type: z.string().min(1).max(100),
      input: z.record(z.string(), z.unknown()),
      /**
       * The names of the devices the command names, by id, as the window shows them. Desktop
       * cannot read them itself; they fill in the words it works out, and are never signed.
       */
      names: z
        .record(z.string().min(1).max(512), z.string().min(1).max(200))
        .refine((names) => Object.keys(names).length <= 8)
        .optional(),
      /** The person is approving an agent's proposal of this command: Desktop asks every time. */
      approving: z.literal(true).optional(),
    })
    .optional(),
});
export type DesktopPresenceProveInput = z.infer<typeof DesktopPresenceProveInputSchema>;
export const DesktopPresenceProveResultSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("proven"), proof: PresenceProofSchema }),
  z.strictObject({ status: z.literal("cancelled") }),
  z.strictObject({ status: z.literal("unavailable") }),
  /**
   * This Mac cannot prompt with Touch ID; the person signed in to their Opensteer account again
   * instead, and the Home now reads this window's session as signed in moments ago.
   */
  z.strictObject({ status: z.literal("signed-in-again") }),
]);
export type DesktopPresenceProveResult = z.infer<typeof DesktopPresenceProveResultSchema>;

export const DesktopDeviceSessionBindingSchema = z.enum(["bound", "already-bound"]);
export type DesktopDeviceSessionBinding = z.infer<typeof DesktopDeviceSessionBindingSchema>;

export const DesktopStartLocalRunnerInputSchema = z.strictObject({
  deploymentId: DeploymentIdSchema,
  enrollmentToken: z.string().min(32).max(4_096).optional(),
  runnerName: z.string().trim().min(1).max(120),
});
export type DesktopStartLocalRunnerInput = z.infer<typeof DesktopStartLocalRunnerInputSchema>;

export const DesktopPersonalDeploymentStateSchema = z.enum([
  "checking",
  "stopped",
  "starting",
  "ready",
  "degraded",
  "repair-required",
  "stopping",
  "update-required",
]);
export type DesktopPersonalDeploymentState = z.infer<typeof DesktopPersonalDeploymentStateSchema>;

export const personalUpgradeProgressLine = "Opensteer Personal database upgrade committed a batch";
export const personalUpgradeHeartbeatLine = "Opensteer Personal database upgrade is running";
/** A Personal Host says so once the Account told it: the app beside it need not ask first. */
export const personalMovedAwayLine = "Opensteer moved to another computer";
/**
 * What a Runner logs when it could not prepare Agent home, with `retrying: false` when it leaves it
 * at that. The desktop app then tells the person instead of waiting for it.
 */
export const agentHomeUnpreparedMessage = "Agent home could not be prepared on this computer";

export const DesktopPersonalDeploymentStepSchema = z.enum([
  "checking-computer",
  "preparing-database",
  "starting-host",
  "upgrading-database",
  "preparing-agent-home",
  "starting-local-agents",
  "connecting-computer",
  "ready",
]);
export type DesktopPersonalDeploymentStep = z.infer<typeof DesktopPersonalDeploymentStepSchema>;

export const DesktopPersonalComponentStateSchema = z.enum([
  "stopped",
  "starting",
  "ready",
  "degraded",
  "failed",
  "stopping",
]);
export type DesktopPersonalComponentState = z.infer<typeof DesktopPersonalComponentStateSchema>;

const DesktopPersonalComponentStatusSchema = z.strictObject({
  state: DesktopPersonalComponentStateSchema,
  version: z.string().trim().min(1).max(120).nullable(),
});

export const DesktopPersonalDeploymentIssueCodeSchema = z.enum([
  "release-missing",
  "release-incompatible",
  "release-tampered",
  "protected-storage-unavailable",
  "protected-state-unreadable",
  "directory-invalid",
  "disk-space-insufficient",
  "private-port-unavailable",
  "database-initialization-failed",
  "database-unavailable",
  "host-unavailable",
  "host-authority-mismatch",
  "personal-bootstrap-unavailable",
  "provider-environment-unavailable",
  "runner-unavailable",
  "browser-unavailable",
  "messaging-unavailable",
  "service-crash-loop",
  "shutdown-incomplete",
  "update-incompatible",
  /** The one-time Personal state conversion failed; Try again or Start fresh. */
  "personal-conversion-failed",
  "unexpected",
]);

export const DesktopPersonalDeploymentIssueSchema = z.strictObject({
  code: DesktopPersonalDeploymentIssueCodeSchema,
  component: z.enum(["desktop", "postgresql", "host", "runner", "browser", "messaging"]),
  detail: z.string().trim().min(1).max(2_000),
  repairAction: z.enum([
    "install-compatible-release",
    "free-disk-space",
    "restore-permissions",
    "open-diagnostics",
    "restart-opensteer",
    "update-opensteer",
  ]),
});
export type DesktopPersonalDeploymentIssue = z.infer<typeof DesktopPersonalDeploymentIssueSchema>;

/**
 * The Personal setup snapshot is intentionally free of paths, ports, command
 * lines, credentials, and child logs. Those remain private to Electron main.
 */
export const DesktopPersonalDeploymentStatusSchema = z.strictObject({
  canStart: z.boolean(),
  components: z.strictObject({
    browser: DesktopPersonalComponentStatusSchema,
    host: DesktopPersonalComponentStatusSchema,
    /**
     * The one optional service in the graph: messaging carries Slack, and a
     * Deployment with no messaging account connected still works without it.
     * A failure here is reported next to the others and never stops the rest.
     */
    messaging: DesktopPersonalComponentStatusSchema,
    postgresql: DesktopPersonalComponentStatusSchema,
    runner: DesktopPersonalComponentStatusSchema,
  }),
  deploymentId: DeploymentIdSchema.nullable(),
  environmentId: EnvironmentIdSchema.nullable(),
  issue: DesktopPersonalDeploymentIssueSchema.nullable(),
  /**
   * What this computer's Opensteer is called, or will be called when set up:
   * the name the person chose, else the Mac's own. Absent until it is read.
   */
  name: z.string().trim().min(1).max(120).optional(),
  schemaVersion: z.literal(1),
  state: DesktopPersonalDeploymentStateSchema,
  step: DesktopPersonalDeploymentStepSchema.nullable(),
});
export type DesktopPersonalDeploymentStatus = z.infer<typeof DesktopPersonalDeploymentStatusSchema>;

/** Setting up this computer: the name it is created with, fixed from then on. */
export const DesktopCreatePersonalDeploymentInputSchema = z.strictObject({
  name: z.string().trim().min(1).max(120).optional(),
});
export type DesktopCreatePersonalDeploymentInput = z.infer<
  typeof DesktopCreatePersonalDeploymentInputSchema
>;

/**
 * What this computer's own system lets agents do, read without ever prompting. A permission that
 * does not exist here is absent: a Windows computer reports none. `asksHowMuch` is a Mac whose
 * System Settings asks how much an app may reach, and names its pages to match (27.3 and later).
 * `computerUseOff` is why Computer Use can't be turned on here at all, in this app's own words.
 */
export const DesktopDevicePermissionsSchema = z.strictObject({
  permissions: DevicePermissionsMapSchema,
  /** What macOS allows each plugin that is a Mac app of its own, by its bundle identifier. */
  plugins: z.record(z.string(), MacPluginPermissionsSchema).optional(),
  asksHowMuch: z.literal(true).optional(),
  computerUseOff: z.string().min(1).max(500).optional(),
});
export type DesktopDevicePermissions = z.infer<typeof DesktopDevicePermissionsSchema>;

/**
 * The permissions one Turn on takes the person through, all of Opensteer or all of one plugin.
 * Named, never as a URL or a file: which settings page opens and which app is dragged into it are
 * main's own.
 */
export const DesktopTurnOnPermissionsInputSchema = z.strictObject({
  /** The plugin's own app they are for, by its bundle identifier; absent for Opensteer's. */
  plugin: MacPluginAppSchema.shape.bundleId.optional(),
  permissions: z.array(DevicePermissionKeySchema).min(1).max(devicePermissionKeys.length),
});
export type DesktopTurnOnPermissionsInput = z.infer<typeof DesktopTurnOnPermissionsInputSchema>;

/**
 * What the person does now, in the one app the permission belongs to:
 *
 * - `drag`: drop the app into the list, which macOS takes up to 27.2.
 * - `switch`: the app is in the list, off.
 * - `open`: macOS 27.3 stops one page short of Full Disk Access, where + adds the app.
 * - `add`: press + and pick the app, which macOS 27.3 names there once it has asked.
 * - `choose`: macOS has its window for picking an app open; dropping the icon there picks it.
 * - `allow`: macOS 27.3 asks how much to allow.
 * - `confirm`: macOS 27.3 lists what that means, and waits for each OK and the password.
 * - `done`: the permission is on.
 * - `reopen`: it is on, and macOS asks to reopen the app, which was running, so that it can use it.
 *   Opensteer itself can already, and stays open.
 */
export const DesktopPermissionGuideStepSchema = z.enum([
  "drag",
  "switch",
  "open",
  "add",
  "choose",
  "allow",
  "confirm",
  "done",
  "reopen",
]);
export type DesktopPermissionGuideStep = z.infer<typeof DesktopPermissionGuideStepSchema>;

/** The whole guide, as it is drawn beside System Settings. Null while there is nothing to show. */
export const DesktopPermissionGuideSchema = z.strictObject({
  /** The app this permission belongs to, as macOS lists it. */
  app: z.strictObject({
    name: z.string().min(1).max(120),
    iconPng: z.string().max(computerUseIconMaxBase64Length).nullable(),
  }),
  /** macOS 27.3 and later; see `macAsksHowMuch`. */
  asksHowMuch: z.literal(true).optional(),
  /** The app is a plugin's, and not one of Opensteer's. */
  plugin: z.literal(true).optional(),
  permission: MacPermissionSchema,
  /** Every permission this Turn on covers, in order, and which are on. */
  permissions: z
    .array(z.strictObject({ permission: MacPermissionSchema, on: z.boolean() }))
    .min(1)
    .max(macPermissionKeys.length),
  step: DesktopPermissionGuideStepSchema,
});
export type DesktopPermissionGuide = z.infer<typeof DesktopPermissionGuideSchema>;

/** The guide's own height for what it shows, so its window is never larger than it looks. */
export const DesktopPermissionGuideFitInputSchema = z.strictObject({
  height: z.number().int().min(40).max(900),
});
export type DesktopPermissionGuideFitInput = z.infer<typeof DesktopPermissionGuideFitInputSchema>;

/** Desktop main verifies selected deployment + authenticated local machine + the view's exact app. */
export const DesktopUseComputerViewInputSchema = ComputerViewRefSchema.extend({
  deploymentId: DeploymentIdSchema,
  machineId: RunnerIdSchema,
  app: ComputerAppIdentitySchema,
});
export type DesktopUseComputerViewInput = z.infer<typeof DesktopUseComputerViewInputSchema>;
export const DesktopUseComputerViewResultSchema = z.discriminatedUnion("activated", [
  z.strictObject({ activated: z.literal(true) }),
  z.strictObject({
    activated: z.literal(false),
    reason: z.enum([
      "deployment-changed",
      "not-local",
      "view-ended",
      "app-changed",
      "permission-required",
      "unavailable",
    ]),
  }),
]);
export type DesktopUseComputerViewResult = z.infer<typeof DesktopUseComputerViewResultSchema>;
/**
 * The desktop's own sentences for computer use that is off here, which its
 * permission calls refuse with. A page shows them in place of a control that
 * could do nothing.
 */
export const desktopComputerUseUnsupported =
  "Computer use runs on macOS only, on the Mac the person is using.";
export const desktopComputerUseOffInTrial =
  "Apps are off in a trial of Opensteer, so there is nothing to allow in macOS for them.";

/**
 * The local, privileged Locked Use installation on this Mac.
 *
 * This is deliberately not a cloud policy. `enabled` means the signed
 * authorization mechanism is installed and the screen-unlock rule names it;
 * no password or reusable unlock credential exists.
 */
export const DesktopLockedUseStatusSchema = z.strictObject({
  state: z.enum(["unavailable", "disabled", "enabled", "repair-required"]),
  detail: z.string().max(500).nullable(),
});
export type DesktopLockedUseStatus = z.infer<typeof DesktopLockedUseStatusSchema>;

export const DesktopSetLockedUseInputSchema = z.strictObject({ enabled: z.boolean() });
export type DesktopSetLockedUseInput = z.infer<typeof DesktopSetLockedUseInputSchema>;

export const DesktopOpenIntegrationAuthorizationInputSchema = z.strictObject({
  attemptId: IntegrationAuthorizationAttemptIdSchema,
  deploymentId: DeploymentIdSchema,
  userId: UserIdSchema.optional(),
  expiresAt: IsoDateTimeSchema,
  launchTicket: z.string().regex(/^[A-Za-z0-9_-]{43}$/u),
  /** The preparation this attempt's port came from; a no-port attempt has none. */
  returnPreparation: z.uuid().optional(),
});
export type DesktopOpenIntegrationAuthorizationInput = z.infer<
  typeof DesktopOpenIntegrationAuthorizationInputSchema
>;
export const DesktopOpenIntegrationAuthorizationResultSchema = z.strictObject({
  opened: z.literal(true),
});
export type DesktopOpenIntegrationAuthorizationResult = z.infer<
  typeof DesktopOpenIntegrationAuthorizationResultSchema
>;

export const DesktopPrepareIntegrationAuthorizationReturnInputSchema = z.strictObject({
  deploymentId: DeploymentIdSchema,
});
export type DesktopPrepareIntegrationAuthorizationReturnInput = z.infer<
  typeof DesktopPrepareIntegrationAuthorizationReturnInputSchema
>;
export const DesktopPrepareIntegrationAuthorizationReturnResultSchema = z.union([
  z.strictObject({ port: IntegrationAuthorizationReturnPortSchema, preparation: z.uuid() }),
  z.strictObject({ port: z.null() }),
]);
export type DesktopPrepareIntegrationAuthorizationReturnResult = z.infer<
  typeof DesktopPrepareIntegrationAuthorizationReturnResultSchema
>;

export const DesktopIntegrationAuthorizationReturnSchema = z.strictObject({
  deploymentId: DeploymentIdSchema,
  attemptId: IntegrationAuthorizationAttemptIdSchema,
  returnProof: IntegrationAuthorizationReturnProofSchema.nullable(),
});
export type DesktopIntegrationAuthorizationReturn = z.infer<
  typeof DesktopIntegrationAuthorizationReturnSchema
>;
export const DesktopIntegrationAuthorizationSubscriptionSchema = z.strictObject({
  deploymentId: DeploymentIdSchema,
  userId: UserIdSchema,
  generation: z.uuid(),
  ready: z.boolean(),
});
export const DesktopFinishIntegrationAuthorizationInputSchema = z.strictObject({
  deploymentId: DeploymentIdSchema,
  attemptId: IntegrationAuthorizationAttemptIdSchema.optional(),
});
export type DesktopFinishIntegrationAuthorizationInput = z.infer<
  typeof DesktopFinishIntegrationAuthorizationInputSchema
>;

/**
 * HTTPS, the loopback Chrome connect page, or the request-only MCP completion
 * route. The latter redirects only after owner approval and PKCE binding; no
 * Host session is carried to the external browser. Other local services stay closed.
 */
const loopbackExternalHostnames = new Set(["127.0.0.1", "localhost", "[::1]"]);
/** The web app's `/connect/chrome` route; the fragment carries the one-use link. */
const loopbackChromeConnectPath = "/connect/chrome";
export function desktopExternalUrlAllowed(value: string): boolean {
  const url = new URL(value);
  if (url.username || url.password) return false;
  if (url.protocol === "https:") return true;
  return (
    url.protocol === "http:" &&
    loopbackExternalHostnames.has(url.hostname) &&
    ((url.pathname === loopbackChromeConnectPath && url.search === "") ||
      // A development account website on this computer: its Cloud Computer checkout.
      (url.pathname === "/cloud-computer/checkout" && url.search === "" && !url.hash) ||
      // Joining a company, from the Home of this computer.
      (/^\/v1\/integration-authorizations\/[A-Za-z0-9_-]+\/launch$/.test(url.pathname) &&
        !url.hash &&
        [...url.searchParams.keys()].join() === "ticket") ||
      (url.pathname === "/oauth/mcp/complete" &&
        !url.hash &&
        url.searchParams.size === 1 &&
        /^[A-Za-z0-9_-]{43}$/.test(url.searchParams.get("request") ?? "")))
  );
}
export const DesktopExternalBrowserIdSchema = z.enum([
  "helium",
  "chrome",
  "arc",
  "brave",
  "edge",
  "vivaldi",
  "chromium",
]);
export type DesktopExternalBrowserId = z.infer<typeof DesktopExternalBrowserIdSchema>;
export const DesktopInstalledBrowserSchema = z.strictObject({
  id: DesktopExternalBrowserIdSchema,
  name: z.string().min(1).max(64),
});
export type DesktopInstalledBrowser = z.infer<typeof DesktopInstalledBrowserSchema>;
export const DesktopInstalledBrowsersResultSchema = z.strictObject({
  browsers: z.array(DesktopInstalledBrowserSchema).max(16),
});
export type DesktopInstalledBrowsersResult = z.infer<typeof DesktopInstalledBrowsersResultSchema>;

export const DesktopOpenExternalUrlInputSchema = z.strictObject({
  browser: DesktopExternalBrowserIdSchema.optional(),
  url: z.url().refine(desktopExternalUrlAllowed, {
    message: "External links must use HTTPS",
  }),
});
export type DesktopOpenExternalUrlInput = z.infer<typeof DesktopOpenExternalUrlInputSchema>;
export const DesktopOpenExternalUrlResultSchema = z.strictObject({ opened: z.literal(true) });
export type DesktopOpenExternalUrlResult = z.infer<typeof DesktopOpenExternalUrlResultSchema>;
export const DesktopLoopbackAuthCallbackInputSchema = z.strictObject({
  authorizationUrl: z.url().max(16_384),
});
export type DesktopLoopbackAuthCallbackInput = z.infer<
  typeof DesktopLoopbackAuthCallbackInputSchema
>;
export const DesktopLoopbackAuthCallbackResultSchema = z.discriminatedUnion("ok", [
  z.strictObject({
    callbackUrl: z.url().max(16_384),
    ok: z.literal(true),
  }),
  z.strictObject({
    code: z.enum(["busy", "cancelled", "failed"]),
    message: z.string().trim().min(1).max(500),
    ok: z.literal(false),
  }),
]);
export type DesktopLoopbackAuthCallbackResult = z.infer<
  typeof DesktopLoopbackAuthCallbackResultSchema
>;
/**
 * What an access operation answers, in place of throwing, when it refuses on purpose with words
 * written for a person: a Home gone by the time its turn came, a turn that never came. Any
 * other failure still throws, and a person never reads its text.
 */
export const DesktopAccessRefusedSchema = z.strictObject({
  refused: z.string().trim().min(1).max(500),
  /** Asked again, it answers the same: the window offers no Try again. */
  stands: z.literal(true).optional(),
});

const desktopRefusalKind = "opensteer.desktop-refusal";

/**
 * Such a refusal as the Mac app's window receives it. A plain frozen object, because the context
 * bridge keeps an Error's message and drops every field of its own.
 */
export interface DesktopRefusal {
  readonly kind: typeof desktopRefusalKind;
  readonly message: string;
  readonly words: string;
  readonly stands: boolean;
}

export function desktopRefusal(words: string, stands = false): DesktopRefusal {
  return Object.freeze({ kind: desktopRefusalKind, message: words, stands, words });
}

/** The sentence a refusal carries for a person, or null for anything else that was thrown. */
export function desktopRefusalWords(reason: unknown): string | null {
  if (typeof reason !== "object" || reason === null) return null;
  const { kind, words } = reason as { readonly kind?: unknown; readonly words?: unknown };
  if (kind !== desktopRefusalKind || typeof words !== "string") return null;
  const parsed = DesktopAccessRefusedSchema.shape.refused.safeParse(words);
  return parsed.success ? parsed.data : null;
}

/** Whether such a refusal would be the same again. */
export function desktopRefusalStands(reason: unknown): boolean {
  return desktopRefusalWords(reason) !== null && (reason as DesktopRefusal).stands === true;
}

/** The preload's reading of an access operation's answer: nothing, or the refusal it throws. */
export function settleDesktopAccessAnswer(answer: unknown): void {
  const refused = DesktopAccessRefusedSchema.safeParse(answer);
  if (refused.success) throw desktopRefusal(refused.data.refused, refused.data.stands);
}

/** A page opened in Google Chrome itself, or why it couldn't be: Chrome isn't installed. */
export const DesktopOpenInChromeResultSchema = z.discriminatedUnion("opened", [
  z.strictObject({ opened: z.literal(true) }),
  z.strictObject({ opened: z.literal(false), reason: z.literal("chrome-not-installed") }),
]);
export type DesktopOpenInChromeResult = z.infer<typeof DesktopOpenInChromeResultSchema>;

/**
 * One notification the Host decided this person gets, as the operating system
 * shows it and as a click hands it back: the words to show and where they lead.
 * Title and body keep the Host's bounds, so every notification it sends fits.
 */
export const DesktopNotificationTargetSchema = z.strictObject({
  body: NotificationViewSchema.shape.body,
  deploymentId: DeploymentIdSchema,
  agentConnectionId: NotificationViewSchema.shape.agentConnectionId,
  deviceId: NotificationViewSchema.shape.deviceId,
  kind: NotificationViewSchema.shape.kind.optional(),
  messageId: MessageIdSchema.nullable(),
  notificationId: NotificationIdSchema,
  requestId: RequestIdSchema.nullable(),
  threadId: ThreadIdSchema.nullable(),
  title: NotificationViewSchema.shape.title,
});
export type DesktopNotificationTarget = z.infer<typeof DesktopNotificationTargetSchema>;
export const DesktopNotificationSupportSchema = z.strictObject({
  supported: z.boolean(),
});
export type DesktopNotificationSupport = z.infer<typeof DesktopNotificationSupportSchema>;
export const DesktopNotificationResultSchema = z.strictObject({
  status: z.enum(["shown", "unsupported"]),
});
export type DesktopNotificationResult = z.infer<typeof DesktopNotificationResultSchema>;
/**
 * One real notification, sent so the person sees what notifications look like
 * and macOS asks its question the first time. It is not a permission read:
 * `sent` means the system accepted it for delivery, which a person who turned
 * notifications off still gets, so nothing may show it as "allowed".
 */
export const DesktopNotificationTestResultSchema = z.strictObject({
  outcome: z.enum(["sent", "failed", "unsupported"]),
});
export type DesktopNotificationTestResult = z.infer<typeof DesktopNotificationTestResultSchema>;
/**
 * Tailscale on this computer, as its own command line reports it. `dnsName` is
 * this computer's MagicDNS name; `sharedOrigin` is the HTTPS address Opensteer
 * itself set up on the tailnet, when it did.
 */
export const DesktopTailscaleStatusSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("not-installed") }),
  z.strictObject({ state: z.literal("not-running") }),
  z.strictObject({
    dnsName: z.string().trim().min(1).max(255),
    sharedOrigin: z
      .url({ protocol: /^https$/u })
      .max(512)
      .nullable(),
    state: z.literal("ready"),
  }),
]);
export type DesktopTailscaleStatus = z.infer<typeof DesktopTailscaleStatusSchema>;
/** Sharing this computer's Opensteer on the tailnet, or the one thing in the way. */
export const DesktopTailscaleShareResultSchema = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true), origin: z.url({ protocol: /^https$/u }).max(512) }),
  z.strictObject({
    message: z.string().trim().min(1).max(500),
    ok: z.literal(false),
    reason: z.enum(["not-installed", "not-running", "https-disabled", "ports-busy", "failed"]),
  }),
]);
export type DesktopTailscaleShareResult = z.infer<typeof DesktopTailscaleShareResultSchema>;
/**
 * The count on the app's icon: the questions waiting on the person in the
 * Deployment on screen. Zero clears it.
 */
export const DesktopBadgeCountInputSchema = z.strictObject({
  count: z.number().int().min(0).max(9_999),
  /** The Home the count is for: a window may name only its own. */
  deploymentId: z.string().min(1).max(255).optional(),
});
export type DesktopBadgeCountInput = z.infer<typeof DesktopBadgeCountInputSchema>;

/** Per-Home desktop notification toggle, synced to Electron main for background alerts. */
export const DesktopNotificationPreferenceInputSchema = z.strictObject({
  deploymentId: DeploymentIdSchema,
  enabled: z.boolean(),
});
export type DesktopNotificationPreferenceInput = z.infer<
  typeof DesktopNotificationPreferenceInputSchema
>;

/**
 * Files this computer's browser pages and app windows saved to its Downloads
 * folder during this app run. Electron main owns them; a renderer names one
 * only by id, never by path.
 */
export const DesktopDownloadIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u);
export type DesktopDownloadId = z.infer<typeof DesktopDownloadIdSchema>;
/** Unfinished downloads main admits at once; it refuses more as failed. */
export const desktopDownloadsActiveLimit = 100;
/** Finished downloads the list keeps, newest first. */
export const desktopDownloadsFinishedLimit = 50;
export const DesktopDownloadSchema = z.strictObject({
  id: DesktopDownloadIdSchema,
  /** The saved file's name in the Downloads folder. */
  filename: z.string().min(1).max(255),
  /** The host name the file came from, without a port; null when its address names none, as a data: URL's. */
  site: z.string().min(1).max(253).nullable(),
  state: z.enum(["progressing", "completed", "cancelled", "failed"]),
  receivedBytes: z.number().int().nonnegative(),
  /** Null while the size is unknown. */
  totalBytes: z.number().int().nonnegative().nullable(),
});
export type DesktopDownload = z.infer<typeof DesktopDownloadSchema>;
export const DesktopDownloadsSnapshotSchema = z.strictObject({
  /** Newest first: every unfinished download, then the newest finished ones. */
  downloads: z
    .array(DesktopDownloadSchema)
    .max(desktopDownloadsActiveLimit + desktopDownloadsFinishedLimit),
});
export type DesktopDownloadsSnapshot = z.infer<typeof DesktopDownloadsSnapshotSchema>;
export const DesktopDownloadTargetSchema = z.strictObject({ id: DesktopDownloadIdSchema });
export type DesktopDownloadTarget = z.infer<typeof DesktopDownloadTargetSchema>;
/**
 * `missing`: no such download in the state the action needs, or its file was
 * moved or deleted. `failed`: the system could not open an existing file.
 */
export const DesktopDownloadActionResultSchema = z.strictObject({
  status: z.enum(["done", "missing", "failed"]),
});
export type DesktopDownloadActionResult = z.infer<typeof DesktopDownloadActionResultSchema>;

/** This computer's downloads, app-wide; every app window sees the same list. */
export interface DesktopDownloadsBridge {
  get(): Promise<DesktopDownloadsSnapshot>;
  onChanged(listener: (snapshot: DesktopDownloadsSnapshot) => void): () => void;
  /** Opens a completed download with its default app. */
  open(input: DesktopDownloadTarget): Promise<DesktopDownloadActionResult>;
  /** Reveals a completed download in Finder. */
  show(input: DesktopDownloadTarget): Promise<DesktopDownloadActionResult>;
  /** Stops an unfinished download and removes its partial file. */
  cancel(input: DesktopDownloadTarget): Promise<DesktopDownloadActionResult>;
}

/**
 * This app's own release updates. Electron main checks on its own; the person
 * starts the download and the restart that installs it.
 */
export {
  DesktopUpdateChannelSchema,
  DesktopUpdateFollowsSchema,
  DesktopUpdateModeSchema,
  DesktopUpdateStateSchema,
  DesktopUpdateUnavailableReasonSchema,
  resolveDesktopAppBranding,
} from "./desktop-update-state.js";
export type {
  DesktopUpdateChannel,
  DesktopUpdateFollows,
  DesktopUpdateMode,
  DesktopUpdateState,
  DesktopUpdateUnavailableReason,
} from "./desktop-update-state.js";
import type {
  DesktopUpdateChannel,
  DesktopUpdateMode,
  DesktopUpdateState,
} from "./desktop-update-state.js";
import {
  DesktopUpdateOperationSchema,
  DesktopUpdateRequestSchema,
  DesktopUpdateStatusQuerySchema,
  DesktopUpdateStatusSchema,
} from "./maintenance.js";

/** This app's updates, app-wide; every app window sees the same state. */
export interface DesktopUpdatesBridge {
  get(): Promise<DesktopUpdateState>;
  setChannel(channel: DesktopUpdateChannel): Promise<DesktopUpdateState>;
  onChanged(listener: (state: DesktopUpdateState) => void): () => void;
  /**
   * Drives the local updater to the requested stage:
   * - `"check"`: refreshes the feed without starting a download.
   * - `"stage"`: checks if needed and downloads an offer, stopping before restart.
   * - `"install"`: checks if needed, downloads an offer, and restarts to install it.
   */
  update(mode: DesktopUpdateMode): Promise<DesktopUpdateState>;
}

/**
 * Anonymous, coarse telemetry preference for packaged macOS builds.
 * `available` is false in development/source builds and on non-macOS hosts,
 * where telemetry never runs or touches the network.
 */
export const DesktopTelemetryEnvOverrideSchema = z.enum([
  "DO_NOT_TRACK",
  "OPENSTEER_TELEMETRY",
  "OPENSTEER_TELEMETRY_ENABLED",
]);
export type DesktopTelemetryEnvOverride = z.infer<typeof DesktopTelemetryEnvOverrideSchema>;

export const DesktopTelemetryStateSchema = z.strictObject({
  /** True only for packaged macOS release builds with an Account origin. */
  available: z.boolean(),
  /** Effective sending state right now (false when unavailable or disabled by env). */
  enabled: z.boolean(),
  /** Set when an environment variable forces telemetry off. */
  envDisabledBy: DesktopTelemetryEnvOverrideSchema.nullable(),
  /** True once the person has passed onboarding Step 1 or explicitly toggled telemetry. */
  noticeAcknowledged: z.boolean(),
  /** Saved user toggle independent of env override; defaults to true on packaged Mac builds. */
  preferenceEnabled: z.boolean(),
});
export type DesktopTelemetryState = z.infer<typeof DesktopTelemetryStateSchema>;

export interface DesktopTelemetryBridge {
  acknowledgeNotice(): Promise<DesktopTelemetryState>;
  get(): Promise<DesktopTelemetryState>;
  setEnabled(enabled: boolean): Promise<DesktopTelemetryState>;
  onChanged(listener: (state: DesktopTelemetryState) => void): () => void;
  record(payload: RendererTelemetryPayload): Promise<void>;
}

export const DesktopDeploymentUpdateStatusInputSchema = z.strictObject({
  deploymentId: DeploymentIdSchema,
  after: DesktopUpdateStatusQuerySchema.shape.after,
  /** Names this wait so a closed view can cancel it. */
  waitId: z.uuid(),
});
export type DesktopDeploymentUpdateStatusInput = z.infer<
  typeof DesktopDeploymentUpdateStatusInputSchema
>;
export const DesktopDeploymentUpdateRequestInputSchema = z.strictObject({
  deploymentId: DeploymentIdSchema,
  request: DesktopUpdateRequestSchema,
});
export type DesktopDeploymentUpdateRequestInput = z.infer<
  typeof DesktopDeploymentUpdateRequestInputSchema
>;
const DesktopDeploymentUpdateFailureSchema = z.strictObject({
  ok: z.literal(false),
  failure: z.enum([
    "unsupported",
    "unauthorized",
    "forbidden",
    "conflict",
    "offline",
    "unavailable",
    "invalid-response",
  ]),
});
export const DesktopDeploymentUpdateStatusResultSchema = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true), data: DesktopUpdateStatusSchema }),
  DesktopDeploymentUpdateFailureSchema,
]);
export type DesktopDeploymentUpdateStatusResult = z.infer<
  typeof DesktopDeploymentUpdateStatusResultSchema
>;
export const DesktopDeploymentUpdateRequestResultSchema = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true), data: DesktopUpdateOperationSchema }),
  DesktopDeploymentUpdateFailureSchema,
]);
export type DesktopDeploymentUpdateRequestResult = z.infer<
  typeof DesktopDeploymentUpdateRequestResultSchema
>;

/** Another computer's updates, held by main so they work where this app can't attach. */
export interface DesktopDeploymentUpdatesBridge {
  status(input: DesktopDeploymentUpdateStatusInput): Promise<DesktopDeploymentUpdateStatusResult>;
  request(
    input: DesktopDeploymentUpdateRequestInput,
  ): Promise<DesktopDeploymentUpdateRequestResult>;
  cancel(waitId: string): Promise<void>;
}

/**
 * A folder somebody chose in the desktop's own file dialog, or null when they
 * closed it without choosing. The path is the dialog's answer, not the page's:
 * a renderer cannot ask for a particular folder, only for a chooser.
 */
export const DesktopPickFolderResultSchema = z
  .strictObject({ path: z.string().min(1).max(1_024) })
  .nullable();
export type DesktopPickFolderResult = z.infer<typeof DesktopPickFolderResultSchema>;

export const DesktopAccessOriginSchema = z
  .string()
  .max(512)
  .superRefine((value, context) => {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      context.addIssue({ code: "custom", message: "Access endpoint must be an absolute URL" });
      return;
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      context.addIssue({ code: "custom", message: "Access endpoint must use HTTP or HTTPS" });
    }
    if (!isBareOrigin(url)) {
      context.addIssue({
        code: "custom",
        message: "Access endpoint must be an uncredentialed origin without a path, query, or hash",
      });
    }
    if (value !== url.origin) {
      context.addIssue({ code: "custom", message: "Access endpoint origin is not canonical" });
    }
    if (!isSecureOrLoopbackOrigin(url)) {
      context.addIssue({ code: "custom", message: "A non-loopback endpoint must use HTTPS" });
    }
  });
export type DesktopAccessOrigin = z.infer<typeof DesktopAccessOriginSchema>;

/**
 * Why a Deployment the Account directory lists could not become a usable local
 * route. These are the honest, actionable distinctions: a Host that is simply
 * unreachable, one whose identity does not match what the Account pinned, one
 * that is no longer active, or one on the wrong side of a protocol epoch.
 * Protocol peers must match this tree's exact version; a mismatched signed
 * authority is not accepted as the pinned identity.
 *
 * The two epoch reasons are deliberately separate, because the repair is on a
 * different machine in each case: `host-too-old` is fixed by whoever runs the
 * deployment, `client-too-old` by whoever holds this app.
 */
export const DesktopDeploymentUnavailableReasonSchema = z.enum([
  "client-too-old",
  "host-too-old",
  "host-unavailable",
  "identity-mismatch",
  "not-active",
]);
export type DesktopDeploymentUnavailableReason = z.infer<
  typeof DesktopDeploymentUnavailableReasonSchema
>;

/**
 * A Deployment the Account directory listed but the Desktop could not turn into
 * a usable route, carried far enough to be shown. The name travels with the
 * reason because the surface that renders it has nothing else to call the place:
 * an unavailable Deployment never entered the local catalog.
 */
export const DeploymentAccessUnavailableSchema = z.strictObject({
  deploymentId: DeploymentIdSchema,
  name: z.string().trim().min(1).max(120),
  /** The computer it runs on, as the account knows it: never `name`, which stays after a move. */
  computer: z.string().trim().min(1).max(120).nullable().optional(),
  reason: DesktopDeploymentUnavailableReasonSchema,
  /** What it runs on, so one that doesn't answer is said the right way. Absent from older apps. */
  kind: z.enum(["cloud", "computer", "server"]).optional(),
});
export type DeploymentAccessUnavailable = z.infer<typeof DeploymentAccessUnavailableSchema>;

export const DesktopDeploymentRouteSchema = z.strictObject({
  kind: z.enum(["canonical", "direct"]),
  origin: DesktopAccessOriginSchema,
  selected: z.boolean(),
});

/**
 * How this Desktop reaches one Deployment right now. `owner` is the Personal
 * Host this app supervises and is currently running; `connect` and `private`
 * are the two signed Personal remote routes; `native` is every direct or
 * canonical HTTPS route. `null` is a listed Deployment with no usable route —
 * an Account's projection of a computer that is switched off.
 */
export const DesktopAccessSchema = z.enum(["owner", "native", "connect", "private"]);
export type DesktopAccess = z.infer<typeof DesktopAccessSchema>;

export const DesktopDeploymentSummarySchema = z.strictObject({
  authorityKey: z.string().min(1).max(512).optional(),
  access: DesktopAccessSchema.nullable(),
  activeOrigin: DesktopAccessOriginSchema,
  canonicalOrigin: CanonicalOriginSchema,
  id: DeploymentIdSchema,
  kind: DeploymentDisplayKindSchema,
  lastUsedAt: IsoDateTimeSchema.nullable(),
  name: z.string().trim().min(1).max(120),
  onThisComputer: z.boolean(),
  routes: z.array(DesktopDeploymentRouteSchema).min(1).max(8),
});
export type DesktopDeploymentSummary = z.infer<typeof DesktopDeploymentSummarySchema>;

export const DesktopDeploymentSelectionSchema = z.strictObject({
  deployments: z.array(DesktopDeploymentSummarySchema).max(100),
  revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  schemaVersion: z.literal(1),
  selectedDeploymentId: DeploymentIdSchema.nullable(),
});
export type DesktopDeploymentSelection = z.infer<typeof DesktopDeploymentSelectionSchema>;

export const DesktopAccountAuthStatusSchema = z.enum([
  "signed-out",
  "authorizing",
  "signed-in",
  "error",
]);
export type DesktopAccountAuthStatus = z.infer<typeof DesktopAccountAuthStatusSchema>;

const DesktopAccountAuthSubjectStateSchema = z
  .strictObject({
    available: z.boolean(),
    detail: z.string().min(1).max(1_000).nullable(),
    identity: z
      .strictObject({
        email: z.email().max(320).optional(),
        issuer: z.url(),
        /** Provider this session signed in with (`apple` or `google`), when known. */
        signInProvider: AccountSignInProviderSchema.optional(),
        subject: z.string().min(1).max(200),
      })
      .nullable(),
    status: DesktopAccountAuthStatusSchema,
  })
  .superRefine((state, context) => {
    if (state.status === "signed-in" && state.identity === null) {
      context.addIssue({
        code: "custom",
        message: "A signed-in Desktop Account session requires an identity",
        path: ["identity"],
      });
    }
    if (state.status === "signed-out" && state.identity !== null) {
      context.addIssue({
        code: "custom",
        message: "A signed-out Desktop Account session cannot retain an identity",
        path: ["identity"],
      });
    }
  });

export const DesktopAccountAuthStateSchema = z.strictObject({
  account: DesktopAccountAuthSubjectStateSchema,
  schemaVersion: z.literal(2),
});
export type DesktopAccountAuthState = z.infer<typeof DesktopAccountAuthStateSchema>;

/** Only verified, non-authorizing metadata crosses from main to a reconnecting renderer. */
export const DesktopHomeVerificationSchema = z.union([
  z.strictObject({
    capabilities: z.array(HostCapabilitySchema).max(64),
    currentApiVersion: z.int().positive(),
  }),
  z.enum(["client-too-old", "host-too-old", "identity-mismatch", "unreachable"]),
]);
export type DesktopHomeVerification = z.infer<typeof DesktopHomeVerificationSchema>;

export const DesktopSelectDeploymentInputSchema = z.strictObject({
  deploymentId: DeploymentIdSchema,
});
export type DesktopSelectDeploymentInput = z.infer<typeof DesktopSelectDeploymentInputSchema>;

export const DesktopAddDirectRouteInputSchema = z.strictObject({
  deploymentId: DeploymentIdSchema,
  origin: DesktopAccessOriginSchema,
});
export type DesktopAddDirectRouteInput = z.infer<typeof DesktopAddDirectRouteInputSchema>;

/**
 * Connects a fresh Desktop client to a Home at its own address, verifying
 * ordinary signed discovery and delegating authentication to that Host's
 * native OAuth surface. Electron main derives every Deployment identity and
 * catalog field from those signed documents; the renderer cannot infer or
 * assert a Deployment kind.
 */
export const DesktopConnectPrivateDeploymentInputSchema = z.strictObject({
  kind: z.literal("address"),
  origin: DesktopAccessOriginSchema,
});
export type DesktopConnectPrivateDeploymentInput = z.infer<
  typeof DesktopConnectPrivateDeploymentInputSchema
>;

export const DesktopSetDeploymentRouteInputSchema = z.strictObject({
  deploymentId: DeploymentIdSchema,
  origin: DesktopAccessOriginSchema.nullable(),
});
export type DesktopSetDeploymentRouteInput = z.infer<typeof DesktopSetDeploymentRouteInputSchema>;

/**
 * The words a person ever reads about whether a place is usable. The schema
 * lives here because it travels on the wire inside the access snapshot; what
 * each word *says* — its label, its tone, whether it can be opened — is
 * defined exactly once in `./deployment-status.js`. `checking` is the honest
 * word while a check is under way: nothing about the place is claimed yet.
 */
export const DeploymentStatusSchema = z.enum([
  "ready",
  "starting",
  "checking",
  "attention",
  "offline",
]);
export type DeploymentStatus = z.infer<typeof DeploymentStatusSchema>;

/**
 * A status plus, when the place is not plainly ready, the one short sentence
 * that tells a person what happened and what they can do about it. `label`
 * names the condition when the status word alone would be too vague to act
 * on — "Remote access off" rather than "Offline".
 */
export const DeploymentStatusInfoSchema = z.strictObject({
  label: z.string().trim().min(1).max(40).optional(),
  reason: z.string().trim().min(1).max(2_000).nullable(),
  status: DeploymentStatusSchema,
});
export type DeploymentStatusInfo = z.infer<typeof DeploymentStatusInfoSchema>;

export const DeploymentAccessSourceSchema = z.enum(["account", "manual", "this-device"]);

/**
 * What this Desktop's own attachment to one Deployment is doing. `idle` is the
 * honest reading for every row this app is simply not attached to, which is
 * every row but the selected one: it says nothing about whether the place is
 * up, which `statusInfo` beside it answers from the authority that knows.
 *
 * `connecting` and `authorizing` are deliberately different words for two
 * different waits. `connecting` is this app waiting on a machine; `authorizing`
 * is this app waiting on a person to finish in their browser, which no amount
 * of waiting here can advance — so it is a state that must be shown, and one a
 * person can always leave.
 */
export const DeploymentConnectionStatusSchema = z.enum([
  "authorizing",
  "connected",
  "connecting",
  "idle",
  "needs-sign-in",
  "offline",
  "needs-remote-access",
]);
export type DeploymentConnectionStatus = z.infer<typeof DeploymentConnectionStatusSchema>;

/**
 * The moves a row offers. Each one is an operation the Desktop will actually
 * run, so nothing here can be advertised and then refused; a state whose only
 * repair lives on another computer offers no action and says so in words.
 */
export const DeploymentConnectionActionSchema = z.enum(["select", "retry", "cancel"]);
export type DeploymentConnectionAction = z.infer<typeof DeploymentConnectionActionSchema>;

export const DeploymentAccessDeploymentSchema = DesktopDeploymentSummarySchema.extend({
  availableActions: z.array(DeploymentConnectionActionSchema).max(3),
  /** Capabilities verified for this attachment; absent/null is still unknown. */
  capabilities: z.array(HostCapabilitySchema).max(64).nullable().optional(),
  currentApiVersion: z.int().positive().optional(),
  attachmentKey: z.string().min(1).max(4096).nullable().optional(),
  /**
   * Whose saved copy of this computer's own Deployment a window may show before its Host answers:
   * the account signed in here, by its stable id. Null shows nothing; absent for any other.
   */
  heldAccount: z.string().min(1).max(1_000).nullable().optional(),
  failure: z.lazy(() => DeploymentAccessFailureSchema).nullable(),
  /**
   * The computer it runs on, as the account knows it, and null until it does. Never `name`: that is
   * the Opensteer's own, and stays the one of its first computer after a move.
   */
  computer: z.string().trim().min(1).max(120).nullable().optional(),
  /** True when the Account listing says this routed Mac's liveness lapsed. */
  mainComputerAsleep: z.boolean().optional(),
  /** True when the Account listing says the person signed out on the main computer. */
  mainComputerSignedOut: z.boolean().optional(),
  source: DeploymentAccessSourceSchema,
  status: DeploymentConnectionStatusSchema,
  /** What the authority that owns this place says about it, attachment aside. */
  statusInfo: DeploymentStatusInfoSchema,
});
export type DeploymentAccessDeployment = z.infer<typeof DeploymentAccessDeploymentSchema>;

export const DeploymentAccessFailureSchema = z.strictObject({
  code: z
    .string()
    .min(1)
    .max(120)
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u),
  detail: z.string().trim().min(1).max(2_000),
  retryable: z.boolean(),
});
export type DeploymentAccessFailure = z.infer<typeof DeploymentAccessFailureSchema>;

export const DesktopPersonalAccountLinkStatusSchema = z.strictObject({
  account: z.strictObject({ issuer: z.url(), subject: z.string().min(1).max(200) }).nullable(),
  deploymentId: DeploymentIdSchema.nullable(),
  displayName: z.string().trim().min(1).max(120).nullable(),
  status: z.enum([
    "unavailable",
    "unlinked",
    "activating",
    "linked",
    "linked-elsewhere",
    "needs-repair",
    "unlinking",
  ]),
  unlinkStep: z
    .enum([
      "disable-connect",
      "revoke-account-sessions",
      "revoke-connect-resource",
      "remove-host-link",
      "retain-local-data",
    ])
    .nullable(),
});
export type DesktopPersonalAccountLinkStatus = z.infer<
  typeof DesktopPersonalAccountLinkStatusSchema
>;

/**
 * Where the signed-in account's one Opensteer runs, as this Mac's app knows it: what this Mac's
 * own Opensteer is to the account, and the account's Opensteer on another computer, if any.
 * Desktop main derives it from the account's list and this Mac's own Opensteer, and the entry
 * screens read it instead of deriving it again.
 */
export const DesktopMainComputerStandingSchema = z.strictObject({
  /**
   * This Mac's own Opensteer: `none` (there isn't one, or it was replaced by the account's
   * Opensteer elsewhere), `main` (it is the account's Opensteer, or becoming it), `unlinked` (it
   * has no account), `parked` (stopped by Sign out, waiting for its owner), `other-account` (it
   * belongs to an account other than the one signed in), `unknown` (not known yet).
   */
  here: z.enum(["none", "main", "unlinked", "parked", "other-account", "unknown"]),
  /** This Mac's own Opensteer's name, when it has one. */
  hereName: z.string().trim().min(1).max(120).nullable(),
  /**
   * Sent by apps that named the other account whose Opensteer this computer keeps. Never set now:
   * another account's Opensteer is never shown, nor whose it is. It stays so a newer page still
   * reads an older app's standing.
   */
  ownerEmail: z.string().email().max(320).nullable().optional(),
  /**
   * The signed-in account's Opensteer on another computer, when the account has one: what it runs
   * on and, while it can't be opened, why (`opensteerDestination`). Older apps send neither.
   */
  elsewhere: z
    .strictObject({
      deploymentId: DeploymentIdSchema.nullable(),
      /** That computer's own name; null until the account knows it. */
      name: z.string().min(1).max(200).nullable(),
      kind: z.enum(["cloud", "computer", "server"]).optional(),
      cantOpen: z
        .enum(["asleep", "paused", "unreachable", "not-responding", "cloud-stopped"])
        .optional(),
      /** What a stopped Cloud Computer's own page says of it, the words the website shows. */
      cloudReason: z.string().min(1).max(1_000).optional(),
    })
    .nullable(),
  /**
   * The account, from before one Opensteer each, lists several this computer could open: the
   * person chooses which before this computer is added to any of them.
   */
  choose: z.boolean().optional(),
  /**
   * This Mac is already a device of the account's Opensteer `elsewhere` (it was its main computer
   * until Opensteer moved away, or it was added before), so it is never asked to be added again.
   */
  joined: z.boolean().optional(),
  /** The former main computer is carrying its own identity over to this device. */
  handoff: z.enum(["pending", "failed"]).optional(),
  /** Whether the account's list was read for the account signed in now. */
  accountKnown: z.boolean(),
  /** Whether this Mac has a network. */
  online: z.boolean(),
  /**
   * The account's Opensteer can be started anew on this Mac: its main computer hasn't renewed its
   * lease in time, which a computer asleep or off for about an hour hasn't either. Null before
   * that, and when this Mac is the main computer.
   */
  startNew: z
    .strictObject({
      deploymentId: DeploymentIdSchema,
      computerName: z.string().trim().min(1).max(120),
      /** What that main computer is: a Cloud Computer goes on, and is billed, until it is deleted. */
      computerKind: z.enum(["mac", "cloud-computer"]).optional(),
      lastSeenAt: z.iso.datetime({ offset: true }),
      /** This computer still has that Opensteer as it was when it moved away then. */
      keptFrom: z.iso.datetime({ offset: true }).optional(),
    })
    .nullable()
    .optional(),
  /**
   * Sent by apps from before backups were removed, which offered Restore here. Never set now; it
   * stays so a newer page still reads an older app's standing.
   */
  restore: z
    .strictObject({
      deploymentId: DeploymentIdSchema,
      computerName: z.string().trim().min(1).max(120),
      computerKind: z.enum(["mac", "cloud-computer"]).optional(),
      lastSeenAt: z.iso.datetime({ offset: true }),
      lastBackupAt: z.iso.datetime({ offset: true }).nullable(),
    })
    .nullable()
    .optional(),
  /**
   * Opensteer moving onto this Mac, step by step. `kind: "restore"`, `step: "waiting"` and `until`
   * came only from apps that restored from a backup; this app sends `change`, never `waiting`,
   * and `until: null`.
   */
  move: z
    .strictObject({
      kind: z.enum(["change", "restore"]),
      step: z.enum(["waiting", "fetching", "adopting", "starting"]),
      until: z.iso.datetime({ offset: true }).nullable(),
      /**
       * What it waits on: a sign-in, an update, the person after downloads that never
       * authenticated (`download`: Try again or Cancel), space on this Mac, Opensteer starting
       * here, or reaching the account. The last three go on by themselves.
       */
      problem: z.enum(["sign-in", "update", "download", "space", "start", "account"]).nullable(),
      /** For `space`: the least this Mac needs free, when known. */
      neededBytes: z.number().int().min(1).nullable().optional(),
    })
    .nullable()
    .optional(),
  /** Said once, after the fact, until the person dismisses it. */
  notice: z
    .strictObject({
      kind: z.enum([
        "moved-away",
        "move-stopped",
        /** The three `restore-*` kinds came only from apps that restored from a backup. */
        "restore-stopped",
        "restore-failed",
        "restore-blocked",
        /** Start new, asked before a sign-in it needed: the old main computer's lease still runs. */
        "start-new-later",
        /** Start new, asked before a sign-in it needed, didn't go through after it. */
        "start-new-failed",
        /** The same two for going on from what this computer kept. */
        "go-on-later",
        "go-on-failed",
      ]),
      /** For `moved-away`: the computer Opensteer runs on now, when known. */
      computerName: z.string().trim().min(1).max(120).nullable(),
      /** For `start-new-later` and `go-on-later`: when it can be asked again. */
      until: z.iso.datetime({ offset: true }).nullable().optional(),
    })
    .nullable()
    .optional(),
});
export type DesktopMainComputerStanding = z.infer<typeof DesktopMainComputerStandingSchema>;

/** Start new here, for the account's Opensteer named. */
export const DesktopMainComputerChoiceInputSchema = z.strictObject({
  deploymentId: DeploymentIdSchema,
  /** Go on from what this computer kept (`startNew.keptFrom`) instead of empty. */
  fromKept: z.literal(true).optional(),
});
export type DesktopMainComputerChoiceInput = z.infer<typeof DesktopMainComputerChoiceInputSchema>;
/** `cancelled`: kept in the schema for compatibility with older desktop builds. */
export const DesktopStartNewHereResultSchema = z.discriminatedUnion("outcome", [
  z.strictObject({ outcome: z.literal("started") }),
  z.strictObject({ outcome: z.literal("cancelled") }),
  z.strictObject({
    outcome: z.literal("lease-active"),
    leaseEndsAt: z.iso.datetime({ offset: true }),
  }),
]);
export type DesktopStartNewHereResult = z.infer<typeof DesktopStartNewHereResultSchema>;

/**
 * Signing in to the account. `provider` is the button the person pressed in the app: the
 * account's sign-in page goes straight on to it instead of asking again. Absent, the page offers
 * every provider.
 */
/** What a person picks to sign in with: a provider, or their company's own sign-in. */
export const AccountSignInChoiceSchema = z.enum([
  ...AccountSignInProviderSchema.options,
  companySignInHint,
]);
export type AccountSignInChoice = z.infer<typeof AccountSignInChoiceSchema>;
export const DesktopSignInInputSchema = z.strictObject({
  provider: AccountSignInChoiceSchema.optional(),
});
export type DesktopSignInInput = z.infer<typeof DesktopSignInInputSchema>;

/** The address the waiting sign-in opened in the browser; null when none is waiting. */
export const DesktopSignInLinkSchema = z.strictObject({ url: z.url().max(8_192).nullable() });
export type DesktopSignInLink = z.infer<typeof DesktopSignInLinkSchema>;

export const DesktopAddThisMacInputSchema = z.strictObject({ deploymentId: DeploymentIdSchema });
export type DesktopAddThisMacInput = z.infer<typeof DesktopAddThisMacInputSchema>;
export const DesktopAddThisMacResultSchema = z.strictObject({
  /** Whether the account's Opensteer opened; false while its computer is asleep or away. */
  opened: z.boolean(),
});
export type DesktopAddThisMacResult = z.infer<typeof DesktopAddThisMacResultSchema>;

export const DeploymentAccessSnapshotSchema = z.strictObject({
  account: z.strictObject({
    available: z.boolean(),
    detail: z.string().trim().min(1).max(1_000).optional(),
    email: z.string().email().max(320).optional(),
    issuer: z.url().optional(),
    /**
     * The Opensteer website this app's account is managed on: where checkout happens. A bare
     * https origin (loopback http in development), as the app opens nothing else there.
     */
    portalOrigin: DesktopAccessOriginSchema.optional(),
    /** Provider this session signed in with (`apple` or `google`), when known. */
    signInProvider: AccountSignInProviderSchema.optional(),
    status: DesktopAccountAuthStatusSchema,
    subject: z.string().min(1).max(200).optional(),
  }),
  deployments: z.array(DeploymentAccessDeploymentSchema).max(100),
  directoryFailure: DeploymentAccessFailureSchema.nullable().default(null),
  /** Absent from an app that predates it; the entry screens then decide as they did. */
  mainComputer: DesktopMainComputerStandingSchema.optional(),
  personalSetup: DesktopPersonalDeploymentStatusSchema.nullable(),
  personalAccountLink: DesktopPersonalAccountLinkStatusSchema,
  revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  /** The live account is gone, but this computer is still finishing an explicit sign-out. */
  signOutState: z.enum(["finishing", "incomplete"]).optional(),
  selectedDeploymentId: DeploymentIdSchema.nullable(),
  /** Listed Deployments that could not be reached, with the reason each time. */
  unavailable: z.array(DeploymentAccessUnavailableSchema).max(100).default([]),
});
export type DeploymentAccessSnapshot = z.infer<typeof DeploymentAccessSnapshotSchema>;

const DesktopHostPathSchema = z
  .string()
  .min(1)
  .max(4_096)
  .refine((value) => {
    const rawPath = value.split("?", 1)[0] ?? "";
    if (
      !value.startsWith("/") ||
      value.startsWith("//") ||
      rawPath.includes("%") ||
      value.includes("\\") ||
      hasAsciiControl(value) ||
      rawPath.split("/").some((segment) => segment === "." || segment === "..")
    )
      return false;
    let url: URL;
    try {
      url = new URL(value, "https://host.invalid");
    } catch {
      return false;
    }
    return (
      url.origin === "https://host.invalid" &&
      !url.hash &&
      (url.pathname === "/v1" || url.pathname.startsWith("/v1/"))
    );
  }, "Desktop Host paths must remain within /v1 on the selected Host");

export function hasAsciiControl(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 31 || code === 127) return true;
  }
  return false;
}

function boundedUtf8String(minimumBytes: number, maximumBytes: number) {
  return z
    .string()
    .min(minimumBytes > 0 ? 1 : 0)
    .max(maximumBytes)
    .refine((value) => {
      const bytes = new TextEncoder().encode(value).byteLength;
      return bytes >= minimumBytes && bytes <= maximumBytes;
    }, `Value must contain between ${minimumBytes} and ${maximumBytes} UTF-8 bytes`);
}

/**
 * The bundled UI reaches its Hosts with ordinary `fetch` requests to this
 * route, which desktop main answers with the Host's own response. The pin is
 * in the address, so every request names the Deployment it was made for.
 */
export const desktopHostRouteOrigin = "app://opensteer";
/** Desktop main sets Origin to the Home for transport. This names the page showing the frame. */
export const desktopBrowserParentHeader = "x-opensteer-browser-parent";
/**
 * Where the desktop serves one Home's own build of the UI: an origin per Home,
 * so its storage, Host routes and bridge authority are that Home's alone. Its
 * pages reach the Home through the same `/host/` and `/media/` routes, but the
 * desktop bridge admits only the methods that stay within the Home's authority.
 */
export function desktopHomeUiOrigin(deploymentId: DeploymentId): string {
  return `app://${desktopHomeUiHostPrefix}${deploymentId.slice("dep_".length).toLowerCase()}`;
}
const desktopHomeUiHostPrefix = "home-ui-";
const desktopHomeUiHostPattern =
  /^home-ui-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/u;
/** The Home whose own UI runs at `origin`, or null when it is not a Home's own UI. */
export function desktopHomeUiDeploymentId(origin: unknown): DeploymentId | null {
  if (typeof origin !== "string" || !origin.startsWith("app://")) return null;
  const match = desktopHomeUiHostPattern.exec(origin.slice("app://".length));
  if (!match) return null;
  const deploymentId = DeploymentIdSchema.safeParse(`dep_${match[1]}`);
  return deploymentId.success ? deploymentId.data : null;
}
/** The origins a desktop window's UI runs at: the stock app and each Home's own UI. */
export function isDesktopUiOrigin(value: unknown): value is string {
  return value === desktopHostRouteOrigin || desktopHomeUiDeploymentId(value) !== null;
}
/** This page's own desktop UI origin, or the stock one where the page is not a desktop UI. */
export function desktopPageOrigin(): string {
  const origin = (globalThis as { readonly location?: { readonly origin?: unknown } }).location
    ?.origin;
  return isDesktopUiOrigin(origin) ? origin : desktopHostRouteOrigin;
}
const desktopHostRoutePrefix = "/host/";
/** Main names a transport failure here because a protocol response cannot throw one. */
export const desktopHostTransportErrorHeader = "x-opensteer-desktop-transport-error";
export const DesktopHostTransportErrorCodeSchema = z.enum([
  "response-too-large",
  "timed-out",
  "deployment-changed",
  "cancelled",
  "unreachable",
]);
export type DesktopHostTransportErrorCode = z.infer<typeof DesktopHostTransportErrorCodeSchema>;
/**
 * Electron hands main a fresh Request without the renderer's abort signal, so
 * each request carries an unguessable id the renderer cancels it by.
 */
export const desktopHostRequestIdHeader = "x-opensteer-desktop-request";
export const DesktopHostRequestIdSchema = z.uuid();
export const DesktopCancelHostRequestInputSchema = z.strictObject({
  requestId: DesktopHostRequestIdSchema,
});
export type DesktopCancelHostRequestInput = z.infer<typeof DesktopCancelHostRequestInputSchema>;
/** The routes whose bodies are file bytes: the Host API's binary requests. */
export function isDesktopHostUploadPath(pathname: string): boolean {
  return pathname === "/v1/rpc/attachment.upload" || pathname === "/v1/rpc/file.put";
}

export function desktopHostRouteUrl(
  deploymentId: DeploymentId,
  hostUrl: URL,
  origin: string = desktopPageOrigin(),
): string {
  return `${origin}${desktopHostRoutePrefix}${deploymentId}${hostUrl.pathname}${hostUrl.search}`;
}

/** Main records a post-headers stream failure under the request's id for the renderer to recover. */
export function desktopHostStreamErrorRouteUrl(
  requestId: string,
  origin: string = desktopPageOrigin(),
): string {
  return `${origin}${desktopHostRoutePrefix}error/${requestId}`;
}

export function parseDesktopHostStreamErrorRoute(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (
    url.protocol !== "app:" ||
    !isDesktopUiOrigin(`app://${url.host}`) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    return null;
  const match = /^\/host\/error\/([^/]+)$/u.exec(url.pathname);
  if (!match) return null;
  const requestId = DesktopHostRequestIdSchema.safeParse(match[1]);
  return requestId.success ? requestId.data : null;
}

export function parseDesktopHostRoute(
  value: string,
): { readonly deploymentId: DeploymentId; readonly path: string } | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  // Only Chromium knows `app` as a standard scheme; elsewhere its origin reads as opaque.
  if (
    url.protocol !== "app:" ||
    !isDesktopUiOrigin(`app://${url.host}`) ||
    url.username ||
    url.password ||
    url.hash
  )
    return null;
  // Reject dot segments before URL normalization collapses them.
  const afterScheme = value.slice("app://".length);
  const pathStart = afterScheme.indexOf("/");
  if (pathStart < 0) return null;
  const rawPath = afterScheme.slice(pathStart).split(/[?#]/u, 1)[0] ?? "";
  if (rawPath.split("/").some((segment) => segment === "." || segment === "..")) return null;
  const match = /^\/host\/([^/]+)(\/.*)$/u.exec(url.pathname);
  if (!match) return null;
  const deploymentId = DeploymentIdSchema.safeParse(match[1]);
  const path = DesktopHostPathSchema.safeParse(`${match[2]}${url.search}`);
  return deploymentId.success && path.success
    ? { deploymentId: deploymentId.data, path: path.data }
    : null;
}

export const DesktopOpenHostWebSocketInputSchema = z.strictObject({
  /** The Deployment the socket was opened for. */
  expectedDeploymentId: DeploymentIdSchema,
  path: DesktopHostPathSchema,
});
export type DesktopOpenHostWebSocketInput = z.infer<typeof DesktopOpenHostWebSocketInputSchema>;

const DesktopHostWebSocketConnectionIdSchema = z
  .string()
  .regex(
    /^desktop_host_socket_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
  );

export const DesktopOpenHostWebSocketResultSchema = z.strictObject({
  connectionId: DesktopHostWebSocketConnectionIdSchema,
});
export type DesktopOpenHostWebSocketResult = z.infer<typeof DesktopOpenHostWebSocketResultSchema>;

export const DesktopHostWebSocketCommandSchema = z.discriminatedUnion("type", [
  z.strictObject({
    connectionId: DesktopHostWebSocketConnectionIdSchema,
    data: boundedUtf8String(0, 1 * 1_024 * 1_024),
    type: z.literal("text"),
  }),
  z.strictObject({
    connectionId: DesktopHostWebSocketConnectionIdSchema,
    data: z.instanceof(Uint8Array).refine((value) => value.byteLength <= 8 * 1_024 * 1_024),
    type: z.literal("binary"),
  }),
]);
export type DesktopHostWebSocketCommand = z.infer<typeof DesktopHostWebSocketCommandSchema>;

export const DesktopCloseHostWebSocketInputSchema = z.strictObject({
  code: z
    .number()
    .int()
    .refine((value) => value === 1_000 || (value >= 3_000 && value <= 4_999))
    .optional(),
  connectionId: DesktopHostWebSocketConnectionIdSchema,
  reason: boundedUtf8String(0, 123).optional(),
});
export type DesktopCloseHostWebSocketInput = z.infer<typeof DesktopCloseHostWebSocketInputSchema>;

export const DesktopHostWebSocketEventSchema = z.discriminatedUnion("type", [
  z.strictObject({ connectionId: DesktopHostWebSocketConnectionIdSchema, type: z.literal("open") }),
  z.strictObject({
    connectionId: DesktopHostWebSocketConnectionIdSchema,
    data: boundedUtf8String(0, 1 * 1_024 * 1_024),
    type: z.literal("text"),
  }),
  z.strictObject({
    connectionId: DesktopHostWebSocketConnectionIdSchema,
    data: z
      .instanceof(Uint8Array)
      .refine((value) => value.byteLength <= 8 * 1_024 * 1_024 + 20_000),
    type: z.literal("binary"),
  }),
  z.strictObject({
    code: z.number().int().min(0).max(4_999),
    connectionId: DesktopHostWebSocketConnectionIdSchema,
    reason: boundedUtf8String(0, 1_000),
    type: z.literal("close"),
  }),
  z.strictObject({
    connectionId: DesktopHostWebSocketConnectionIdSchema,
    message: boundedUtf8String(1, 1_000),
    type: z.literal("error"),
  }),
]);
export type DesktopHostWebSocketEvent = z.infer<typeof DesktopHostWebSocketEventSchema>;

/**
 * The Agent Phone app this desktop build carries, for setting a phone up over
 * USB from this window. Main reads the fixed bundled pair; the setup engine
 * checks the APK against its manifest before a byte reaches a phone.
 */
export const DesktopAgentPhoneArtifactSchema = z.strictObject({
  bytes: z.instanceof(Uint8Array).refine((bytes) => bytes.byteLength <= agentPhoneApkMaxBytes),
  manifest: AgentPhoneArtifactManifestSchema,
});
export type DesktopAgentPhoneArtifact = z.infer<typeof DesktopAgentPhoneArtifactSchema>;

/** Null is a build packaged without the Agent Phone app. */
export const DesktopReadAgentPhoneArtifactResultSchema = DesktopAgentPhoneArtifactSchema.nullable();

/**
 * Several phones match a page's WebUSB request, so the person picks one.
 *
 * Electron has no device chooser of its own: main answers the request with
 * the one ADB phone plugged in, and asks the page that made the request when
 * there are more. Only the device picked is ever granted to the page.
 */
export const DesktopUsbDeviceChoiceSchema = z.strictObject({
  choiceId: z.uuid(),
  devices: z
    .array(
      z.strictObject({
        deviceId: z.string().min(1).max(128),
        name: z.string().max(256).nullable(),
        serialNumber: z.string().max(256).nullable(),
      }),
    )
    .min(2)
    .max(32),
});
export type DesktopUsbDeviceChoice = z.infer<typeof DesktopUsbDeviceChoiceSchema>;

/** The person's pick from one choice; a null device declines the request. */
export const DesktopChooseUsbDeviceInputSchema = z.strictObject({
  choiceId: z.uuid(),
  deviceId: z.string().min(1).max(128).nullable(),
});
export type DesktopChooseUsbDeviceInput = z.infer<typeof DesktopChooseUsbDeviceInputSchema>;

/** A Desktop setup session reaches only a USB device already chosen by this frame. */
export const DesktopAgentPhoneUsbIdentitySchema = z.strictObject({
  vendorId: z.number().int().min(0).max(65_535),
  productId: z.number().int().min(0).max(65_535),
  serialNumber: boundedUtf8String(0, 256),
});
export type DesktopAgentPhoneUsbIdentity = z.infer<typeof DesktopAgentPhoneUsbIdentitySchema>;
export const DesktopAgentPhoneAdbSessionSchema = z.strictObject({ sessionId: z.uuid() });
export const DesktopAgentPhoneAdbOpenSchema = DesktopAgentPhoneAdbSessionSchema.extend({
  device: DesktopAgentPhoneUsbIdentitySchema,
});
export const DesktopAgentPhoneAdbOpenResultSchema = z.enum(["direct", "connected"]);
export const DesktopAgentPhoneAdbCallSchema = z.discriminatedUnion("kind", [
  DesktopAgentPhoneAdbSessionSchema.extend({
    kind: z.literal("getProp"),
    key: boundedUtf8String(1, 256).regex(/^[a-zA-Z0-9_.-]+$/u),
  }),
  DesktopAgentPhoneAdbSessionSchema.extend({
    kind: z.literal("shell"),
    argv: z.array(boundedUtf8String(0, 16_384)).min(1).max(64),
  }),
  DesktopAgentPhoneAdbSessionSchema.extend({
    kind: z.literal("install"),
    bytes: z
      .instanceof(Uint8Array)
      .refine((bytes) => bytes.byteLength > 0 && bytes.byteLength <= agentPhoneApkMaxBytes),
  }),
  DesktopAgentPhoneAdbSessionSchema.extend({
    kind: z.literal("readFile"),
    path: boundedUtf8String(1, 4_096),
    maxBytes: z
      .number()
      .int()
      .min(1)
      .max(64 * 1_024 * 1_024),
  }),
]);
export const DesktopAgentPhoneAdbResultSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("getProp"), value: boundedUtf8String(0, 65_536) }),
  z.strictObject({
    kind: z.literal("shell"),
    value: z.strictObject({
      exitCode: z.number().int(),
      stdout: boundedUtf8String(0, 1_024 * 1_024),
      stderr: boundedUtf8String(0, 1_024 * 1_024),
    }),
  }),
  z.strictObject({
    kind: z.literal("install"),
    value: z.union([
      z.strictObject({ ok: z.literal(true) }),
      z.strictObject({ ok: z.literal(false), output: boundedUtf8String(0, 65_536) }),
    ]),
  }),
  z.strictObject({
    kind: z.literal("readFile"),
    value: z
      .instanceof(Uint8Array)
      .refine((bytes) => bytes.byteLength <= 64 * 1_024 * 1_024)
      .nullable(),
  }),
]);
export type DesktopAgentPhoneAdbOpen = z.infer<typeof DesktopAgentPhoneAdbOpenSchema>;
export type DesktopAgentPhoneAdbCall = z.infer<typeof DesktopAgentPhoneAdbCallSchema>;
export type DesktopAgentPhoneAdbResult = z.infer<typeof DesktopAgentPhoneAdbResultSchema>;
export interface DesktopAgentPhoneAdbBridge {
  open(
    input: DesktopAgentPhoneAdbOpen,
  ): Promise<z.infer<typeof DesktopAgentPhoneAdbOpenResultSchema>>;
  call(input: DesktopAgentPhoneAdbCall): Promise<DesktopAgentPhoneAdbResult>;
  close(input: z.infer<typeof DesktopAgentPhoneAdbSessionSchema>): Promise<void>;
  onAuthorize(
    listener: (input: z.infer<typeof DesktopAgentPhoneAdbSessionSchema>) => void,
  ): () => void;
}

export const desktopWebUrlMaxBytes = 8192;
export const DesktopWebUrlSchema = z
  .string()
  .min(1)
  .refine((raw) => {
    if (new TextEncoder().encode(raw).byteLength > desktopWebUrlMaxBytes) return false;
    try {
      const url = new URL(raw);
      return (
        (url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password
      );
    } catch {
      return false;
    }
  }, "A web link must be a valid HTTP or HTTPS URL.");
export const DesktopPersonalOldDataStateSchema = z.strictObject({
  kind: z.literal("old-data"),
  deploymentId: DeploymentIdSchema,
  entries: z
    .array(
      z.strictObject({
        source: z.string().min(1).max(4096),
        destination: z.string().min(1).max(4096),
      }),
    )
    .length(5),
});
export type DesktopPersonalOldDataState = z.infer<typeof DesktopPersonalOldDataStateSchema>;

export const DesktopWebLinkRequestSchema = z.strictObject({
  deploymentId: DeploymentIdSchema,
  userId: UserIdSchema,
  identity: BrowserOpenIdentitySchema,
  placement: BrowserPlacementSelectorSchema.optional(),
});
export type DesktopWebLinkRequest = z.infer<typeof DesktopWebLinkRequestSchema>;
export const DesktopWebLinkSchema = z.strictObject({
  type: z.literal("open-web-url"),
  id: z.uuid(),
  url: DesktopWebUrlSchema,
  request: DesktopWebLinkRequestSchema.optional(),
  generation: z.uuid().optional(),
  /** Main's wall-clock receipt time, so a person's later choice of view covers links still waiting. */
  receivedAt: z.number().int().nonnegative().optional(),
});
export type DesktopWebLink = z.infer<typeof DesktopWebLinkSchema>;
export const DesktopWebLinkDeliverySchema = z.strictObject({
  deploymentId: DeploymentIdSchema,
  acknowledgedId: z.uuid().optional(),
  dismissedId: z.uuid().optional(),
  bind: z
    .strictObject({
      id: z.uuid(),
      identity: BrowserOpenIdentitySchema,
      placement: BrowserPlacementSelectorSchema.optional(),
    })
    .optional(),
  generation: z.uuid(),
  userId: UserIdSchema,
  ready: z.boolean(),
});
export type DesktopWebLinkDelivery = z.infer<typeof DesktopWebLinkDeliverySchema>;

/**
 * A web page a person followed out of a published app by a way the app's own
 * page could not route (a window it opened, a navigation of its frame). Main
 * never opens it itself: the page decides where it goes, as for every app link.
 */
export const DesktopAppLinkSchema = z.strictObject({
  url: DesktopWebUrlSchema,
  /** The app document that asked, so the page credits only a press in that app's own frame. */
  source: z.string().min(1).max(8192),
});
export type DesktopAppLink = z.infer<typeof DesktopAppLinkSchema>;

export const DesktopPersonalTabCommandSchema = z.union([
  DesktopWebLinkSchema,
  z.strictObject({
    type: z.enum(["new-tab", "reopen-closed-tab", "next-tab", "previous-tab"]),
  }),
  /** `held`: the key is being held down, not pressed again. */
  z.strictObject({ type: z.literal("close-tab"), held: z.literal(true).optional() }),
  z.strictObject({ type: z.literal("select-tab"), index: z.number().int().min(1).max(9) }),
]);
export type DesktopPersonalTabCommand = z.infer<typeof DesktopPersonalTabCommandSchema>;

const windowCoordinate = z.number().finite().min(-32_768).max(32_768);
const windowExtent = z.number().finite().min(0).max(32_768);

/** App CSS pixels in the app window's content area; main converts these to window DIPs. */
export const DesktopWindowRectSchema = z.strictObject({
  height: windowExtent,
  width: windowExtent,
  x: windowCoordinate,
  y: windowCoordinate,
});
export type DesktopWindowRect = z.infer<typeof DesktopWindowRectSchema>;

export const DesktopBrowserPresentationIdSchema = z.uuid().brand<"DesktopBrowserPresentationId">();
export type DesktopBrowserPresentationId = z.infer<typeof DesktopBrowserPresentationIdSchema>;

/**
 * Increases every time a presentation shows another surface; work addressed
 * to an older revision is discarded.
 */
const DesktopBrowserPresentationRevisionSchema = z
  .number()
  .int()
  .min(0)
  .max(Number.MAX_SAFE_INTEGER);

export const DesktopBrowserPresentationLocalInputSchema = z.strictObject({
  sessionId: BrowserSessionIdSchema,
});
export type DesktopBrowserPresentationLocalInput = z.infer<
  typeof DesktopBrowserPresentationLocalInputSchema
>;

export const DesktopBrowserPresentInputSchema = z.strictObject({
  rect: DesktopWindowRectSchema,
  sessionId: BrowserSessionIdSchema,
  surfaceId: BrowserSurfaceIdSchema,
});
export type DesktopBrowserPresentInput = z.infer<typeof DesktopBrowserPresentInputSchema>;

export const DesktopBrowserPresentResultSchema = z.strictObject({
  presentationId: DesktopBrowserPresentationIdSchema,
  revision: DesktopBrowserPresentationRevisionSchema,
});
export type DesktopBrowserPresentResult = z.infer<typeof DesktopBrowserPresentResultSchema>;

/** Local command channel. A command can only address the currently placed revision. */
export const DesktopBrowserLocalCommandSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("tab.requestClose") }),
  z.strictObject({ type: z.literal("navigation.go"), url: PageOpenUrlSchema }),
  z.strictObject({ type: z.literal("navigation.back") }),
  z.strictObject({ type: z.literal("navigation.forward") }),
  z.strictObject({
    type: z.literal("navigation.goToHistory"),
    index: z.number().int().nonnegative().safe(),
  }),
  z.strictObject({ type: z.literal("navigation.reload"), ignoreCache: z.boolean().optional() }),
  z.strictObject({ type: z.literal("navigation.stop") }),
  z.strictObject({ type: z.literal("zoom.set"), factor: z.number().min(0.25).max(5) }),
  z.strictObject({ type: z.literal("zoom.reset") }),
]);
export type DesktopBrowserLocalCommand = z.infer<typeof DesktopBrowserLocalCommandSchema>;

/** A local page has an identity before it has a window placement or a Host viewer. */
export const DesktopLocalPageOpenSchema = z.strictObject({
  type: z.literal("open"),
  deploymentId: DeploymentIdSchema,
  runnerId: RunnerIdSchema,
  tabId: BrowserSurfaceIdSchema.refine(
    (id) => id.startsWith("bsf_") && z.uuid().safeParse(id.slice(4)).success,
  ),
  profileId: BrowserProfileIdSchema.nullable(),
  url: PageOpenUrlSchema,
});
export type DesktopLocalPageOpen = z.infer<typeof DesktopLocalPageOpenSchema>;
const DesktopLocalPageCommandSchema = z.discriminatedUnion("type", [
  DesktopLocalPageOpenSchema,
  z.strictObject({
    type: z.enum(["requestClose", "discard"]),
    sessionId: BrowserSessionIdSchema,
    tabId: BrowserSurfaceIdSchema,
  }),
  z.strictObject({
    type: z.literal("capturePreview"),
    sessionId: BrowserSessionIdSchema,
    tabId: BrowserSurfaceIdSchema,
    url: PageOpenUrlSchema,
  }),
]);

export const DesktopBrowserPresentationUpdateInputSchema = z.union([
  z.strictObject({ localPage: DesktopLocalPageCommandSchema, local: z.never().optional() }),
  z.strictObject({
    local: z
      .strictObject({
        revision: DesktopBrowserPresentationRevisionSchema,
        surfaceId: BrowserSurfaceIdSchema,
        command: DesktopBrowserLocalCommandSchema,
      })
      .optional(),
    presentationId: DesktopBrowserPresentationIdSchema,
    rect: DesktopWindowRectSchema.optional(),
    surfaceId: BrowserSurfaceIdSchema.optional(),
  }),
]);
export type DesktopBrowserPresentationUpdateInput = z.infer<
  typeof DesktopBrowserPresentationUpdateInputSchema
>;

export const DesktopBrowserPresentationUpdateResultSchema = z.strictObject({
  sessionId: BrowserSessionIdSchema.optional(),
  closed: z.boolean().optional(),
  preview: z
    .strictObject({
      base64: z
        .string()
        .min(1)
        .max(256 * 1024),
      width: z.number().int().positive(),
      height: z.number().int().positive(),
      url: z.string().max(16_384),
    })
    .nullable()
    .optional(),
  revision: DesktopBrowserPresentationRevisionSchema,
});
export type DesktopBrowserPresentationUpdateResult = z.infer<
  typeof DesktopBrowserPresentationUpdateResultSchema
>;

export const DesktopBrowserPresentationTargetSchema = z.strictObject({
  presentationId: DesktopBrowserPresentationIdSchema,
  revision: DesktopBrowserPresentationRevisionSchema,
});
export type DesktopBrowserPresentationTarget = z.infer<
  typeof DesktopBrowserPresentationTargetSchema
>;

/** Why a native page left the window; every reason is final for that presentation. */
export const DesktopBrowserPresentationEndSchema = z.enum([
  "access-ended",
  "page-closed",
  "released",
  "renderer-gone",
  "runtime-stopped",
]);
export type DesktopBrowserPresentationEnd = z.infer<typeof DesktopBrowserPresentationEndSchema>;

/** A key the app handles that was pressed while a native page had the keyboard. */
export const DesktopForwardedKeySchema = z.strictObject({
  alt: z.boolean(),
  code: z.string().min(1).max(64),
  ctrl: z.boolean(),
  key: z.string().min(1).max(64),
  meta: z.boolean(),
  shift: z.boolean(),
});
export type DesktopForwardedKey = z.infer<typeof DesktopForwardedKeySchema>;

export const DesktopBrowserPresentationEventSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("local-tab-ended"),
    tabId: BrowserSurfaceIdSchema,
    sessionId: BrowserSessionIdSchema,
  }),
  z.strictObject({
    type: z.literal("local-tab"),
    openerTabId: BrowserSurfaceIdSchema.optional(),
    background: z.boolean().optional(),
    tabId: BrowserSurfaceIdSchema,
    sessionId: BrowserSessionIdSchema,
    url: z.string().max(16_384),
    title: z.string().max(1_024),
    loading: z.boolean(),
    pendingUrl: z.string().max(16_384).nullable(),
    progress: z.number().min(0).max(1).nullish(),
    navigationError: BrowserNavigationErrorSchema.nullable(),
    history: BrowserTabHistorySchema.nullish(),
  }),
  z.strictObject({
    type: z.literal("close-requested"),
    presentationId: DesktopBrowserPresentationIdSchema,
    revision: DesktopBrowserPresentationRevisionSchema,
    surfaceId: BrowserSurfaceIdSchema,
    /** The key is being held down, not pressed again. */
    held: z.literal(true).optional(),
  }),
  z.strictObject({
    type: z.literal("navigation"),
    presentationId: DesktopBrowserPresentationIdSchema,
    revision: DesktopBrowserPresentationRevisionSchema,
    sessionId: BrowserSessionIdSchema,
    surfaceId: BrowserSurfaceIdSchema,
    url: z.string().max(16_384),
    pendingUrl: z.string().max(16_384).nullable(),
    loading: z.boolean(),
    progress: z.number().min(0).max(1).nullable(),
    navigationError: BrowserNavigationErrorSchema.nullable(),
    history: BrowserTabHistorySchema.nullish(),
    canGoBack: z.boolean(),
    canGoForward: z.boolean(),
    zoomFactor: z.number().finite().positive(),
  }),
  z.strictObject({
    zoomFactor: z.number().finite().positive().optional(),
    /** The app view's zoom factor: one of the renderer's CSS pixels spans this many window DIPs. */
    appZoomFactor: z.number().finite().positive(),
    bounds: DesktopWindowRectSchema,
    croppedRight: z.boolean(),
    croppedBottom: z.boolean(),
    /** Whether a glass window draws marks over the page; Linux has none. */
    glass: z.boolean(),
    /** The ledger's geometry revision the page is laid out at; agent pointers name the one they were measured in. */
    geometryRevision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    /** The page is rendering in its resting window instead of the app window. */
    parked: z.boolean().optional(),
    presentationId: DesktopBrowserPresentationIdSchema,
    revision: DesktopBrowserPresentationRevisionSchema,
    /** The stage the page was placed in; bounds differ from it only for a page of another size. */
    stage: DesktopWindowRectSchema,
    sessionId: BrowserSessionIdSchema,
    surfaceId: BrowserSurfaceIdSchema,
    type: z.literal("placed"),
    /** The CSS size the page is laid out at: the agent's size when it set one. */
    viewport: z.strictObject({ height: windowExtent.positive(), width: windowExtent.positive() }),
  }),
  z.strictObject({
    presentationId: DesktopBrowserPresentationIdSchema,
    reason: DesktopBrowserPresentationEndSchema,
    type: z.literal("ended"),
  }),
  z.strictObject({
    activeMatch: z.number().int().min(0),
    final: z.boolean(),
    matches: z.number().int().min(0),
    presentationId: DesktopBrowserPresentationIdSchema,
    revision: DesktopBrowserPresentationRevisionSchema,
    type: z.literal("find"),
  }),
  z.strictObject({
    active: z.boolean(),
    presentationId: DesktopBrowserPresentationIdSchema,
    revision: DesktopBrowserPresentationRevisionSchema,
    type: z.literal("fullscreen"),
  }),
  z.strictObject({
    autofillOnly: z.boolean().optional(),
    key: DesktopForwardedKeySchema,
    type: z.literal("key"),
  }),
  z.strictObject({ focused: z.boolean(), type: z.literal("window-focus") }),
  /** The page's profile gained, lost or changed an extension: read `extensions` again. */
  z.strictObject({
    presentationId: DesktopBrowserPresentationIdSchema,
    type: z.literal("extensions"),
  }),
  /** The person picked an account in the autofill popup showing `sceneRevision`. */
  z.strictObject({
    accountId: z.uuid(),
    presentationId: DesktopBrowserPresentationIdSchema,
    sceneRevision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    type: z.literal("autofill-choice"),
  }),
  /** The popup closed without a choice: an outside click, the window leaving, or the page moving away. */
  z.strictObject({
    presentationId: DesktopBrowserPresentationIdSchema,
    sceneRevision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    type: z.literal("autofill-dismiss"),
  }),
  /** Ready local profile IDs currently held on disk for the selected deployment's local runner. */
  z.strictObject({
    deploymentId: DeploymentIdSchema.nullable(),
    profileIds: z.array(BrowserProfileIdSchema).max(1_024),
    runnerId: RunnerIdSchema.nullable(),
    type: z.literal("local-profiles"),
  }),
]);
export type DesktopBrowserPresentationEvent = z.infer<typeof DesktopBrowserPresentationEventSchema>;

export const DesktopBrowserLocalProfilesSchema = z.strictObject({
  deploymentId: DeploymentIdSchema.nullable(),
  profileIds: z.array(BrowserProfileIdSchema).max(1_024),
  runnerId: RunnerIdSchema.nullable(),
});
export type DesktopBrowserLocalProfiles = z.infer<typeof DesktopBrowserLocalProfilesSchema>;

export const DesktopBrowserOverlayInputSchema = z.strictObject({
  overlayId: z.uuid(),
});
export type DesktopBrowserOverlayInput = z.infer<typeof DesktopBrowserOverlayInputSchema>;

/**
 * Names the UI piece holding an acquired overlay, for diagnostics only. A separate, optional
 * message so either side of a version skew simply skips it: the overlay input stays strict.
 */
export const DesktopBrowserOverlaySourceSchema = z.strictObject({
  overlayId: z.uuid(),
  source: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/),
});
export type DesktopBrowserOverlaySource = z.infer<typeof DesktopBrowserOverlaySourceSchema>;

export const DesktopBrowserFindInputSchema = z.strictObject({
  findNext: z.boolean(),
  forward: z.boolean(),
  presentationId: DesktopBrowserPresentationIdSchema,
  query: z.string().min(1).max(1_000),
  revision: DesktopBrowserPresentationRevisionSchema,
});
export type DesktopBrowserFindInput = z.infer<typeof DesktopBrowserFindInputSchema>;

export const DesktopGlassCursorSchema = z.strictObject({
  color: MarkColorSchema.nullable(),
  home: z.boolean(),
  icon: IconNameSchema.nullable(),
  leaving: z.boolean(),
  threadId: ThreadIdSchema,
  title: z.string().max(200),
  x: z.number().finite(),
  y: z.number().finite(),
});
export type DesktopGlassCursor = z.infer<typeof DesktopGlassCursorSchema>;

/** Marks drawn over a native page: never controls. */
export const DesktopGlassSceneSchema = z.strictObject({
  croppedBottom: z.boolean(),
  croppedRight: z.boolean(),
  cursors: z.array(DesktopGlassCursorSchema).max(32),
  /**
   * The page geometry the cursors' points were measured in. Points measured
   * in new geometry are a new layout: the glass redraws them there at once.
   */
  geometryRevision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  reducedMotion: z.boolean(),
});
export type DesktopGlassScene = z.infer<typeof DesktopGlassSceneSchema>;

export const DesktopBrowserGlassInputSchema = z.strictObject({
  presentationId: DesktopBrowserPresentationIdSchema,
  revision: DesktopBrowserPresentationRevisionSchema,
  scene: DesktopGlassSceneSchema.nullable(),
});
export type DesktopBrowserGlassInput = z.infer<typeof DesktopBrowserGlassInputSchema>;

/** What the glass page over a native page receives; it draws marks and takes no input. */
export interface OpensteerGlassBridge {
  onScene(listener: (scene: DesktopGlassScene | null) => void): () => void;
}

/**
 * The autofill chooser main shows under a native page's field. The renderer
 * owns the offer and its state; main only places, draws and reports choices.
 * `anchor` is the field's box in the page's CSS pixels.
 */
export const DesktopAutofillSceneSchema = z.strictObject({
  accounts: z
    .array(
      z.strictObject({
        id: z.uuid(),
        label: z.string().min(1).max(200).nullable(),
        username: z.string().max(1_024),
      }),
    )
    .min(1)
    .max(personFillMaxAccounts),
  anchor: z.strictObject({
    height: z.number().finite().nonnegative(),
    width: z.number().finite().nonnegative(),
    x: z.number().finite(),
    y: z.number().finite(),
  }),
  highlighted: z
    .number()
    .int()
    .min(0)
    .max(personFillMaxAccounts - 1),
  reducedMotion: z.boolean(),
  role: PersonFillRoleSchema,
  sceneRevision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
});
export type DesktopAutofillScene = z.infer<typeof DesktopAutofillSceneSchema>;

export const DesktopBrowserAutofillInputSchema = z.strictObject({
  presentationId: DesktopBrowserPresentationIdSchema,
  revision: DesktopBrowserPresentationRevisionSchema,
  scene: DesktopAutofillSceneSchema.nullable(),
});
export type DesktopBrowserAutofillInput = z.infer<typeof DesktopBrowserAutofillInputSchema>;

/**
 * The popup page draws its panel this many CSS pixels inside its window on
 * every side, leaving room for the panel's shadow.
 */
export const desktopAutofillPopupInset = 16;

/**
 * What the autofill popup page receives and reports; it has no Desktop bridge.
 * Main keeps the window hidden until the page has measured the scene's panel.
 */
export interface OpensteerAutofillPopupBridge {
  onScene(listener: (scene: DesktopAutofillScene | null) => void): () => void;
  /** The panel's size in CSS pixels for `sceneRevision`, without the inset. */
  measured(input: {
    readonly sceneRevision: number;
    readonly width: number;
    readonly height: number;
  }): void;
  choose(input: { readonly sceneRevision: number; readonly accountId: string }): void;
}

export const DesktopBrowserNavigationAvailableSchema = z.strictObject({ hardReload: z.boolean() });

/** A Chrome extension ID: 32 letters from a to p. */
export const BrowserExtensionIdSchema = z.string().regex(/^[a-p]{32}$/u);

/** Toolbar button state for one extension on the presented page. */
export const DesktopBrowserExtensionActionSchema = z.strictObject({
  title: z.string().max(512),
  badgeText: z.string().max(64),
  badgeColor: z.string().max(64).nullable(),
  /** Dynamic per-tab or action icon as a PNG data URL when it differs from or supplies the icon. */
  icon: z
    .string()
    .startsWith("data:image/png;base64,")
    .max(256 * 1_024)
    .nullable(),
  hasPopup: z.boolean(),
});
export type DesktopBrowserExtensionAction = z.infer<typeof DesktopBrowserExtensionActionSchema>;

/** One extension of the profile a native page browses as. */
export const DesktopBrowserExtensionSchema = z.strictObject({
  id: BrowserExtensionIdSchema,
  name: z.string().min(1).max(200),
  version: z.string().max(64),
  /** The extension's own icon as a PNG data URL, when it ships one. */
  icon: z
    .string()
    .startsWith("data:image/png;base64,")
    .max(256 * 1_024)
    .nullable(),
  /** Its resolved toolbar button for this page, or null when it declares no `action`. */
  action: DesktopBrowserExtensionActionSchema.nullable(),
  /** Its options page, which opens as an ordinary tab. */
  optionsUrl: z.string().startsWith("chrome-extension://").max(2_048).nullable(),
  /** Loaded from a folder on this computer, not installed from the Chrome Web Store. */
  unpacked: z.boolean(),
});
export type DesktopBrowserExtension = z.infer<typeof DesktopBrowserExtensionSchema>;

export const DesktopBrowserExtensionsSchema = z.strictObject({
  extensions: z.array(DesktopBrowserExtensionSchema).max(256),
});
export type DesktopBrowserExtensions = z.infer<typeof DesktopBrowserExtensionsSchema>;

export const DesktopBrowserExtensionActivationSchema = z.strictObject({
  presentationId: DesktopBrowserPresentationIdSchema,
  revision: DesktopBrowserPresentationRevisionSchema,
  extensionId: BrowserExtensionIdSchema,
  eventType: z.enum(["click", "contextmenu"]),
  /** Button box in window DIPs, used to anchor the extension popup or menu. */
  anchorRect: z.strictObject({
    x: z.number().finite(),
    y: z.number().finite(),
    width: z.number().finite().nonnegative(),
    height: z.number().finite().nonnegative(),
  }),
});
export type DesktopBrowserExtensionActivation = z.infer<
  typeof DesktopBrowserExtensionActivationSchema
>;

export const DesktopBrowserExtensionRemovalSchema = z.strictObject({
  extensionId: BrowserExtensionIdSchema,
  presentationId: DesktopBrowserPresentationIdSchema,
  revision: DesktopBrowserPresentationRevisionSchema,
});
export type DesktopBrowserExtensionRemoval = z.infer<typeof DesktopBrowserExtensionRemovalSchema>;

/** Desktop page commands and native presentation of this process's own Runtime pages. */
export interface DesktopBrowserPresentationBridge {
  /** The selected page's negotiated commands, for this window's menu. */
  setNavigationAvailable?(
    input: z.infer<typeof DesktopBrowserNavigationAvailableSchema>,
  ): Promise<void>;
  /** Whether this process's own runtime holds the session. Locality only, never authority. */
  isLocal(input: DesktopBrowserPresentationLocalInput): Promise<boolean>;
  /** Ready local profile IDs currently held on disk for the selected deployment. */
  localProfiles?(): Promise<DesktopBrowserLocalProfiles>;
  /** Mounts the page once this renderer's control socket for the session has its first snapshot. */
  present(input: DesktopBrowserPresentInput): Promise<DesktopBrowserPresentResult>;
  update(
    input: DesktopBrowserPresentationUpdateInput,
  ): Promise<DesktopBrowserPresentationUpdateResult>;
  release(input: DesktopBrowserPresentationTarget): Promise<void>;
  onEvent(listener: (event: DesktopBrowserPresentationEvent) => void): () => void;
  /** The hosted frame's lease in this window, revoked on removal. */
  setFrameOrigin?(id: string, origin: string | null): Promise<void>;
  setFrameScreenAwake?(id: string, on: boolean): Promise<void>;
  personPresent?(): Promise<boolean>;
  /** Whether this window has focus now; later changes arrive as `window-focus` events. */
  windowFocused(): Promise<boolean>;
  /** Resolves once the app layer is in front of the page; hold it until the overlay has left. */
  acquireOverlay(input: DesktopBrowserOverlayInput): Promise<void>;
  releaseOverlay(input: DesktopBrowserOverlayInput): Promise<void>;
  /** Diagnostics only: which UI piece holds an acquired overlay. Absent on older desktops. */
  describeOverlay?(input: DesktopBrowserOverlaySource): Promise<void>;
  find(input: DesktopBrowserFindInput): Promise<void>;
  stopFind(input: DesktopBrowserPresentationTarget): Promise<void>;
  exitFullscreen(input: DesktopBrowserPresentationTarget): Promise<void>;
  setGlass(input: DesktopBrowserGlassInput): void;
  /**
   * Shows, moves or (with a null scene) hides the autofill popup under the
   * page's field. While shown, main forwards the page's keys as `key` events
   * and keeps ↑, ↓, Return and Esc from reaching the page.
   */
  setAutofill(input: DesktopBrowserAutofillInput): void;
  /** Gives the page the keyboard (Shift-F6, leaving find or the address); only for the current revision in the active window. */
  focusPage(input: DesktopBrowserPresentationTarget): Promise<void>;
  /**
   * The extensions of the page's profile (with their resolved toolbar actions
   * for this page), or null where it has none: Guest keeps no extensions. An
   * `extensions` event says to read them again.
   */
  extensions?(input: DesktopBrowserPresentationTarget): Promise<DesktopBrowserExtensions | null>;
  /** Clicks or right-clicks an extension's toolbar action on this page, anchored to `anchorRect`. */
  activateExtension?(input: DesktopBrowserExtensionActivation): Promise<void>;
  /** Asks the person, in this window, to remove an extension of the page's profile. */
  removeExtension?(input: DesktopBrowserExtensionRemoval): Promise<void>;
  /** Opens the Chrome Web Store in an isolated, extension-free window bound to this profile. */
  openExtensionStore?(input: DesktopBrowserPresentationTarget): Promise<void>;
}

/**
 * The person's Opensteer Cloud Computers, read and changed by main with the Account
 * session it holds. A failure crosses the bridge as words and a kind, never as a
 * thrown error whose class and reason Electron would drop.
 */
export const DesktopCloudComputerFailureSchema = z.strictObject({
  /** `refused`: the Account answered no, and `message` is its own sentence. */
  kind: z.enum(["signed-out", "unreachable", "refused", "unavailable"]),
  message: z.string().min(1).max(1000),
});
export type DesktopCloudComputerFailure = z.infer<typeof DesktopCloudComputerFailureSchema>;
export const DesktopCloudComputerReadResultSchema = z.discriminatedUnion("ok", [
  z.strictObject({
    ok: z.literal(true),
    data: CloudComputerListResponseSchema,
  }),
  z.strictObject({ ok: z.literal(false), failure: DesktopCloudComputerFailureSchema }),
]);
export type DesktopCloudComputerReadResult = z.infer<typeof DesktopCloudComputerReadResultSchema>;
export const DesktopCloudComputerActInputSchema = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("workspace"),
    id: CloudComputerIdSchema,
    request: LinuxWorkspaceChangeRequestSchema,
  }),
  z.strictObject({ action: z.literal("suspend"), id: CloudComputerIdSchema }),
  z.strictObject({ action: z.literal("resume"), id: CloudComputerIdSchema }),
  z.strictObject({
    action: z.literal("delete"),
    id: CloudComputerIdSchema,
    confirmation: z.string().min(1).max(200),
  }),
]);
export type DesktopCloudComputerActInput = z.infer<typeof DesktopCloudComputerActInputSchema>;
export const DesktopCloudComputerActResultSchema = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true), data: CloudComputerViewSchema }),
  z.strictObject({ ok: z.literal(false), failure: DesktopCloudComputerFailureSchema }),
]);
export type DesktopCloudComputerActResult = z.infer<typeof DesktopCloudComputerActResultSchema>;

/** A path in Opensteer's own UI: same-origin, never another origin or scheme. */
export const DesktopOpenStandardUiInputSchema = z.strictObject({
  path: z
    .string()
    .max(2048)
    .regex(/^\/(?![/\\])[^\s\\]*$/u)
    .optional(),
});
export type DesktopOpenStandardUiInput = z.infer<typeof DesktopOpenStandardUiInputSchema>;

/** The exact Home and build the person chose. Main verifies both before leaving Standard. */
export const DesktopHomeUiTargetSchema = z.strictObject({
  deploymentId: DeploymentIdSchema,
  buildId: UiBuildIdSchema,
});
export type DesktopHomeUiTarget = z.infer<typeof DesktopHomeUiTargetSchema>;
export const DesktopStandardUiReasonSchema = z
  .enum(["stock-page", "unsaved", "blocked", "failed"])
  .nullable();
export type DesktopStandardUiReason = z.infer<typeof DesktopStandardUiReasonSchema>;
export const DesktopOpenHomeUiResultSchema = z.enum([
  "opened",
  "changed",
  "blocked",
  "unavailable",
  "failed",
]);
export type DesktopOpenHomeUiResult = z.infer<typeof DesktopOpenHomeUiResultSchema>;

export const DesktopPointShortcutSchema = z.enum(["Alt+Space", "Control+Alt+P", ""]);
export type DesktopPointShortcut = z.infer<typeof DesktopPointShortcutSchema>;

export const DesktopPointStateSchema = z.strictObject({
  available: z.boolean(),
  enabled: z.boolean(),
  shortcut: DesktopPointShortcutSchema,
  activeShortcut: DesktopPointShortcutSchema,
  conflict: z.boolean(),
});
export type DesktopPointState = z.infer<typeof DesktopPointStateSchema>;

export interface DesktopPointBridge {
  get(): Promise<DesktopPointState>;
  setEnabled(enabled: boolean): Promise<DesktopPointState>;
  setShortcut(shortcut: DesktopPointShortcut): Promise<DesktopPointState>;
  onChanged(listener: (state: DesktopPointState) => void): () => void;
}

export const DesktopPointSubscriptionSchema = z
  .strictObject({
    deploymentId: DeploymentIdSchema,
    generation: z.uuid(),
    action: z.enum(["listen", "release", "show", "fit"]),
    height: z.number().int().min(96).max(640).optional(),
  })
  .refine((input) => (input.action === "fit") === (input.height !== undefined), {
    message: "Point panel fit requires a clamped height.",
  });
export type DesktopPointSubscription = z.infer<typeof DesktopPointSubscriptionSchema>;
export const DesktopPointEventSchema = z.strictObject({
  generation: z.uuid(),
  crop: PointCropSchema.nullable(),
  panel: z.uuid().optional(),
  inWorkspace: z.boolean(),
});
export type DesktopPointEvent = z.infer<typeof DesktopPointEventSchema>;

export const DesktopHostedPasskeyRequestSchema = z.strictObject({
  frameId: z.uuid(),
  requestId: z.string().min(1).max(128),
  op: z.enum(["create", "get"]),
  origin: z.string().min(1).max(512),
  committedUrl: z.string().min(1).max(8_192),
  rpId: z.string().min(1).max(253),
  options: z.record(z.string(), z.unknown()),
  timeoutMs: z.number().finite().min(1_000).max(300_000),
});
export type DesktopHostedPasskeyRequest = z.infer<typeof DesktopHostedPasskeyRequestSchema>;

export const DesktopHostedPasskeyCancelSchema = z.strictObject({
  frameId: z.uuid(),
  requestId: z.string().min(1).max(128).optional(),
});
export type DesktopHostedPasskeyCancel = z.infer<typeof DesktopHostedPasskeyCancelSchema>;

export const DesktopHostedPasskeyAnswerSchema = z.union([
  z.strictObject({ responseJson: z.string().min(1).max(65_536) }),
  z.strictObject({
    errorName: z.enum([
      "NotAllowedError",
      "InvalidStateError",
      "NotSupportedError",
      "SecurityError",
      "AbortError",
      "ConstraintError",
      "UnknownError",
    ]),
    errorMessage: z.string().max(512).optional(),
  }),
]);
export type DesktopHostedPasskeyAnswer = z.infer<typeof DesktopHostedPasskeyAnswerSchema>;

export interface OpensteerDesktopBridge {
  /** Subscribe for this login. Only a native menu or shortcut can initiate a pick. */
  onPoint?(
    deploymentId: DeploymentId,
    listener: (
      event: DesktopPointEvent,
      showWorkspace: () => void,
      fitPanel: (height: number) => void,
    ) => void,
  ): () => void;
  /** Point and Ask feature toggle and global shortcut on this Mac. */
  readonly point?: DesktopPointBridge;
  readonly clipboard?: { writeText(text: string): Promise<void> };
  readonly passkeys?: {
    available(): Promise<boolean>;
    present(input: { readonly requestId: string }): Promise<void>;
    performHosted?(input: DesktopHostedPasskeyRequest): Promise<DesktopHostedPasskeyAnswer>;
    cancelHosted?(input: DesktopHostedPasskeyCancel): Promise<void>;
  };
  /** Present only in the desktop app. */
  browserPresentation?: DesktopBrowserPresentationBridge;
  /** Present only in the desktop app. */
  downloads?: DesktopDownloadsBridge;
  /** Present only in the desktop app. */
  updates?: DesktopUpdatesBridge;
  /** Present only in the desktop app; `available` is true only on packaged macOS builds. */
  telemetry?: DesktopTelemetryBridge;
  deploymentUpdates?: DesktopDeploymentUpdatesBridge;
  /** On-device dictation on this Mac. Present only in the desktop app. */
  dictation?: DictationPort;
  personalDataReset?: {
    oldData(): Promise<DesktopPersonalOldDataState | null>;
    /**
     * Plans erasing this Mac's own Opensteer, healthy or not, so `startFresh` can carry it out:
     * what a different account signing in on this Mac is offered. Absent from an older app.
     */
    prepareErase?(): Promise<DesktopPersonalOldDataState>;
    /** Drops a planned Erase the person closed without carrying out. Absent from an older app. */
    cancelErase?(): Promise<void>;
    /**
     * Carries out a planned local data reset. `"cancelled"` is retained for compatibility with
     * older desktop builds.
     */
    startFresh(): Promise<void | "cancelled">;
  };
  webLinkDelivery?(input: DesktopWebLinkDelivery): Promise<DesktopWebLink | null>;
  /**
   * Shows Opensteer's own UI in this window at `path` (default: where this page is), until the
   * window attaches again: the way back a published build can offer. Present only in the
   * desktop app.
   */
  openStandardUi?(path?: string): Promise<void>;
  /** Why this window is staying on Standard while the Home has a compatible build. */
  standardUiReason?(target: DesktopHomeUiTarget): Promise<DesktopStandardUiReason>;
  /** Follow the Home's selection in this window after an explicit Apply or local retry. */
  openHomeUi?(input: DesktopHomeUiTarget): Promise<DesktopOpenHomeUiResult>;
  dismissMcpAuthorization?(requestId: string): Promise<void>;
  onMcpAuthorization?(listener: (target: AgentConnectionAuthorizationTarget) => void): () => void;
  /** The person's Cloud Computers, from the Account this app is signed in to. */
  cloudComputerRead?(): Promise<DesktopCloudComputerReadResult>;
  /** Changes a Cloud Computer or its workspace settings, including worker access. */
  watchHomeSleep?(
    deploymentId: DeploymentId,
    listen: (sleeps: boolean | undefined) => void,
  ): () => void;
  wakeHome?(deploymentId: DeploymentId): Promise<unknown>;
  cloudComputerAct?(input: DesktopCloudComputerActInput): Promise<DesktopCloudComputerActResult>;
  onPersonalTabCommand(listener: (command: DesktopPersonalTabCommand) => void): () => void;
  onAppLink?(listener: (link: DesktopAppLink) => void): () => void;
  reportDisplayDiagnostic?(record: DisplayClientDiagnostic): Promise<void>;
  reportRealtimeDiagnostic?(record: RealtimeFrameDiagnostic): Promise<void>;
  reportRendererFailure?(record: RendererFailureDiagnostic): Promise<void>;
  getLocalVisibility(): Promise<boolean>;
  onLocalVisibilityChanged(listener: (visible: boolean) => void): () => void;
  /** Whether the host desktop window is currently in native full screen. Absent on older shells. */
  isWindowFullScreen?(): Promise<boolean>;
  /** Fires whenever the host desktop window enters or leaves native full screen. Absent on older shells. */
  onWindowFullScreenChanged?(listener: (fullScreen: boolean) => void): () => void;
  /** The Agent Phone app this build carries, or null when it carries none. */
  readAgentPhoneArtifact(): Promise<DesktopAgentPhoneArtifact | null>;
  agentPhoneAdb?: DesktopAgentPhoneAdbBridge;
  iphoneSetup?: import("./desktop-iphone.js").DesktopIphoneSetupBridge;
  /** Several phones answered a WebUSB request from this page; the person picks one. */
  onUsbDeviceChoice(listener: (choice: DesktopUsbDeviceChoice) => void): () => void;
  /** Answers the open USB choice with the person's pick, or declines it. */
  chooseUsbDevice(input: DesktopChooseUsbDeviceInput): Promise<void>;
  /** Opensteer Passwords on this Mac, read without unlocking anything. */
  passwordsStatus(): Promise<DesktopPasswordsStatus>;
  onPasswordsStatusChanged(listener: (status: DesktopPasswordsStatus) => void): () => void;
  /** Brings up the Opensteer Passwords window, which decides between setup and the list. */
  passwordsOpen(): Promise<void>;
  /** This desktop's approval key, for the computer's page on this Mac to register. */
  useComputerViewOnThisMac?(
    input: DesktopUseComputerViewInput,
  ): Promise<DesktopUseComputerViewResult>;

  /** What this computer's system lets agents do, read without prompting. */
  devicePermissions(): Promise<DesktopDevicePermissions>;
  onDevicePermissionsChanged(listener: (state: DesktopDevicePermissions) => void): () => void;
  /**
   * Takes the person at this computer through turning these on, and returns once that has begun:
   * the system's own question where it has one, otherwise its settings with the guide beside them.
   * Nothing but this opens either, and what is already on is skipped.
   */
  turnOnPermissions(input: DesktopTurnOnPermissionsInput): Promise<void>;
  /**
   * The guide window's own calls: what to draw, a native drag of the app its step is about,
   * closing, which is not now, and its height.
   */
  permissionGuide?(): Promise<DesktopPermissionGuide | null>;
  onPermissionGuideChanged?(listener: (guide: DesktopPermissionGuide | null) => void): () => void;
  permissionGuideStartDrag?(): Promise<void>;
  permissionGuideClose?(): Promise<void>;
  permissionGuideFit?(input: DesktopPermissionGuideFitInput): Promise<void>;

  /** Locally listed while choosing apps before a Mac has a Home device ID. */
  computerUseSetupApps?(
    params: ComputerUseInstalledAppsParams,
  ): Promise<z.infer<typeof ComputerUseInstalledAppsResultSchema>>;
  /** Older desktop shells may load a newer Home UI without either Locked Use method. */
  computerUseLockedUseStatus?(): Promise<DesktopLockedUseStatus>;
  /** Installs or removes Locked Use after a local macOS administrator authorizes the change. */
  computerUseLockedUseSet?(input: DesktopSetLockedUseInput): Promise<DesktopLockedUseStatus>;
  addDirect(input: DesktopAddDirectRouteInput): Promise<void>;
  cancel(): Promise<void>;
  /** Abandons one Host request main is forwarding for this renderer. */
  cancelHostRequest(input: DesktopCancelHostRequestInput): Promise<void>;
  closeHostWebSocket(input: DesktopCloseHostWebSocketInput): Promise<void>;
  connectPrivate(input: DesktopConnectPrivateDeploymentInput): Promise<void>;
  createPersonalDeployment(input?: DesktopCreatePersonalDeploymentInput): Promise<void>;
  reverifyHome?(input: DesktopSelectDeploymentInput): Promise<DesktopHomeVerification>;
  getDeploymentAccessSnapshot(): Promise<DeploymentAccessSnapshot>;
  getLocalExecutionStatus(input: DesktopLocalExecutionInput): Promise<DesktopLocalExecutionStatus>;
  onDeploymentAccessSnapshotChanged(
    listener: (snapshot: DeploymentAccessSnapshot) => void,
  ): () => void;
  onHostWebSocketEvent(listener: (event: DesktopHostWebSocketEvent) => void): () => void;
  onLocalExecutionStatusChanged(
    listener: (status: DesktopLocalExecutionStatus) => void,
  ): () => void;
  onNotificationActivated(listener: (target: DesktopNotificationTarget) => void): () => void;
  getNotificationSupport(): Promise<DesktopNotificationSupport>;
  showNotification(input: DesktopNotificationTarget): Promise<DesktopNotificationResult>;
  /** Shows one real notification and reports whether the system let it through. */
  testNotification(): Promise<DesktopNotificationTestResult>;
  /** Opens this app's page in the system's notification settings. */
  openNotificationSettings(): Promise<void>;
  /**
   * Asks this computer's Runner to look for AI engines again — one the person
   * just installed — and to tell the Host when what it can run has changed.
   */
  recheckLocalEngines(): Promise<void>;
  tailscaleStatus(): Promise<DesktopTailscaleStatus>;
  /** Serves this computer's Opensteer over HTTPS on its tailnet, never beyond it. */
  tailscaleShare(): Promise<DesktopTailscaleShareResult>;
  setBadgeCount(input: DesktopBadgeCountInput): Promise<void>;
  setNotificationPreference?(input: DesktopNotificationPreferenceInput): Promise<void>;
  openExternalUrl(input: DesktopOpenExternalUrlInput): Promise<DesktopOpenExternalUrlResult>;
  openAuthorizationUrl?(input: DesktopOpenExternalUrlInput): Promise<DesktopOpenExternalUrlResult>;
  /**
   * Captures a loopback OAuth redirect in this computer's browser for an AI
   * engine running on a remote Home (e.g. an Opensteer Cloud Computer).
   */
  receiveLoopbackAuthCallback?(
    input: DesktopLoopbackAuthCallbackInput,
  ): Promise<DesktopLoopbackAuthCallbackResult>;
  cancelLoopbackAuthCallback?(input: DesktopLoopbackAuthCallbackInput): Promise<void>;
  /** Opens a page in Google Chrome itself, which connecting Chrome needs. */
  openInChrome?(input: DesktopOpenExternalUrlInput): Promise<DesktopOpenInChromeResult>;
  listInstalledBrowsers(): Promise<DesktopInstalledBrowsersResult>;
  /** Called before `begin`, because the Account seals the port into the attempt. */
  prepareIntegrationAuthorizationReturn(
    input: DesktopPrepareIntegrationAuthorizationReturnInput,
  ): Promise<DesktopPrepareIntegrationAuthorizationReturnResult>;
  openIntegrationAuthorization(
    input: DesktopOpenIntegrationAuthorizationInput,
  ): Promise<DesktopOpenIntegrationAuthorizationResult>;
  onIntegrationAuthorizationReturn(
    identity: { readonly deploymentId: string; readonly userId: string },
    listener: (callback: DesktopIntegrationAuthorizationReturn) => void,
  ): () => void;
  finishIntegrationAuthorization(input: DesktopFinishIntegrationAuthorizationInput): Promise<void>;
  openHostWebSocket(input: DesktopOpenHostWebSocketInput): Promise<DesktopOpenHostWebSocketResult>;
  openHostMediaPort?(input?: {
    readonly requestId?: string;
    readonly expectedDeploymentId?: string;
  }): Promise<{ readonly requestId: string }>;
  pickFolder(): Promise<DesktopPickFolderResult>;
  issuePersonalAccountLinkChallenge?(
    input: import("@opensteer/control-plane-protocol").IssuePersonalHostAccountLinkChallengeRequest,
  ): Promise<
    import("@opensteer/control-plane-protocol").IssuePersonalHostAccountLinkChallengeResponse
  >;
  completePersonalAccountLink?(
    input: import("@opensteer/control-plane-protocol").CompletePersonalHostAccountLinkRequest,
  ): Promise<import("@opensteer/control-plane-protocol").CompletePersonalHostAccountLinkResponse>;
  linkPersonal(): Promise<void>;
  reauthorize(): Promise<void>;
  /**
   * Checks every place the person can see now: re-reads the Account's list
   * and proves each place added by hand still answers as itself. Cheap to
   * call whenever a list of places opens; repeated calls share one check.
   */
  checkDeployments(): Promise<void>;
  refreshDirectory(): Promise<void>;
  /** Discards an unusable Account-link journal so a needs-repair Personal Host
   * can be linked or unlinked again. Refused unless repair is actually needed. */
  retry(): Promise<void>;
  select(input: DesktopSelectDeploymentInput): Promise<void>;
  sendHostWebSocket(input: DesktopHostWebSocketCommand): Promise<void>;
  signIn(input?: DesktopSignInInput): Promise<void>;
  /** Opens the waiting sign-in in the browser again. Absent from an older app. */
  reopenSignIn?(): Promise<void>;
  /** The waiting sign-in's address, to paste into another browser. Absent from an older app. */
  signInLink?(): Promise<DesktopSignInLink>;
  signOut(): Promise<void>;
  /**
   * "Add this Mac to Opensteer": this Mac's own Opensteer without an account, if it has one, is
   * stopped and its files left where they are, and the account's Opensteer opens when it can.
   * Absent from an older app.
   */
  addThisMac?(input: DesktopAddThisMacInput): Promise<DesktopAddThisMacResult>;
  /** Start a new Opensteer here when the account's main computer is gone. */
  startNewHere?(input: DesktopMainComputerChoiceInput): Promise<DesktopStartNewHereResult>;
  /** After downloads that never authenticated: download Opensteer again. */
  retryMoveHere?(): Promise<void>;
  /** Stop moving Opensteer to this Mac: the move is cancelled at the account. */
  cancelMoveHere?(): Promise<void>;
  /** The person read the one sentence about the main computer. */
  dismissMainComputerNotice?(): Promise<void>;
  /**
   * Touch ID for one command, then this Mac's device key signs it for its own bound session.
   * Absent from an older app.
   */
  provePresence?(input: DesktopPresenceProveInput): Promise<DesktopPresenceProveResult>;
  prepareDeviceSetup(
    input: DesktopStartLocalRunnerInput,
  ): Promise<import("./devices.js").DevicePreparedIdentity>;
  accountSignOutPreview(): Promise<
    readonly { readonly deploymentId: string; readonly name: string }[]
  >;
  leaveDeployment(input: DesktopLocalExecutionInput): Promise<void>;
  retryDeviceConnection(input: DesktopLocalExecutionInput): Promise<void>;
  setUpDevice(input: DesktopStartLocalRunnerInput): Promise<DesktopLocalExecutionStatus>;
  unlinkPersonal(): Promise<void>;
}

export * from "./desktop-iphone.js";
