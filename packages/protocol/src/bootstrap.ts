import { MachineSummarySchema, WorkspaceReturnSchema } from "./machines.js";
import { HostedBrowserBootstrapSchema } from "./browser.js";
import { TabBootstrapSchema } from "./tabs.js";
import {
  IdleCompactionPolicyViewSchema,
  PersonalSettingsSchema,
  UsageLimitRecoveryPolicyViewSchema,
} from "@opensteer/core";
import {
  AuthSessionIdSchema,
  IdentityEmailSchema,
  PersonNameSchema,
  QuietTaskDaysSchema,
} from "@opensteer/core";
import {
  AuthenticatedUserSchema,
  DeploymentIdSchema,
  ExecutionEnvironmentKindSchema,
  EnvironmentIdSchema,
  ExecutionPreferencesViewSchema,
  HarnessAccentColorSchema,
  HarnessInstanceStateKindSchema,
  HarnessRuntimeRevisionSchema,
  IdentityConfigSchema,
  ThreadIdSchema,
} from "@opensteer/core";
import { z } from "zod";
import { GivenByCompanySchema } from "./company.js";
import { ThreadPlaceReferenceSchema } from "./places.js";

import {
  HarnessModelSettingsMapViewSchema,
  HarnessInstanceCatalogViewSchema,
  RunnerHarnessDriverViewSchema,
} from "./runner.js";

export const HostEnvironmentStatusSchema = z.enum(["connected", "disconnected"]);
export type HostEnvironmentStatus = z.infer<typeof HostEnvironmentStatusSchema>;

export const HostBootstrapEnvironmentSchema = z.object({
  capabilities: z.array(z.string()),
  connected: z.boolean(),
  harnessAuthenticationAllowed: z.boolean(),
  harnessDrivers: z.array(RunnerHarnessDriverViewSchema).max(100),
  harnessCatalogs: z.array(HarnessInstanceCatalogViewSchema).max(100),
  id: z.string().min(1),
  kind: ExecutionEnvironmentKindSchema,
  name: z.string().min(1),
  runnerId: z.string().min(1).nullable(),
  status: HostEnvironmentStatusSchema,
  /** Owner-approved workspace identity for drafts. Never permission to wake or run it. */
  managedWorkspace: z.literal(true).optional(),
  /** Preview guest on this Cloud Computer. Display guidance only, never an access decision. */
  guestComputer: z.literal(true).optional(),
  /** Makers (`aiPlanMakers`) whose plan nobody can newly sign in to on this computer now. */
  aiPlansOff: z.array(z.string()).max(32).optional(),
  /** Where to direct a person with no AI yet. The Home enforces its lease separately. */
  ownKeyOnly: z.literal(true).optional(),
  /** Why this computer is expected back. Display only, never permission to send work. */
  workspaceReturn: WorkspaceReturnSchema.optional(),
  /** Account-confirmed traffic pause. Null during the first status read, absent on older Homes. */
  trafficRestUntil: z.iso.datetime().nullable().optional(),
  /** Asleep, and its memory cannot be woken: it comes back without what was open. */
  startsAnew: z.literal(true).optional(),
  can: z.object({
    executeTasks: z.boolean(),
    /** The owner can ask this Home to wake this computer if it went idle. */
    wakeWorkspace: z.literal(true).optional(),
    /**
     * The computer keeps one automatic-updates preference for its engines,
     * which `harness.automaticUpdates.set` changes.
     */
    automaticEngineUpdates: z.literal(true).optional(),
  }),
  /** When the person stopped agents on this environment's computer, while that holds. */
  agentsStoppedSince: z.string().nullable().optional(),
  /** Opensteer moved here and this computer still takes over the agents' files: work waits. */
  filesArriving: z.literal(true).optional(),
  /** Opensteer moved here a moment ago, and what its tasks left behind goes on here by itself. */
  takingOver: z.literal(true).optional(),
});

export const HostBootstrapHarnessSchema = z.object({
  accentColor: HarnessAccentColorSchema.nullable().optional(),
  extraModelIds: z.array(z.string()).optional(),
  modelSettings: HarnessModelSettingsMapViewSchema.optional(),
  config: z.unknown(),
  driverKind: z.string().min(1),
  enabled: z.boolean(),
  environmentId: z.string().min(1),
  id: z.string().min(1),
  /** Which account of this driver the work location means when nobody names one. */
  isDefault: z.boolean(),
  name: z.string().min(1),
  runtimeRevision: HarnessRuntimeRevisionSchema,
  /** Who this account talks to; one of the sources its engine declares. */
  sourceId: z.string().min(1).max(100),
  stateKind: HarnessInstanceStateKindSchema,
  /** Whether this viewer's defaults may use it unasked; absent means they may. */
  automaticEligible: z.boolean().optional(),
  /** The provider refused a Run and the Home has not seen the account recover. */
  reportedSignedOut: z.boolean().optional(),
  /** The address it was signed in with on the computer it came from. For the person alone. */
  wasSignedInAs: z.string().optional(),
  /** Only an explicit end also allows turning it off. A copy left on another computer can be removed. */
  includedAi: z.enum(["managed", "ended", "removable"]).optional(),
  company: GivenByCompanySchema.optional(),
  /** Why the Home lets nothing run on it now, whatever its state. Absent is no reason. */
  refused: z.string().optional(),
});
export type HostBootstrapHarness = z.infer<typeof HostBootstrapHarnessSchema>;

