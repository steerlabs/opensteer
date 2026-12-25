import {
  plugin_resources,
  opensteer_plugin_resource_update,
} from "@opensteer/agent-tools/plugin-resources";
import {
  BlockedCallSchema,
  BlockedSchema,
  AccessDecisionSchema,
  ToolScopeSchema,
  PluginAccountAccessSchema,
  ThreadIdSchema,
  DeploymentIdSchema,
  PluginAccountConsentSchema,
} from "@opensteer/core";
import type {
  CompanyElsewhere,
  PluginBindingRequest,
  PluginCommitInput,
  PluginPageSource,
  PluginPublisherStanding,
} from "@opensteer/database";
import { isRecord } from "@opensteer/shared/isRecord";
import {
  OAuthBrokerDrivePickerSchema,
  OAuthBrokerPickedFileIdsSchema,
} from "@opensteer/control-plane-protocol/oauth-broker";
import {
  PluginAccountReadinessSchema,
  PluginResourceCategorySchema,
  pluginIconsMaxRefs,
} from "@opensteer/protocol/plugins";
import {
  PluginOAuthClientChoiceSchema,
  PluginSignInServiceSchema,
} from "@opensteer/protocol/plugin-oauth";
import { durablePersonalResourceKinds } from "@opensteer/protocol/resource-kinds";
import { z } from "zod";
import {
  EngineSkillCatalogSchema,
  EngineScheduleSchema,
  EngineScheduledRunSchema,
  EngineWebhookSchema,
  EngineWorkflowSchema,
} from "./engine-feature-schemas.js";

/** The execution caller has a per-invocation suffix; resource identity is task-wide. */
export const pluginCallerSubject = (caller: string) => caller.slice(0, caller.lastIndexOf(":"));

export const JsonSchema = z.json();
export type PluginJson = z.infer<typeof JsonSchema>;
const object = z.record(z.string(), JsonSchema);
const id = z.string().min(1);
export const executionResultBytes = 48_000;
export const interactionBytes = 60_000;
export const ipcMessageBytes = 2 * 1024 * 1024;
// Leave room for the execution and IPC envelopes around a direct attachment.
export const directMcpResultBytes = ipcMessageBytes - 1024;
// A 24 MiB source package can expand sixfold when JSON escapes its text.
const sourceEnvelopeBytes = 160 * 1024 * 1024;
export const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value) ?? "", "utf8");
export const pluginResultTooLarge =
  "Plugin result too large. Return less from the program. Earlier calls may have taken effect; check current state with a safe read and never rerun writes blindly.";
const files = z
  .array(
    z.union([
      z.strictObject({ path: id, content: z.string() }),
      z.strictObject({ path: id, content: z.string(), encoding: z.literal("base64") }),
      z.strictObject({ path: id, object: id, size: z.number().int().nonnegative() }),
    ]),
  )
  .max(10_000)
  .refine(
    (entries) =>
      entries.reduce(
        (size, file) =>
          size +
          ("content" in file
            ? Buffer.byteLength(file.content, "encoding" in file ? "base64" : "utf8")
            : file.size),
        0,
      ) <=
      24 * 1024 * 1024,
    "Plugin source exceeds 24 MiB",
  );
export const CallerSchema = z.strictObject({ caller: id, mode: z.enum(["ask", "automatic"]) });
export type PluginCaller = z.infer<typeof CallerSchema>;
/** The engine owner and caller id of the Deployment's one personal owner acting for themselves. */
export const pluginOwnerId = "personal";
export const ConsentSchema = PluginAccountConsentSchema;
export type PluginConsent = z.infer<typeof ConsentSchema>;
const plugin = z.strictObject({ plugin: id });
const target = { plugin: id, requirement: id, scope: z.enum(["app", "user"]) };
const answer = z.strictObject({
  action: z.enum(["accept", "decline", "cancel"]),
  content: object.optional(),
});
// HTTP bodies cross IPC as base64; a response stream is pulled one chunk at a time.
const raw = z.strictObject({
  url: z.string().url(),
  method: id,
  headers: z.record(z.string(), z.string()),
  body: z.string(),
});
export const RawResponseSchema = z.strictObject({
  status: z.number().int(),
  headers: z.record(z.string(), z.string()),
  body: z.string(),
  stream: z.string().optional(),
});
export const PluginSummarySchema = z.object({
  id,
  name: id,
  slug: id,
  activeVersion: z.string().nullable(),
  page: z.strictObject({ kind: z.literal("plugin"), pluginId: id }).optional(),
});
export const PluginSchema = PluginSummarySchema.extend({
  requirements: z
    .object({
      accounts: z.record(
        z.string(),
        z
          .object({
            scope: z.enum(["app", "user"]),
            provider: id,
            definition: object,
            cardinality: z.enum(["one", "many"]),
          })
          .catchall(JsonSchema),
      ),
    })
    .catchall(JsonSchema),
}).catchall(JsonSchema);
export const AccountSchema = z
  .object({
    id,
    provider: id,
    label: z.string(),
    description: z.string().nullish(),
    identity: z.string().optional(),
  })
  .catchall(JsonSchema);
export const EngineAccountMetadataSchema = z.object({
  links: z.array(
    z.strictObject({
      requirement: id,
      scope: z.enum(["app", "user"]),
      account: id,
      linkedAt: z.number().optional(),
      current: z.boolean(),
      label: z.string().optional(),
      identity: z.string().optional(),
      description: z.string().optional(),
    }),
  ),
  readiness: z.record(
    z.string(),
    z.strictObject({
      state: PluginAccountReadinessSchema,
      consent: ConsentSchema.nullable(),
    }),
  ),
});
export type EngineAccountMetadata = z.infer<typeof EngineAccountMetadataSchema>;
export const VersionSchema = z.object({ id }).catchall(JsonSchema);
const interaction = z
  .object({
    status: z.enum(["approval-required", "input-required"]),
    requestId: id,
    expiresAt: z.number(),
    elicitation: object,
    invocation: object.optional(),
    tool: object.optional(),
  })
  .catchall(JsonSchema);
const agentResult = z
  .object({
    status: z.string(),
    hostPresentation: z.enum(["blocked", "mcp"]).optional(),
    execution: z
      .object({
        ok: z.boolean(),
        value: JsonSchema.optional(),
        error: object.optional(),
        toolCalls: z.array(object),
      })
      .catchall(JsonSchema)
      .optional(),
  })
  .catchall(JsonSchema);
const executionTarget = z.strictObject({
  plugin: id,
  version: id,
  write: z.boolean(),
  accountSelection: id.optional(),
  tool: id.optional(),
  userAccounts: z.array(id).optional(),
});
export type PluginExecutionTarget = z.infer<typeof executionTarget>;

// Private to the Home and its engine. Only the resolved call can be resumed after a restart.
export const PluginWriteReviewSchema = z.strictObject({
  target: executionTarget.required({ tool: true }),
  path: id,
  input: JsonSchema,
});
export type PluginWriteReview = z.infer<typeof PluginWriteReviewSchema>;

export const ExecutionSchema = z.strictObject({
  id,
  caller: id,
  drained: z.literal(true).optional(),
  state: z.enum([
    "running",
    "waiting",
    "answered",
    "completed",
    "cancelled",
    "expired",
    "interrupted",
    "failed",
  ]),
  interaction: interaction
    .refine((value) => jsonBytes(value) <= interactionBytes, "Plugin interaction too large")
    .nullable(),
  result: agentResult
    .refine(
      (value) =>
        jsonBytes(value) <=
        (value.status === "approval-required" || value.status === "input-required"
          ? interactionBytes
          : value.hostPresentation === "mcp"
            ? directMcpResultBytes
            : executionResultBytes),
      "Plugin result too large",
    )
    .optional(),
  reason: z.string().optional(),
  targets: z.array(executionTarget).optional(),
  review: PluginWriteReviewSchema.optional(),
});
export type PluginExecution = z.infer<typeof ExecutionSchema>;
const call = z.strictObject({ path: id, input: JsonSchema });
const search = z.strictObject({
  query: z.string().optional(),
  namespace: z.string().optional(),
  limit: z.number().int().positive().optional(),
  offset: z.number().int().nonnegative().optional(),
});
const execution = z.strictObject({ execution: id });
const management = z.enum([
  "schedules.list",
  "schedules.definitions",
  "schedules.configure",
  "schedules.runNow",
  "schedules.runs",
  "schedules.approval",
  "workflows.list",
  "workflowRuns.start",
  "workflowRuns.list",
  "workflowRuns.get",
  "workflowRuns.stop",
  "webhooks.remove",
  "webhooks.confirmRemoval",
  "webhookSetup.read",
  "webhookSetup.complete",
]);

const unavailableApp = z.object({
  app: id,
  name: id,
  reason: z.string(),
  router: z.string().optional(),
  blocked: BlockedSchema.optional(),
});

/** A sandbox's source as a publish hands it to the engine: its files, read out of Agent home. */
export interface SandboxFiles {
  readonly kind: "files";
  readonly files: z.infer<typeof files>;
}

/**
 * The Home's half of an install: `PluginStore.commitVersion`'s input, prepared by the Host after
 * it reserved the plugin, less what only the build knows. The engine fills in the sandbox part
 * and, when the Host left it open, whether the sandbox's own page is the page. It crosses to
 * the engine process as JSON, so it carries no admission callback: the publication names its
 * publisher, whom the engine's commit admits again in its own transaction.
 */
export type SandboxCommit = Omit<
  PluginCommitInput,
  "sandbox" | "pageSource" | "admit" | "identity" | "binding"
> & {
  readonly binding?: Omit<PluginBindingRequest, "userId" | "pluginId">;
  readonly pageSource?: PluginPageSource;
};
export const SandboxPublicationSchema = z.strictObject({
  commit: z.custom<SandboxCommit>(isRecord),
  publisher: z.custom<PluginPublisherStanding>(isRecord),
  /** Tool names of the staged server part, which the sandbox may not declare as well. */
  serverTools: z.array(z.string()).optional(),
});
export type SandboxPublication = z.infer<typeof SandboxPublicationSchema>;
/** Why the Home's stores refused in the engine, where whoever asked hears their own sentence. */
export const isHomeRefusal = (reason: string | undefined): reason is string =>
  reason === "authority-changed" || reason?.startsWith("company-") === true;

/**
 * What the Home's company has in force, for the Home's stores in the engine, and where on a private
 * network it lets plugins go. `home` are the addresses that are this Home's own, where no private
 * origin leads whatever it names. Nor does one lead to this computer, but for a `development` build,
 * whose services all run on it.
 */