/**
 * One wire contract imported by the Host and every client. The Host validates
 * it before sending, so a successful response cannot be structurally invalid.
 */
export const AuthenticatedUserViewSchema = z.object(AuthenticatedUserSchema.shape);
export const IdentityConfigViewSchema = z.object({
  ...IdentityConfigSchema.shape,
  deployment: z.object({
    ...IdentityConfigSchema.shape.deployment.shape,
  }),
  oidcProviders: z.array(z.object(IdentityConfigSchema.shape.oidcProviders.element.shape)).max(16),
});

/**
 * The personal owner's name: null shows as "You". While `accountBacked`, the linked Opensteer
 * Account owns it and a name is required.
 */
export const OwnerProfileViewSchema = z.object({
  name: PersonNameSchema.nullable(),
  accountBacked: z.boolean(),
  /** Opaque, while `accountBacked`: the Account and revision of `name`. An edit sends the one it began from. */
  version: z.string().min(1).max(256).nullable(),
  /**
   * The linked Account's email, while `accountBacked` and the Account has sent it: the account a
   * browser this Opensteer signed in through its website is signed in with. Absent from Hosts
   * before it.
   */
  email: IdentityEmailSchema.nullable().optional(),
});
export type OwnerProfileView = z.infer<typeof OwnerProfileViewSchema>;

export const PersonalSettingsViewSchema = z
  .object({
    ...PersonalSettingsSchema.shape,
    aiSetup: PersonalSettingsSchema.shape.aiSetup.optional(),
    agentHome: z.object(PersonalSettingsSchema.shape.agentHome.shape),
    idleCompactionPolicy: IdleCompactionPolicyViewSchema.optional(),
    usageLimitRecovery: UsageLimitRecoveryPolicyViewSchema.optional(),
    /** Conversation history survives permanent removal of its computer. */
    voiceHistories: z
      .array(
        z.object({
          id: ThreadIdSchema,
          createdAt: z.iso.datetime(),
          removed: z.boolean(),
          environmentId: EnvironmentIdSchema.optional(),
        }),
      )
      .optional(),
  })
  .nullable();
export const PersonalCapabilitiesViewSchema = z.object({
  createTasks: z.boolean(),
  useVoice: z.boolean(),
  manageComputers: z.boolean(),
  managePrivateResources: z.boolean(),
});
export const PersonalSessionSurfaceSchema = z.enum(["canonical", "personal-remote"]);
export const PersonalEnvironmentsViewSchema = z.array(HostBootstrapEnvironmentSchema).max(400);
export const PersonalHarnessesViewSchema = z.array(HostBootstrapHarnessSchema).max(400);
export const PersonalMachinesViewSchema = z.array(MachineSummarySchema).max(400);

export const HostBootstrapSchema = z.object({
  /**
   * The personal API version this caller is served. A Host from before the
   * window omits it: it admits a caller only at the caller's minimum.
   */
  apiVersion: z.number().int().positive().optional(),
  deploymentId: DeploymentIdSchema,
  sessionId: AuthSessionIdSchema,
  personalSettings: PersonalSettingsViewSchema,
  can: PersonalCapabilitiesViewSchema,
  tabs: TabBootstrapSchema,
  browser: HostedBrowserBootstrapSchema,
  latestPlaces: z.array(ThreadPlaceReferenceSchema).max(4096),
  environments: PersonalEnvironmentsViewSchema,
  executionPreferences: ExecutionPreferencesViewSchema,
  quietTaskDays: QuietTaskDaysSchema,
  /** Absent from Hosts before `viewer.name.update`; its presence is the capability. */
  ownerProfile: OwnerProfileViewSchema.optional(),
  harnesses: PersonalHarnessesViewSchema,
  identityConfig: IdentityConfigViewSchema,
  machines: PersonalMachinesViewSchema,
  sessionSurface: PersonalSessionSurfaceSchema,
  user: AuthenticatedUserViewSchema,
});

export type HostBootstrap = z.infer<typeof HostBootstrapSchema>;