export const EngineCompanySchema = z.strictObject({
  inForce: z.custom<CompanyElsewhere>((value) => value === null || isRecord(value)),
  /** By plugin, its exact origins. */
  origins: z.record(id, z.array(id)),
  home: z.strictObject({
    origins: z.array(id),
    loopbackPorts: z.array(z.number().int()),
    appHostSuffix: id.optional(),
  }),
  development: z.literal(true).optional(),
});
export type EngineCompany = z.infer<typeof EngineCompanySchema>;
export const noCompanyInEngine: EngineCompany = {
  inForce: null,
  origins: {},
  home: { origins: [], loopbackPorts: [] },
};
export const operations = {
  health: {
    input: z.strictObject({}),
    output: z.strictObject({ pid: z.number().int(), rss: z.number(), startupMs: z.number() }),
  },
  /**
   * Images for refs the owner's plugins declare, and for the catalog's, whose addresses the Host
   * gives by ref; a ref with none is left out.
   */
  icons: {
    input: z.strictObject({
      refs: z.array(id).min(1).max(pluginIconsMaxRefs),
      catalog: z.record(id, id).optional(),
    }),
    output: z.strictObject({
      icons: z.array(z.strictObject({ ref: id, image: z.string() })).max(pluginIconsMaxRefs),
    }),
  },
  list: { input: z.strictObject({}), output: z.array(PluginSummarySchema) },
  installed: {
    input: z.strictObject({
      plugins: z.array(id).min(1).optional(),
      versions: z.boolean().optional(),
    }),
    output: z.array(
      z.strictObject({
        plugin: PluginSchema,
        ...EngineAccountMetadataSchema.shape,
        versions: z.array(VersionSchema).optional(),
        versionCount: z.number().int().optional(),
      }),
    ),
  },
  scheduleApprovals: {
    input: plugin.extend({ cursor: id.optional() }),
    output: z.strictObject({ runs: z.array(EngineScheduledRunSchema), next: id.nullable() }),
  },
  detail: {
    input: plugin,
    output: z.strictObject({
      plugin: PluginSchema,
      skills: EngineSkillCatalogSchema.nullable(),
      ...EngineAccountMetadataSchema.shape,
      /** The accounts the company provides, if any; they are in no other list. */
      provided: z
        .array(
          EngineAccountMetadataSchema.shape.links.element.pick({
            requirement: true,
            scope: true,
            account: true,
          }),
        )
        .optional(),
      schedules: z.array(EngineScheduleSchema),
      webhooks: z.array(EngineWebhookSchema),
      workflows: z.array(EngineWorkflowSchema).nullable(),
      hasPage: z.boolean(),
      importWarnings: z.array(z.string().min(1).max(1_000)).optional(),
      skillCount: z.number().int(),
    }),
  },
  skillsPage: {
    input: plugin.extend({ cursor: id.optional() }),
    output: z.object({ items: z.array(object), cursor: z.string().nullable() }),
  },
  install: {
    input: z.discriminatedUnion("kind", [
      z.strictObject({
        kind: z.literal("files"),
        files,
        name: id.optional(),
        /** Reviewed upstream; without it, code an agent or the person gave. */
        author: z.literal("catalog").optional(),
        /** Refuse (`pluginAccountsChanged`) a version an account linked now would not fit. */
        keepsAccounts: z.literal(true).optional(),
        key: id.optional(),
        publication: SandboxPublicationSchema,
      }),
      z.strictObject({
        kind: z.enum(["mcp", "openapi", "graphql"]),
        url: z.string().url(),
        name: id,
        /** An MCP server that takes one bearer token, which `provideAccounts` brings. */
        bearer: z.literal(true).optional(),
        /**
         * The company gives it: where on a private network it may go, so also to look at its
         * address, if anywhere. Then the failure says why, for whoever runs that server.
         */
        privateOrigins: z.array(id).optional(),
        key: id.optional(),
        publication: SandboxPublicationSchema,
      }),
    ]),
    output: z.discriminatedUnion("status", [
      z.strictObject({
        status: z.literal("installed"),
        plugin: PluginSchema,
        version: VersionSchema,
        origin: z.enum(["files", "mcp", "openapi", "graphql"]),
        warnings: z.array(z.string().min(1).max(1_000)).optional(),
      }),
      z.strictObject({ status: z.literal("build-error"), error: object }),
    ]),
  },
  export: { input: z.strictObject({ plugin: id, version: id.optional() }), output: files },
  versions: { input: plugin, output: z.array(VersionSchema) },
  activate: {
    /** `expectedVersion` is the registry version the Host expects this activation to replace. */
    input: z.strictObject({
      plugin: id,
      version: id,
      expectedVersion: z.number().int().positive(),
      /** Who asked for it, whom the engine's commit admits again in its own transaction. */
      publisher: z.custom<PluginPublisherStanding>(isRecord),
    }),
    output: JsonSchema,
  },
  remove: {
    /** `stopWork`: its schedules, webhooks and workflow runs end first, where one would refuse it. */
    input: plugin.extend({ stopWork: z.literal(true).optional() }),
    output: JsonSchema,
  },
  /**
   * The accounts the company gives a plugin: made, replaced in place or removed, so that they are
   * exactly `accounts`, by the names the plugin declares. Each is that plugin's alone. `problem` is
   * the first one the plugin does not declare so, which it goes without.
   */
  provideAccounts: {
    input: plugin.extend({ accounts: z.record(id, z.record(id, z.string())) }),
    output: z.strictObject({ problem: id.optional() }),
  },
  /** What is in force from now on; all of it. */
  company: { input: EngineCompanySchema, output: z.null() },
  accounts: { input: z.strictObject({}), output: z.array(AccountSchema) },
  createApiKeyAccount: {
    input: z.strictObject({
      provider: id,
      method: id,
      fields: object,
      label: z.string().optional(),
      key: id.optional(),
    }),
    output: AccountSchema,
  },
  /** Tries a key with the plugin's own check, for a plugin the person agreed may use it. */
  keyRejected: {
    input: z.strictObject({
      ...target,
      consent: ConsentSchema,
      provider: id,
      method: id,
      fields: object,
    }),
    output: z.boolean(),
  },
  updateAccount: {
    input: z.strictObject({
      account: id,
      label: z.string().trim().min(1).max(120).optional(),
      description: z.string().trim().max(500).nullable().optional(),
    }),
    output: AccountSchema,
  },
  removeAccount: {
    input: z.strictObject({ account: id }),
    output: z.strictObject({ account: id, affectedPlugins: z.array(id) }),
  },
  reviewAccountLink: { input: z.strictObject(target), output: ConsentSchema },
  linkAccount: {
    input: z.strictObject({ ...target, account: id, consent: ConsentSchema }),
    output: JsonSchema,
  },
  unlinkAccount: { input: z.strictObject({ ...target, account: id }), output: JsonSchema },
  pinOAuth: {
    input: z.strictObject({
      connection: id,
      ownerUserId: id,
      localId: id,
      account: z.strictObject({ issuer: z.url(), subject: id, linkGeneration: id }).nullable(),
    }),
    output: z.null(),
  },
  prepareOAuth: {
    input: z.strictObject({ ...target, key: id.optional() }),
    output: z.strictObject({
      connection: id,
      consent: ConsentSchema,
      callbackProvider: z.enum(["plugin", "mcp"]),
    }),
  },
  oauthMethods: {
    input: z.strictObject({ connection: id, redirectUri: z.url(), linked: z.boolean() }),
    output: z.array(
      z.strictObject({
        method: id,
        oneClick: z.boolean(),
        /** Null for an API key. */
        service: PluginSignInServiceSchema.nullable(),
        /** Whether the plugin lets an app of the person's own sign in. */
        ownApp: z.boolean(),
        setup: object,
      }),
    ),
  },
  startOAuth: {
    input: z.strictObject({
      connection: id,
      consent: ConsentSchema,
      method: id,
      redirectUri: z.url(),
      linked: z.boolean(),
      configurationDigest: id,
      client: PluginOAuthClientChoiceSchema.optional(),
    }),
    output: object,
  },
  completeOAuth: {
    input: z.strictObject({
      connection: id,
      attemptId: id.optional(),
      callbackUrl: z.url().optional(),
    }),
    output: AccountSchema,
  },
  /** Has a plugin's tools listed for each of these sets of its accounts; whether each is there. */
  prepareTools: {
    input: z.strictObject({ plugin: id, accounts: z.array(z.array(id)) }),
    output: z.array(z.boolean()),
  },
  cancelOAuth: { input: z.strictObject({ connection: id }), output: JsonSchema },
  oauthStatus: { input: z.strictObject({ connection: id }), output: object },
  saveOAuthApp: {
    input: z.strictObject({
      issuer: z.url(),
      clientId: id,
      clientSecret: id.optional(),
      key: id.optional(),
    }),
    output: object,
  },
  removeOAuthApp: { input: z.strictObject({ client: id }), output: JsonSchema },
  /** The person's own sign-in apps. Registrations Opensteer made for itself are not among them. */
  oauthApps: {
    input: z.strictObject({}),
    output: z.array(z.strictObject({ id, issuer: z.url(), clientId: id })),
  },
  /** Asks the plugin's own check who an account is, so it can be told from the person's others. */
  identifyAccount: { input: z.strictObject({ plugin: id, account: id }), output: z.null() },
  search: {
    input: search,
    output: z
      .object({
        items: z.array(
          z.strictObject({
            path: id,
            description: z.string(),
            // Absent for a tool the caller is kept from, until it may call it.
            input: z.string().optional(),
            inputTruncated: z.literal(true).optional(),
            blocked: BlockedSchema.optional(),
          }),
        ),
        namespaces: z.array(object),
        remaining: z.number().int(),
        next: search.nullable(),
        unavailableApps: z.array(unavailableApp).optional(),
      })
      .catchall(JsonSchema),
  },
  describe: {
    input: z.strictObject({ paths: z.array(id).min(1).max(100) }),
    output: z.object({
      items: z.array(
        z.strictObject({
          path: id,
          description: z.string(),
          signature: z.string().optional(),
          blocked: BlockedSchema.optional(),
        }),
      ),
      namespaces: z.array(object),
      missing: z.array(z.strictObject({ path: id, matches: z.array(z.string()) })),
      unavailableApps: z.array(unavailableApp).optional(),
    }),
  },
  resolveTools: {
    input: z.strictObject({ paths: z.array(id).min(1).max(100) }),
    output: z.array(
      z
        .strictObject({
          plugin: id,
          tool: id,
          name: id,
          version: id,
          readOnly: z.boolean(),
          /** There, but kept from running now: what keeps it, in the Home's words. */
          blocked: BlockedCallSchema.optional(),
        })
        .nullable(),
    ),
  },
  call: {
    input: z.strictObject({
      calls: z.union([call, z.array(call).min(1)]),
      reviewed: PluginWriteReviewSchema.optional(),
      executionId: id.optional(),
    }),
    output: ExecutionSchema,
  },
  execute: {
    input: z.strictObject({ code: z.string().max(65536), executionId: id.optional() }),
    output: ExecutionSchema,
  },
  resume: { input: execution, output: ExecutionSchema },
  answer: { input: z.strictObject({ execution: id, response: answer }), output: ExecutionSchema },
  cancel: { input: execution, output: ExecutionSchema },
  executions: { input: z.strictObject({}), output: z.array(ExecutionSchema) },
  resultAccess: {
    input: z.strictObject({ targets: z.array(executionTarget) }),
    output: z.boolean(),
  },
  skills: {
    input: z.strictObject({
      app: id.optional(),
      name: id.optional(),
      file: id.optional(),
      version: id.optional(),
      revision: id.optional(),
    }),
    output: JsonSchema,
  },
  skillFiles: {
    input: plugin,
    output: z.strictObject({ plugin: id, slug: id, version: id, hasPage: z.boolean(), files }),
  },
  // The Host supplies caller eligibility. The child also checks current plugin access.
  resourcesRead: {
    input: plugin_resources.input.extend({ outputs: z.boolean() }),
    output: JsonSchema,
  },
  resourcesUpdate: {
    input: opensteer_plugin_resource_update.input.extend({ key: id.optional() }),
    output: JsonSchema,
  },
  manage: {
    input: z.strictObject({
      operation: management,
      input: object,
      accountAccess: PluginAccountAccessSchema.optional(),
    }),
    output: JsonSchema,
  },
  agentWork: { input: z.strictObject({ stopped: z.boolean() }), output: z.boolean() },
  webhook: {
    input: z.strictObject({ plugin: id, subscription: id, request: raw }),
    output: RawResponseSchema,
  },
  page: {
    input: z.strictObject({ plugin: id, version: id.optional(), request: raw }),
    output: RawResponseSchema,
  },
} as const;
export type PluginOperation = keyof typeof operations;
export type PluginInput<K extends PluginOperation> = z.infer<(typeof operations)[K]["input"]>;
export type PluginOutput<K extends PluginOperation> = z.infer<(typeof operations)[K]["output"]>;
export const pluginComputerStoppedReason = "computer_stopped";
export const pluginTargetUnavailableReason = "plugin-target-unavailable";
/** This Home starts no new work for a while (`homeWorkWaiting`): what asks waits, or comes again. */
export const homeHeldReason = "home-held";
export const pluginComputerStoppedMessage =
  "Agent work is stopped on the computer hosting this Home.";

export const scheduleSubject = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("person") }),
  z.strictObject({ kind: z.literal("binding"), bindingId: z.string() }),
  z.strictObject({
    kind: z.literal("connection"),
    agentConnectionId: z.string(),
    delegated: z.literal(true).optional(),
    threadId: ThreadIdSchema.optional(),
  }),
]);

export const AuthorizationSchema = z.strictObject({
  /** A tool argument used only to choose a proposal. Never authorizes the account. */
  requestedAccountId: id.optional(),
  /** Only the engine may report the concrete account ids at the final runtime handoff. */
  userAccounts: z.array(id).optional(),
  scheduledExecution: id.optional(),
  schedule: z.strictObject({ name: id, enabler: scheduleSubject.optional() }).optional(),
  ...CallerSchema.shape,
  operation: id,
  plugin: id.optional(),
  tool: id.optional(),
  /** `refusedTool`: a path no tool answered at, which one of the person's settings may refuse. */
  path: id.optional(),
  execution: id.optional(),
  write: z.boolean().optional(),
  version: id.optional(),
  /** A workflow run's start or step: admitted under whoever started it, as they stand now. */
  workflowRun: id.optional(),
});
export type PluginAuthorization = z.infer<typeof AuthorizationSchema>;
export const AuthorizationResultSchema = z.strictObject({
  accountAccess: z.record(z.string(), PluginAccountAccessSchema).optional(),
  rules: z
    .record(z.string(), z.object({ decision: AccessDecisionSchema, tools: ToolScopeSchema }))
    .optional(),
  /** The tools the person allows of a plugin on one computer, beside the plugin's own scope. */
  installedTools: z.record(z.string(), ToolScopeSchema).optional(),
  givenTools: z.record(z.string(), z.array(id)).optional(),
  askAccounts: z.record(z.string(), PluginAccountAccessSchema).optional(),
  /**
   * The accounts a plugin's tools are listed for, where one of them asks first. Such a listing is
   * read as the Home prepared it: to make one runs the plugin with that account.
   */
  listedAccounts: z.record(z.string(), PluginAccountAccessSchema).optional(),
  allowed: z.boolean(),
  /** The person's own setting that refuses this call; never a limit of the agent's grant. */
  refusal: BlockedCallSchema.optional(),
  /** What the `path` of `refusedTool` names, where the person's setting refuses it. */
  refused: z
    .strictObject({
      plugin: id,
      /** Absent when the path names the whole plugin. */
      tool: id.optional(),
      name: id,
      version: id,
      readOnly: z.boolean(),
      blocked: BlockedCallSchema,
    })
    .optional(),
  /** Advice for a call that already asked for access while resolving a tool. */
  accessNext: z.string().optional(),
  /** Why the company keeps it from running, as a finished sentence. */
  because: z.string().optional(),
  /** None of its code may run, not even to say what it has: the company keeps it from running. */
  codeRefused: z.literal(true).optional(),
  reason: z
    .enum([
      pluginComputerStoppedReason,
      pluginTargetUnavailableReason,
      homeHeldReason,
      "starter_changed",
      "plugin-ask",
    ])
    .optional(),
  grants: z.record(z.string(), z.enum(["all", "read-only", "off"])).optional(),
  /** For a connection's selected grant: the only apps it may learn exist. */
  visible: z.array(z.string()).optional(),
  /** A connection's grant of chosen things, not of everything. */
  selected: z.literal(true).optional(),
  /** Apps a connection's grant holds for reading only: their writes read as absent. */
  readOnlyGrant: z.array(z.string()).optional(),
  pinnedVersion: id.optional(),
  /** The version of the local tool that a connected agent's work was admitted with. */
  pinnedTool: id.optional(),
  serverComponent: z.strictObject({ id, deployment: id }).optional(),
  connected: z.literal(true).optional(),
});
export type PluginAuthorizationResult = z.infer<typeof AuthorizationResultSchema>;
export const HostToolSchema = z.strictObject({
  name: id,
  description: z.string(),
  inputSchema: object,
  outputSchema: object.optional(),
  readOnly: z.boolean().optional(),
});
export const HostProviderSchema = z.strictObject({
  id,
  name: id,
  slug: z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u),
  version: id,
  /** Of a server: its installation and computer, which its name does not tell. No agent reads it. */
  place: id.optional(),
  componentOf: id.optional(),
  /** Always listed, whatever keeps an agent from calling them now. */
  tools: z.array(HostToolSchema),
  /** Why none of its tools can be called now, said once for all of them. */
  blocked: BlockedSchema.optional(),
  /**
   * What the person still has to turn on for it in macOS, as its app last said or never said. Said
   * in the plugin list and never held against a call: that goes to the app, which knows.
   */
  needs: BlockedSchema.optional(),
  /** Why one tool cannot be called now, where the rest can. */
  toolBlockers: z.record(z.string(), BlockedSchema).optional(),
});
export type PluginHostProvider = z.infer<typeof HostProviderSchema>;
export const BrokerBindingSchema = z.strictObject({
  provider: id,
  revision: z.number().int().positive(),
  redirectUri: z.url(),
  scopes: z.array(id),
  accountLinkGeneration: id,
  requirementDigest: id,
  clientDigest: id,
});
const brokerAttempt = { attemptId: id, binding: BrokerBindingSchema };
const brokerTokens = z.strictObject({
  accessToken: id,
  tokenType: id,
  refreshToken: id.optional(),
  grantedScopes: z.array(id),
  expiresAt: z.number().int().nonnegative().optional(),
});
const brokerResult = z.strictObject({ ...brokerAttempt, tokens: brokerTokens });
export const OAuthConfigurationSchema = z.strictObject({
  clients: z.array(object),
  metadataUrl: z.url().optional(),
  metadataRedirectUri: z.url().optional(),
});
export type PluginOAuthConfiguration = z.infer<typeof OAuthConfigurationSchema>;
export const brokerCallbackOperations = {
  oauthStart: {
    input: z.strictObject({
      connection: id,
      owner: id,
      binding: BrokerBindingSchema.omit({ accountLinkGeneration: true }),
      drivePicker: OAuthBrokerDrivePickerSchema.optional(),
    }),
    output: z.strictObject({
      attemptId: id,
      authorizationUrl: z.url(),
      expiresAt: z.number(),
      accountLinkGeneration: id,
    }),
  },
  oauthPull: {
    input: z.strictObject(brokerAttempt),
    output: brokerResult.extend({ pickedFileIds: OAuthBrokerPickedFileIdsSchema.optional() }),
  },
  oauthRefresh: {
    input: z.strictObject({
      ...brokerAttempt,
      resultId: id,
      refreshToken: id,
      grantedScopes: z.array(id),
    }),
    output: brokerResult,
  },
  oauthAcknowledge: {
    input: z.strictObject({
      ...brokerAttempt,
      kind: z.enum(["authorization", "refresh"]),
      resultId: id,
    }),
    output: z.null(),
  },
  oauthRevoke: {
    input: z.strictObject({ ...brokerAttempt, tokens: brokerTokens }),
    output: z.null(),
  },
} as const;
export type PluginBrokerOperation = keyof typeof brokerCallbackOperations;
export type PluginBrokerInput<K extends PluginBrokerOperation> = z.infer<
  (typeof brokerCallbackOperations)[K]["input"]
>;
export type PluginBrokerOutput<K extends PluginBrokerOperation> = z.infer<
  (typeof brokerCallbackOperations)[K]["output"]
>;
export const BrokerFailureReasonSchema = z.enum([
  "unavailable",
  "grant_rejected",
  "client_rejected",
  "binding_changed",
  "invalid_response",
]);
export class PluginBrokerError extends Error {
  readonly reason: z.infer<typeof BrokerFailureReasonSchema>;
  constructor(reason: z.infer<typeof BrokerFailureReasonSchema>) {
    super("Account broker operation failed");
    this.reason = reason;
  }
}
export const LocalMcpResultSchema = z.object({
  content: z.array(object),
  structuredContent: object.optional(),
  isError: z.boolean().optional(),
  _meta: object.optional(),
});
export const HostToolResultSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("value"), value: JsonSchema }),
  z.strictObject({ kind: z.literal("mcp"), result: LocalMcpResultSchema }),
  z.strictObject({ kind: z.literal("blocked"), blocked: BlockedCallSchema }),
]);
export type HostToolResult = z.infer<typeof HostToolResultSchema>;

export const HomeCallResultSchema = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true), value: JsonSchema }),
  z.strictObject({
    ok: z.literal(false),
    code: z.string().min(1).max(100),
    message: z.string().max(4000),
    retryable: z.boolean().optional(),
  }),
]);
export type HomeCallResult = z.infer<typeof HomeCallResultSchema>;
export type HomeCallInput = z.infer<typeof callbackOperations.homeCall.input>;

export const callbackOperations = {
  ...brokerCallbackOperations,
  oauthConfiguration: {
    input: z.strictObject({ linked: z.boolean() }),
    output: OAuthConfigurationSchema,
  },
  authorize: { input: AuthorizationSchema, output: AuthorizationResultSchema },
  purgeAccountData: {
    input: z.strictObject({ plugins: z.array(z.strictObject({ id, namespace: id })) }),
    output: z.null(),
  },
  scrubRemovedWorkspacePlugin: {
    input: z.strictObject({ plugin: id }),
    output: z.null(),
  },
  scheduleAdmit: {
    input: z.strictObject({
      id,
      pluginId: id,
      schedule: id,
      deploymentId: id,
      tool: id,
      input: JsonSchema,
      approvedLegacyRun: z.literal(true).optional(),
    }),
    output: z.enum(["run", "wait", "decline", "denied", "stale"]),
  },
  scheduleDecided: {
    input: z.strictObject({
      runs: z.array(z.strictObject({ id, pluginId: id, schedule: id })),
    }),
    output: z.array(id),
  },
  scheduleSettled: {
    input: z.strictObject({
      runId: id,
      outcome: z.enum(["completed", "expired", "interrupted", "failed", "cancelled"]),
      answered: z.boolean(),
      reason: z.string().nullable(),
    }),
    output: z.null(),
  },
  providers: { input: CallerSchema, output: z.array(HostProviderSchema) },
  providerCall: {
    input: z.strictObject({
      ...CallerSchema.shape,
      execution: id,
      plugin: id,
      tool: id,
      /** What the tool was as this call was allowed (`localToolVersion`). */
      version: id,
      input: JsonSchema,
    }),
    output: HostToolResultSchema,
  },
  webhookOrigin: { input: z.strictObject({}), output: z.url().nullable() },
  /**
   * `ctx.opensteer` from a plugin invocation. The engine stamps who is calling; the isolate only
   * names the method, tool, input and key. Refusals and failures are values, so a refusal reads
   * byte for byte as the Home wrote it.
   */
  homeCall: {
    input: z.strictObject({
      plugin: id,
      deployment: id,
      execution: id.optional(),
      workflowRun: id.optional(),
      invocation: z.string().min(1).max(400),
      seq: z.number().int().nonnegative(),
      method: z.enum(["tools.call", "home.tools.list", "home.tools.call"]),
      name: z.string().min(1).max(200).optional(),
      input: JsonSchema.optional(),
      key: z.string().min(1).max(200).optional(),
    }),
    output: HomeCallResultSchema,
  },
  /** `ctx.opensteer.changed()`: the plugin's data changed. Needs no connection. */
  changed: { input: z.strictObject({ plugin: id }), output: z.null() },
  /** A plugin replaced what it had cached, so its listings from before `at` are gone. */
  toolsDropped: { input: z.strictObject({ plugin: id, at: z.number() }), output: z.null() },
} as const;
export type PluginCallback = keyof typeof callbackOperations;
export const EngineErrorSchema = z.strictObject({
  code: z.enum([
    "unavailable",
    "interrupted",
    "cancelled",
    "forbidden",
    "invalid",
    "consent-changed",
    "engine",
    // A host tool's own failure; its message is written for the agent.
    "tool",
  ]),
  message: z.string(),
  tag: z.string().optional(),
  brokerReason: BrokerFailureReasonSchema.optional(),
});
export class PluginServiceError extends Error {
  readonly code: z.infer<typeof EngineErrorSchema>["code"];
  readonly tag: string | undefined;
  constructor(code: z.infer<typeof EngineErrorSchema>["code"], message: string, tag?: string) {
    super(message);
    this.name = "PluginServiceError";
    this.code = code;
    this.tag = tag;
  }
}
/**
 * A failure of the Home's own in words for an agent. Only a sentence written for one is passed on:
 * of anything else, such as a fault of ours, it learns that the work did not complete.
 */
export function pluginFailure(error: Error, read: boolean) {
  const { code, message, tag } =
    error instanceof PluginServiceError ? error : new PluginServiceError("engine", "");
  if (code === "forbidden")
    return {
      code: "access_denied",
      message: "Plugin operation is unavailable to this caller.",
      next: "The person controls plugin access.",
    };
  return {
    code: code === "interrupted" ? "outcome_unknown" : "plugin_unavailable",
    message:
      code === "interrupted"
        ? tag === "engine-killed"
          ? "The plugin engine was killed before it replied."
          : "Plugin engine stopped; the program was interrupted."
        : ["invalid", "consent-changed", "unavailable"].includes(code)
          ? message
          : "Plugin operation could not complete.",
    next: read
      ? "No result was returned. You can retry this read."
      : "Earlier calls may have taken effect. Check current state before repeating a change.",
  };
}
/** The tag of a failed install: the plugin's MCP server did not answer, and may do so later. */
export const pluginServerUnreachable = "PluginServerUnreachable";
/** The tag of a refused install: an account the plugin has would need linking again. */
export const pluginAccountsChanged = "PluginAccountsChanged";
export class PluginExecutionRefused extends PluginServiceError {}
export const EngineInitSchema = z.strictObject({
  databaseUrl: id,
  directory: id,
  owner: id,
  secret: z.string().regex(/^[a-f0-9]{64}$/u),
  origin: z.string().url(),
  bridge: id,
  agentWorkStopped: z.boolean().optional(),
  process: z
    .strictObject({
      launchId: id,
      namespace: id,
      pid: z.number().int().positive(),
      machineId: id.optional(),
    })
    .optional(),
  npmRegistry: z.string().url().optional(),
  selfOrigin: z.strictObject({ origin: id, address: id }).optional(),
  company: EngineCompanySchema,
  limits: z.strictObject({
    timeoutMs: z.number().int().positive(),
    maxToolCalls: z.number().int().positive(),
    interactionTtlMs: z.number().int().positive(),
  }),
});
export type EngineInit = z.infer<typeof EngineInitSchema>;
const requestMembers = Object.entries(operations).map(([operation, schemas]) =>
  z.strictObject({
    type: z.literal("request"),
    id,
    operation: z.literal(operation),
    context: CallerSchema,
    input: schemas.input,
  }),
);
const callbackMembers = Object.entries(callbackOperations).map(([operation, schemas]) =>
  z.strictObject({
    type: z.literal("callback"),
    id,
    operation: z.literal(operation),
    input: schemas.input,
  }),
);
const hostMessage = z.union([
  z.strictObject({ type: z.literal("init"), config: EngineInitSchema }),
  z.union(requestMembers),
  z.strictObject({ type: z.literal("cancel"), id }),
  z.strictObject({ type: z.literal("callbackResult"), id, result: JsonSchema }),
  z.strictObject({ type: z.literal("callbackError"), id, error: EngineErrorSchema }),
  z.strictObject({ type: z.literal("stop") }),
  z.strictObject({ type: z.literal("streamPull"), id }),
  // A host provider call in flight asks the person a question through the engine's execution.
  z.strictObject({ type: z.literal("elicit"), id, callback: id, request: object }),
  z.strictObject({ type: z.literal("elicitCancel"), id }),
]);
/** The Home's commit notices from an engine transaction that committed (`HomeCommits`). */
const HomeCommitSchema = z.strictObject({
  notice: z.strictObject({
    deploymentId: DeploymentIdSchema,
    head: z.string().regex(/^\d+$/u),
    floor: z.string().regex(/^\d+$/u),
    changedScopes: z.array(z.string()),
    resourceKinds: z.array(z.enum(durablePersonalResourceKinds)),
    changedTabs: z.array(z.string()),
  }),
  reactions: z.array(z.looseObject({ type: z.string() })),
});
const engineMessage = z.union([
  z.strictObject({
    type: z.literal("resourcesChanged"),
    categories: z.array(PluginResourceCategorySchema).min(1).max(5),
  }),
  z.strictObject({ type: z.literal("homeCommitted"), commits: z.array(HomeCommitSchema).min(1) }),
  // A startup phase, or with `detail` a failure whose cause would otherwise stay in the engine.
  z.strictObject({
    type: z.literal("diagnostic"),
    phase: z.string(),
    detail: z.string().max(4_000).optional(),
  }),
  z.strictObject({ type: z.literal("ready"), pid: z.number().int(), startupMs: z.number() }),
  z.strictObject({
    type: z.literal("result"),
    id,
    operation: z.enum(Object.keys(operations) as [PluginOperation, ...PluginOperation[]]),
    result: JsonSchema,
  }),
  z.strictObject({
    type: z.literal("error"),
    id,
    error: EngineErrorSchema,
    beforeExecution: z.literal(true).optional(),
  }),
  z.strictObject({ type: z.literal("fatal"), error: EngineErrorSchema }),
  z.union(callbackMembers),
  z.strictObject({ type: z.literal("callbackCancel"), id }),
  z.strictObject({
    type: z.literal("streamChunk"),
    id,
    done: z.boolean(),
    chunk: z.string().optional(),
    error: z.string().optional(),
  }),
  z.strictObject({ type: z.literal("execution"), execution: ExecutionSchema }),
  z.strictObject({ type: z.literal("elicitResult"), id, response: answer }),
  z.strictObject({ type: z.literal("elicitError"), id, error: EngineErrorSchema }),
]);
const envelope = z.unknown().superRefine((value, context) => {
  const header = z
    .object({ type: z.string(), operation: z.string().optional() })
    .safeParse(value).data;
  const maximum =
    (header?.type === "result" &&
      (header.operation === "export" || header.operation === "skillFiles")) ||
    (header?.type === "request" && header.operation === "install")
      ? sourceEnvelopeBytes
      : ipcMessageBytes;
  if (jsonBytes(value) > maximum)
    context.addIssue({ code: "custom", message: "Plugin IPC message too large" });
});
export const HostMessageSchema = envelope.pipe(hostMessage);
export const EngineMessageSchema = envelope.pipe(engineMessage);
export function parseIpcMessage<S extends z.ZodType>(schema: S, value: unknown): z.output<S> {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  if (
    parsed.error.issues.some(
      (issue) => issue.code === "custom" && issue.message === "Plugin IPC message too large",
    )
  )
    throw new PluginServiceError("tool", pluginResultTooLarge);
  throw parsed.error;
}
export function checkPluginOutputSize(operation: PluginOperation, value: unknown) {
  const maximum =
    operation === "export" || operation === "skillFiles" ? sourceEnvelopeBytes : ipcMessageBytes;
  if (jsonBytes(value) > maximum) throw new PluginServiceError("invalid", pluginResultTooLarge);
}
