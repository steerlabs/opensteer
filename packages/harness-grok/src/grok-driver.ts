import { workerEligibility } from "@opensteer/harness";
import {
  HarnessIdSchema,
  OpensteerError,
  attachmentImageMaxPixels,
  attachmentMaxBytes,
  attachmentNativeImageMediaTypes,
  harnessCatalogEntry,
  harnessUsageLimitFailureCode,
  type HarnessInstanceId,
  type ThreadAccessMode,
} from "@opensteer/core";
import {
  AcpHarnessAdapter,
  createAcpProtocolClient,
  acpMcpTool,
  normalizeAcpUpdate,
  validToolIdentity,
  type AcpInspectionSnapshot,
  type AcpNormalizedUpdate,
  type AcpPermissionRequest,
} from "@opensteer/harness-acp";
import {
  Deferred,
  collectStreamText,
  meetsMinimumVersion,
  profileHarnessProviderStoreScope,
  providerSecretFile,
  runHarnessCliLogout,
  runTitleProcess,
  secretInputAuthentication,
  spawnSupervised,
  withBackgroundTextDirectory,
  backgroundTextResult,
  type HarnessAdapter,
  type HarnessAuthenticationContext,
  type HarnessAuthenticationResult,
  type HarnessAuthenticationSelection,
  type HarnessAuthenticationStart,
  type HarnessCapabilities,
  type HarnessDriver,
  type HarnessDriverCreateContext,
  type HarnessInspectionContext,
  type HarnessInspectionResult,
  type HarnessLogoutSelection,
  type HarnessObservedUsage,
  type HarnessProviderState,
  type HarnessProviderStoreScope,
  type HarnessSession,
  type HarnessSessionContext,
  type HarnessSourceDescriptor,
  type HarnessGenerateTextInput,
  type HarnessGenerateTextResult,
  type SupervisedProcess,
  assertEngineMayRun,
  opensteerToolIdentity,
} from "@opensteer/harness";
import { readPrivateFileText } from "@opensteer/shared/atomicPrivateFile";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { copyFile, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import { isRecord } from "@opensteer/shared/isRecord";
import { GrokHarnessConfigSchema } from "./config.js";
import {
  completeGrokModelCatalog,
  grokModelsFromInitializeMetadata,
  parseGrokModelsOutput,
} from "./model-catalog.js";

const grokSourceId = "xai";
const grokApiKeySetupMethodId = "xai-api-key";
const grokDeviceSetupMethodId = "grok-device-code";
const grokConnectionSlot = "primary";
const grokAuthenticationDetail = "Sign in to Grok or add an xAI API key.";
const grokAuthenticationTimeoutMs = 5 * 60_000;
const grokApiKeyFileName = "opensteer-xai-api-key";
const acpFailureCodeDetail = "acpFailureCode";

const grokSources: readonly HarnessSourceDescriptor[] = [
  {
    detail: "Your Grok subscription or xAI API key.",
    fields: [],
    kind: "first-party",
    label: "xAI",
    quota: "windows",
    sourceId: grokSourceId,
    stateKinds: ["ambient", "isolated"],
  },
] as const;

const grokCapabilities: HarnessCapabilities = Object.freeze({
  approvals: true,
  attachments: true,
  messageAttachments: {
    nativeImages: {
      maxBytes: attachmentMaxBytes,
      maxPixels: attachmentImageMaxPixels,
      mediaTypes: attachmentNativeImageMediaTypes,
      steering: false,
    },
  },
  interruption: true,
  mcpImageContent: true,
  resume: true,
  steering: false,
  toolCalls: true,
  userInput: true,
  warmReuse: true,
});

const grokAccessModes = [
  "approval-required",
  "auto",
  "full-access",
] as const satisfies readonly ThreadAccessMode[];

const commandTimeoutMs = 30_000;
const initializeTimeoutMs = 20_000;

export interface GrokHarnessDependencies {
  readonly executable: string;
  readonly fetch?: typeof fetch;
  readonly spawn?: typeof spawnSupervised;
}

export class GrokHarnessDriver implements HarnessDriver {
  readonly kind = HarnessIdSchema.parse("grok");
  readonly sources = grokSources;
  readonly accessModes = grokAccessModes;
  readonly capabilities = grokCapabilities;
  readonly configSchema = GrokHarnessConfigSchema;
  readonly environmentVariables = ["GROK_HOME"] as const;
  readonly providerStoreScope: HarnessProviderStoreScope = profileHarnessProviderStoreScope;
  readonly #dependencies: Required<GrokHarnessDependencies>;
  readonly #modelEfforts = new Map<
    string,
    ReadonlyMap<
      string,
      { readonly defaultValue: string | undefined; readonly values: readonly string[] }
    >
  >();

  constructor(dependencies: GrokHarnessDependencies) {
    this.#dependencies = {
      executable: dependencies.executable,
      fetch: dependencies.fetch ?? fetch,
      spawn: dependencies.spawn ?? spawnSupervised,
    };
  }

  async inspect(context: HarnessInspectionContext): Promise<HarnessInspectionResult> {
    assertGrokSource(context.sourceId);
    GrokHarnessConfigSchema.parse(context.config);
    const runtime = grokInstalledRuntime();
    let version: string;
    try {
      const output = await runGrokCommand(this.#dependencies, context, ["--version"]);
      version = parseGrokVersion(output.stdout);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return {
          detail: `Grok is not installed. Install it from ${runtime.installUrl}`,
          status: "unavailable",
        };
      }
      throw error;
    }
    if (!meetsMinimumVersion(version, runtime.minimumVersion)) {
      return {
        detail: `Grok ${version || "unknown"} is installed; Opensteer needs ${runtime.minimumVersion} or newer. Run \`grok update\``,
        status: "unavailable",
      };
    }

    const environment = await grokProcessEnvironment(context.environment, context.providerState);
    const loggedIn = /you are logged in/iu;
    const signedOut = /not authenticated|not logged in/iu;
    const listModels = async () => {
      const list = () =>
        runGrokCommand(this.#dependencies, context, ["models"], environment.values);
      const { output } = await list();
      if (environment.apiKey === undefined && !loggedIn.test(output) && signedOut.test(output)) {
        return (await list()).output;
      }
      return output;
    };
    // A subscription can briefly look signed out. Keep the CLI retry before skipping ACP.
    let listing =
      environment.apiKey === undefined
        ? await listModels().catch(() => {
            context.signal.throwIfAborted();
            return undefined;
          })
        : undefined;
    if (listing !== undefined && !loggedIn.test(listing)) {
      if (/^you are not (?:authenticated|logged in)\.?\s*$/imu.test(listing)) {
        return grokSignInRequired(context.providerState);
      }
      // Unrecognized output needs the usual post-initialize check.
      listing = undefined;
    }

    const initialized = await inspectGrokAcp(
      this.#dependencies,
      context.workingDirectory,
      environment.values,
      context.signal,
    );
    const initializedModels = grokModelsFromInitializeMetadata(initialized.metadata);
    const modelEfforts = new Map<
      string,
      { readonly defaultValue: string | undefined; readonly values: readonly string[] }
    >();
    rememberGrokEfforts(modelEfforts, initializedModels);
    this.#modelEfforts.set(context.providerState.continuationKey, modelEfforts);
    listing ??= await listModels();
    // Only Grok's own "not logged in" blocks: wording it does not recognise is no proof, and a
    // run on an account that is signed out after all is refused by the provider, which says so.
    if (environment.apiKey === undefined && !loggedIn.test(listing) && signedOut.test(listing)) {
      return grokSignInRequired(context.providerState);
    }
    const listedModels = parseGrokModelsOutput(listing);
    const models = completeGrokModelCatalog(initializedModels, listedModels);
    if (models.length === 0) {
      return {
        detail: "Grok did not report any runnable models",
        status: "unavailable",
      };
    }
    const usage = environment.apiKey
      ? undefined
      : await inspectGrokUsage(
          this.#dependencies.fetch,
          grokHome(context.environment, context.providerState),
          context.signal,
        );
    return {
      connections: [
        {
          authKind: environment.apiKey ? "api-key" : "subscription",
          connectionSlot: grokConnectionSlot,
          label: environment.apiKey ? "xAI API key" : "Grok",
          logoutSupported: true,
          status: "connected",
          ...(usage ? { usage } : {}),
        },
      ],
      detail: `Grok ${version} is ready`,
      models,
      setupMethods: grokSetupMethods(context.providerState),
      workerEligibility: workerEligibility(environment.apiKey ? "api-key" : "subscription"),
      status: "ready",
    };
  }

  async authenticate(
    context: HarnessAuthenticationContext,
    selection: HarnessAuthenticationSelection,
  ): Promise<HarnessAuthenticationStart> {
    assertGrokSource(context.sourceId);
    assertConnectionSlot(selection.connectionSlot);
    if (selection.methodId === grokApiKeySetupMethodId) {
      if (context.providerState.kind !== "isolated") {
        throw new OpensteerError({
          code: "bad_request",
          message: "An xAI API key requires an isolated Grok profile",
        });
      }
      return secretInputAuthentication({
        cancelledDetail: "The xAI API key was not entered",
        engineLabel: "Grok",
        inputLabel: "xAI API key",
        inputPlaceholder: "xai-…",
        maximumLength: 4_096,
        requiredMessage: "xAI API key is required",
        signal: context.signal,
        store: async (secret) => {
          await mkdir(grokHome(context.environment, context.providerState), {
            mode: 0o700,
            recursive: true,
          });
          await grokApiKey(context.providerState).write(secret);
        },
        storeFailedDetail: "The xAI API key could not be stored",
      });
    }
    if (selection.methodId !== grokDeviceSetupMethodId) {
      throw new OpensteerError({ code: "bad_request", message: "Unknown Grok setup method" });
    }
    return startGrokDeviceAuthentication(this.#dependencies, context);
  }

  async logout(
    context: HarnessAuthenticationContext,
    selection: HarnessLogoutSelection,
  ): Promise<void> {
    assertGrokSource(context.sourceId);
    assertConnectionSlot(selection.connectionSlot);
    if (context.providerState.kind === "isolated") {
      const key = grokApiKey(context.providerState);
      if (await key.read()) {
        await key.remove();
        return;
      }
    }
    const environment = await grokProcessEnvironment(context.environment, context.providerState, {
      includeApiKey: false,
    });
    await runHarnessCliLogout({
      engineLabel: "Grok",
      process: this.#dependencies.spawn({
        args: ["logout"],
        cwd: context.workingDirectory,
        environment: environment.values,
        executable: this.#dependencies.executable,
        signal: context.signal,
      }),
      timeoutMs: commandTimeoutMs,
    });
  }

  async removeProfile(context: HarnessAuthenticationContext): Promise<void> {
    assertGrokSource(context.sourceId);
    if (context.providerState.kind !== "isolated") return;
    await grokApiKey(context.providerState).remove();
    const environment = await grokProcessEnvironment(context.environment, context.providerState, {
      includeApiKey: false,
    });
    await runHarnessCliLogout({
      engineLabel: "Grok",
      process: this.#dependencies.spawn({
        args: ["logout"],
        cwd: context.workingDirectory,
        environment: environment.values,
        executable: this.#dependencies.executable,
        signal: context.signal,
      }),
      timeoutMs: commandTimeoutMs,
    });
  }

  async create(context: HarnessDriverCreateContext): Promise<HarnessAdapter> {
    assertGrokSource(context.sourceId);
    GrokHarnessConfigSchema.parse(context.config);
    return new GrokHarnessAdapter(
      context.instanceId,

      this.#dependencies,
      this.#modelEfforts,
    );
  }
}

const grokDeviceSetupMethod = {
  connectionSlot: grokConnectionSlot,
  detail: "Sign in to your Grok subscription with a device code.",
  kind: "device-code",
  label: "Grok subscription",
  methodId: grokDeviceSetupMethodId,
} as const;

const grokApiKeySetupMethod = {
  connectionSlot: grokConnectionSlot,
  detail: "Store an xAI API key in this profile's private Grok state.",
  inputLabel: "xAI API key",
  inputPlaceholder: "xai-…",
  kind: "secret-input",
  label: "xAI API key",
  methodId: grokApiKeySetupMethodId,
} as const;

function grokSetupMethods(providerState: HarnessProviderState) {
  return providerState.kind === "isolated"
    ? ([grokDeviceSetupMethod, grokApiKeySetupMethod] as const)
    : ([grokDeviceSetupMethod] as const);
}

function grokSignInRequired(providerState: HarnessProviderState): HarnessInspectionResult {
  return {
    connections: [
      {
        authKind: "subscription",
        connectionSlot: grokConnectionSlot,
        label: "Grok",
        logoutSupported: true,
        status: "authentication-required",
      },
    ],
    detail: grokAuthenticationDetail,
    setupMethods: grokSetupMethods(providerState),
    status: "authentication-required",
  };
}

class GrokHarnessAdapter implements HarnessAdapter {
  readonly capabilities = grokCapabilities;
  readonly instanceId: HarnessInstanceId;
  readonly #dependencies: Required<GrokHarnessDependencies>;
  readonly #delegate: AcpHarnessAdapter;
  readonly #apiKeyStores = new Set<string>();
  readonly #modelEfforts: ReadonlyMap<
    string,
    ReadonlyMap<
      string,
      { readonly defaultValue: string | undefined; readonly values: readonly string[] }
    >
  >;

  constructor(
    instanceId: HarnessInstanceId,

    dependencies: Required<GrokHarnessDependencies>,
    modelEfforts: ReadonlyMap<
      string,
      ReadonlyMap<
        string,
        { readonly defaultValue: string | undefined; readonly values: readonly string[] }
      >
    >,
  ) {
    this.instanceId = instanceId;
    this.#dependencies = dependencies;
    this.#modelEfforts = modelEfforts;
    this.#delegate = new AcpHarnessAdapter(instanceId, {
      capabilities: grokCapabilities,
      engineLabel: "Grok",
      hooks: {
        authenticationMethod: (context, inspection) =>
          grokAuthenticationMethod(
            inspection,
            this.#apiKeyStores.has(context.providerState.continuationKey),
          ),
        classifyError: grokAcpError,
        normalizeUpdate: normalizeGrokUpdate,
        toolUpdates: grokToolSubagents,
        toolIdentity: grokToolIdentity,
        permissionChoices: grokPermissionChoices,
        rewritePromptText: rewriteGrokSkillInvocation,
      },
      launch: async ({ accessMode, context }) => {
        const environment = await grokProcessEnvironment(
          context.environment,
          context.providerState,
        );
        if (environment.apiKey) {
          this.#apiKeyStores.add(context.providerState.continuationKey);
        } else {
          this.#apiKeyStores.delete(context.providerState.continuationKey);
        }
        return {
          args: grokLaunchArguments(accessMode),
          cwd: context.workspacePath,
          environment: environment.values,
          executable: dependencies.executable,
        };
      },

      policy: {
        accessModeIds: {
          "approval-required": "default",
          "auto-accept-edits": "default",
          auto: "auto",
          "full-access": "yolo",
        },
        cancel: {
          behavior: "cancel-and-kill",
          metadata: { cancelTrigger: "ctrl_c" },
        },
        clientCapabilities: { elicitation: true, fileSystem: "read-only", terminal: false },
        clientInfo: { name: "opensteer", version: "0.0.0" },
        eagerAuthentication: true,
        initializeDeadlineMs: initializeTimeoutMs,
        initializeMetadata: { clientType: "extension" },
        model: {
          effortMetadataKey: "reasoningEffort",
          effortOptionId: "effort",
          type: "set-model",
        },
        protocolVersion: 1,
        resume: { method: "load", suppressReplay: true },
      },
    });
  }

  generateText(input: HarnessGenerateTextInput): Promise<HarnessGenerateTextResult> {
    return backgroundTextResult(input.signal, () =>
      generateGrokText(this.#dependencies, input.context, input),
    );
  }

  async startSession(context: HarnessSessionContext): Promise<HarnessSession> {
    // Grok cannot be run here to show what of the person's it loads.
    assertEngineMayRun("grok", context);
    return this.#delegate.startSession(this.#resolvedContext(context));
  }

  async resumeSession(
    providerSessionReference: string,
    context: HarnessSessionContext,
  ): Promise<HarnessSession> {
    assertEngineMayRun("grok", context);
    await assertGrokSessionExists(providerSessionReference, context);
    return this.#delegate.resumeSession(providerSessionReference, this.#resolvedContext(context));
  }

  close(): Promise<void> {
    return this.#delegate.close();
  }

  #resolvedContext(context: HarnessSessionContext): HarnessSessionContext {
    return withResolvedGrokEffort(
      context,
      this.#modelEfforts.get(context.providerState.continuationKey) ?? new Map(),
    );
  }
}

export function grokLaunchArguments(accessMode: ThreadAccessMode): readonly string[] {
  switch (accessMode) {
    case "approval-required":
      return ["--permission-mode", "default", "agent", "stdio"];
    case "auto":
      return ["--permission-mode", "auto", "agent", "stdio"];
    case "full-access":
      return ["agent", "--always-approve", "stdio"];
    case "auto-accept-edits":
      throw new OpensteerError({
        code: "bad_request",
        message: "Grok does not support auto-accept-edits",
      });
  }
}

export function grokPermissionChoices(request: AcpPermissionRequest) {
  return request.options.flatMap((option) => {
    const persistent = /always|persistent|session/iu.test(`${option.id} ${option.kind}`);
    const sessionEdit = /allow-edits-session/iu.test(`${option.id} ${option.kind}`);
    if (persistent && !sessionEdit) return [];
    const rejecting = /reject|deny/iu.test(`${option.id} ${option.kind}`);
    const cancel = /cancel/iu.test(`${option.id} ${option.kind}`);
    return [
      {
        hint: sessionEdit
          ? ("allow-for-run" as const)
          : cancel
            ? ("cancel" as const)
            : rejecting
              ? ("reject-once" as const)
              : ("allow-once" as const),
        label: option.label,
        optionId: option.id,
      },
    ];
  });
}

/**
 * Grok titles a call with its tool name, or with words about the step; only a
 * name names it, and structured MCP fields name it better still.
 */
export function grokToolIdentity(
  call: import("@opensteer/harness-acp").AcpToolCall,
  context?: Pick<HarnessSessionContext, "agentTools">,
) {
  if (acpMcpTool(call) || !call.title || !/^[\w.:-]+$/u.test(call.title)) return undefined;
  return validToolIdentity(
    context?.agentTools.tools.includes(call.title)
      ? opensteerToolIdentity("opensteer", call.title)
      : { name: call.title, namespace: "acp" },
  );
}

// Adapted from T3 Code's xaiAcpExtension.ts (MIT).
function grokToolSubagents(
  call: import("@opensteer/harness-acp").AcpToolCall,
): AcpNormalizedUpdate[] {
  const input = isRecord(call.rawInput) ? call.rawInput : {};
  const raw = isRecord(call.rawOutput) ? call.rawOutput : {};
  const result = isRecord(raw.Result) ? raw.Result : isRecord(raw.result) ? raw.result : raw;
  const output =
    typeof call.rawOutput === "string"
      ? call.rawOutput
      : (stringValue(result.output) ??
        stringValue(result.text) ??
        call.content
          ?.flatMap((part) => {
            if (!isRecord(part)) return [];
            const content = isRecord(part.content) ? part.content : part;
            return typeof content.text === "string" ? [content.text] : [];
          })
          .join("\n") ??
        "");
  const name = (call.name ?? call.title ?? "").toLowerCase();
  const variant = stringValue(input.variant)?.toLowerCase();
  const poll =
    name.includes("get_command_or_subagent_output") ||
    name === "wait_commands_or_subagents" ||
    variant === "taskoutput" ||
    variant === "task_output";
  const spawn =
    name === "task" ||
    name.includes("spawn_subagent") ||
    name.includes("spawn subagent") ||
    ["task", "cursortask", "spawn_subagent"].includes(variant ?? "") ||
    Boolean(input.subagent_type ?? input.subagentType);
  if (!poll && !spawn) return [];
  const uuid = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
  const key =
    stringValue(result.task_id) ??
    stringValue(result.taskId) ??
    output.match(new RegExp(`(?:Agent ID:|subagent_id:|===\\s*Task)\\s*(${uuid})`, "i"))?.[1] ??
    (poll
      ? (stringValue(input.task_id) ??
        stringValue(input.taskId) ??
        (Array.isArray(input.task_ids) && input.task_ids.length === 1
          ? stringValue(input.task_ids[0])
          : undefined))
      : undefined);
  if (!key || !new RegExp(`^${uuid}$`, "i").test(key)) return [];
  const ack =
    /subagent started in background/i.test(output) ||
    (/subagent_id:/i.test(output) && /get_command_or_subagent_output/i.test(output));
  const status =
    stringValue(result.status)?.toLowerCase() ??
    output.match(/Status:\s*(\w+)/i)?.[1]?.toLowerCase();
  const state: "started" | "completed" | "failed" | "interrupted" =
    status === "cancelled" || status === "canceled"
      ? "interrupted"
      : call.status === "failed" ||
          status === "failed" ||
          status === "error" ||
          (typeof result.exit_code === "number" && result.exit_code !== 0)
        ? "failed"
        : ack
          ? "started"
          : status === "completed" ||
              status === "success" ||
              result.exit_code === 0 ||
              (!poll && call.status === "completed")
            ? "completed"
            : "started";
  const text = ack
    ? undefined
    : (output.match(/=== Output ===\s*([\s\S]*)$/i)?.[1] ?? output).trim();
  const metadata = {
    key,
    kind: "subagent" as const,
    sessionReference: key,
    ...(!poll ? { originCallId: call.id } : {}),
    ...(stringValue(input.description) ? { title: stringValue(input.description)! } : {}),
    ...(stringValue(input.prompt) ? { prompt: stringValue(input.prompt)! } : {}),
    ...(stringValue(input.model) ? { model: stringValue(input.model)! } : {}),
  };
  return [
    { ...metadata, state: "started", ...(text ? { result: text } : {}) },
    ...(state === "started" ? [] : [{ ...metadata, state, ...(text ? { result: text } : {}) }]),
  ];
}

export function normalizeGrokUpdate(update: unknown): readonly AcpNormalizedUpdate[] | undefined {
  if (!isRecord(update) || typeof update.sessionUpdate !== "string") return undefined;
  if (update.sessionUpdate === "subagent_spawned") {
    const key = stringValue(update.subagent_id) ?? stringValue(update.child_session_id);
    if (!key) return [{ kind: "ignore" }];
    return [
      {
        key,
        kind: "subagent",
        ...(stringValue(update.model) ? { model: stringValue(update.model)! } : {}),
        ...(stringValue(update.description) ? { prompt: stringValue(update.description)! } : {}),
        ...(stringValue(update.child_session_id)
          ? { sessionReference: stringValue(update.child_session_id)! }
          : {}),
        state: "started",
        ...(stringValue(update.description) ? { title: stringValue(update.description)! } : {}),
      },
    ];
  }
  if (update.sessionUpdate === "subagent_finished") {
    const key = stringValue(update.subagent_id) ?? stringValue(update.child_session_id);
    if (!key) return [{ kind: "ignore" }];
    const status = stringValue(update.status);
    return [
      {
        key,
        kind: "subagent",
        ...(stringValue(update.output) || stringValue(update.error)
          ? { result: stringValue(update.output) ?? stringValue(update.error)! }
          : {}),
        state:
          status === "cancelled" ? "interrupted" : status === "failed" ? "failed" : "completed",
      },
    ];
  }
  if (
    update.sessionUpdate === "agent_message_chunk" &&
    isRecord(update.content) &&
    typeof update.content.text === "string"
  ) {
    const text = update.content.text;
    const match =
      /Background subagent\s+["']?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})["']?/i.exec(
        text,
      );
    if (match) {
      let tail = text.slice((match.index ?? 0) + match[0].length).trimStart();
      if (tail.startsWith("(")) {
        let depth = 0;
        for (let i = 0; i < tail.length; i++) {
          if (tail[i] === "(") depth++;
          if (tail[i] === ")" && --depth === 0) {
            tail = tail.slice(i + 1);
            break;
          }
        }
      }
      tail = tail.trimStart().split("\n")[0] ?? "";
      const state = /completed successfully/i.test(tail)
        ? "completed"
        : /cancelled|canceled|interrupted/i.test(tail)
          ? "interrupted"
          : /failed|errored|error|crashed|timed out/i.test(tail)
            ? "failed"
            : /completed|finished|ended/i.test(tail)
              ? "completed"
              : undefined;
      if (state)
        return [...normalizeAcpUpdate(update), { key: match[1]!, kind: "subagent", state }];
    }
  }
  const nodeKey = stringValue(update.subagent_id) ?? stringValue(update.child_session_id);
  if (nodeKey) return normalizeAcpUpdate(update).map((entry) => ({ ...entry, nodeKey }));
  return undefined;
}

export function rewriteGrokSkillInvocation(
  text: string,
  context: Pick<HarnessSessionContext, "skills">,
): string {
  const enabled = new Set(context.skills?.skills.map((skill) => skill.fullName) ?? []);
  return text.replace(/(^|\n\n)\$([a-z0-9][a-z0-9_.:-]*)\b/giu, (match, prefix, name) =>
    enabled.has(String(name)) ? `${String(prefix)}/${String(name)}` : String(match),
  );
}

export function grokAcpError(
  error: unknown,
  context: { readonly operation?: string; readonly stderrTail: string },
): OpensteerError {
  const source = `${error instanceof Error ? error.message : ""}\n${context.stderrTail}`;
  const message = sanitizeGrokError(error);
  if (/rate[ _-]?limit|usage[ _-]?limit|quota|capacity.*exhaust/iu.test(source)) {
    return new OpensteerError({
      code: "harness_error",
      details: { [acpFailureCodeDetail]: harnessUsageLimitFailureCode },
      message,
    });
  }
  if (/authentication required|not authenticated|not logged in|unauthori[sz]ed/iu.test(source)) {
    return new OpensteerError({ code: "unauthorized", message: grokAuthenticationDetail });
  }
  return new OpensteerError({
    code: error instanceof OpensteerError ? error.code : "harness_error",
    message,
    retryable: /timeout|timed out|overload|temporar|connection reset/iu.test(source),
  });
}

async function generateGrokText(
  dependencies: Required<GrokHarnessDependencies>,
  context: HarnessGenerateTextInput["context"],
  input: HarnessGenerateTextInput,
): Promise<string> {
  return withBackgroundTextDirectory(context, input.signal, async (directory) => {
    const home = join(directory, "home");
    await mkdir(home, { mode: 0o700 });
    const profilePath = join(directory, "title-agent.md");
    const promptPath = join(directory, "prompt.txt");
    await writeFile(
      profilePath,
      [
        "---",
        "tools: []",
        "disallowedTools:",
        "  - Agent",
        "permissionMode: dontAsk",
        "---",
        "Follow the prompt. Never use tools.",
        "",
      ].join("\n"),
      { mode: 0o600 },
    );
    await writeFile(promptPath, input.prompt, { mode: 0o600 });
    const sourceHome = grokHome(context.environment, context.providerState);
    await copyFile(join(sourceHome, "auth.json"), join(home, "auth.json")).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      },
    );
    const environment = await grokProcessEnvironment(context.environment, context.providerState);
    const titleEnvironment = {
      ...environment.values,
      GROK_HOME: home,
      GROK_MEMORY: "0",
      GROK_SUBAGENTS: "0",
    };
    return await runTitleProcess(
      context,
      {
        args: [
          "--model",
          input.modelSelection.nativeModelId ?? input.modelSelection.modelId,
          "--agent",
          profilePath,
          "--no-subagents",
          "--disable-web-search",
          "--permission-mode",
          "dontAsk",
          "--prompt-file",
          promptPath,
        ],
        cwd: directory,
        environment: titleEnvironment,
        executable: dependencies.executable,
      },
      input.signal,
      undefined,
      /authentication required|not authenticated|rate.?limit|quota/iu,
    );
  });
}

async function inspectGrokAcp(
  dependencies: Required<GrokHarnessDependencies>,

  cwd: string,
  environment: Readonly<Record<string, string>>,
  signal: AbortSignal,
): Promise<AcpInspectionSnapshot> {
  const process = dependencies.spawn({
    args: ["agent", "stdio"],
    cwd,
    environment,
    executable: dependencies.executable,
    maxOutputBytes: 512 * 1_024,
    signal,
  });
  const stderr = collectStreamText(process.stderr);
  void stderr.catch(() => undefined);
  const client = createAcpProtocolClient({
    handlers: {
      elicitation: async () => ({ action: "decline" }),
      permission: async () => null,
      readTextFile: async () => {
        throw new OpensteerError({ code: "forbidden", message: "Inspection cannot read files" });
      },
      update: () => undefined,
    },
    process,
    version: 1,
  });
  try {
    return await client.initialize({
      capabilities: { elicitation: false, fileSystem: "none", terminal: false },
      deadlineMs: initializeTimeoutMs,
      info: { name: "opensteer", version: "0.0.0" },
      metadata: { clientType: "extension" },
      signal,
    });
  } finally {
    client.close();
    await process.terminate(0).catch(() => undefined);
    await process.exited.catch(() => undefined);
    await stderr.catch(() => undefined);
  }
}

async function startGrokDeviceAuthentication(
  dependencies: Required<GrokHarnessDependencies>,
  context: HarnessAuthenticationContext,
): Promise<HarnessAuthenticationStart> {
  const environment = await grokProcessEnvironment(context.environment, context.providerState, {
    includeApiKey: false,
  });
  const lifetime = new AbortController();
  const process = dependencies.spawn({
    args: ["login", "--device-auth"],
    cwd: context.workingDirectory,
    environment: environment.values,
    executable: dependencies.executable,
    maxOutputBytes: 64 * 1_024,
    signal: lifetime.signal,
  });
  process.child.stdin.end();
  const challenge = new Deferred<{ readonly userCode: string; readonly verificationUrl: string }>();
  let text = "";
  const accept = (chunk: Buffer) => {
    text = `${text}${chunk.toString("utf8")}`.slice(-32 * 1_024);
    const parsed = parseGrokDeviceChallenge(text);
    if (parsed) challenge.resolve(parsed);
  };
  const output = Promise.all([
    drainGrokAuthenticationOutput(process.stdout, accept),
    drainGrokAuthenticationOutput(process.stderr, accept),
  ]);
  void output.catch(() => undefined);
  let cancelled = false;
  const abort = () => {
    cancelled = true;
    lifetime.abort(context.signal.reason ?? new Error("Grok sign-in canceled"));
  };
  if (context.signal.aborted) abort();
  else context.signal.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(
    () => lifetime.abort(new Error("Grok sign-in timed out")),
    grokAuthenticationTimeoutMs,
  );
  timer.unref?.();
  const result: Promise<HarnessAuthenticationResult> = Promise.all([process.exited, output])
    .then(([exit]) =>
      exit.code === 0
        ? ({ status: "ready" } as const)
        : ({
            detail: cancelled ? "Grok sign-in was canceled" : "Grok sign-in did not complete",
            status: "failed",
          } as const),
    )
    .finally(() => {
      clearTimeout(timer);
      context.signal.removeEventListener("abort", abort);
    });
  const issued = await Promise.race([challenge.promise, result.then(() => undefined)]);
  if (!issued) {
    const outcome = await result;
    if (outcome.status === "ready") return { status: "ready" };
    throw new OpensteerError({ code: "harness_error", message: outcome.detail });
  }
  return {
    cancel: async () => {
      cancelled = true;
      lifetime.abort(new Error("Grok sign-in canceled"));
      await process.terminate(0).catch(() => undefined);
    },
    challenge: { ...issued, kind: "device-code" },
    result,
    status: "pending",
  };
}

async function drainGrokAuthenticationOutput(
  output: AsyncIterable<Buffer>,
  accept: (chunk: Buffer) => void,
): Promise<void> {
  for await (const chunk of output) accept(chunk);
}

export function parseGrokDeviceChallenge(
  output: string,
): { readonly userCode: string; readonly verificationUrl: string } | undefined {
  const urlText = output.match(/https:\/\/accounts\.x\.ai\/oauth2\/device\?[^\s]+/u)?.[0];
  if (!urlText) return undefined;
  const url = new URL(urlText);
  if (url.origin !== "https://accounts.x.ai" || url.pathname !== "/oauth2/device") return undefined;
  const userCode = url.searchParams.get("user_code");
  if (!userCode || !/^[A-Z0-9]{4}-[A-Z0-9]{4}$/u.test(userCode)) return undefined;
  return { userCode, verificationUrl: url.toString() };
}

async function runGrokCommand(
  dependencies: Required<GrokHarnessDependencies>,

  context: Pick<HarnessInspectionContext, "environment" | "signal" | "workingDirectory">,
  args: readonly string[],
  environment: Readonly<Record<string, string>> = context.environment,
): Promise<{ readonly output: string; readonly stderr: string; readonly stdout: string }> {
  const process = dependencies.spawn({
    args,
    cwd: context.workingDirectory,
    environment,
    executable: dependencies.executable,
    maxOutputBytes: 512 * 1_024,
    signal: context.signal,
  });
  const stdout = collectStreamText(process.stdout);
  const stderr = collectStreamText(process.stderr);
  let exit: Awaited<SupervisedProcess["exited"]>;
  try {
    exit = await withTimeout(process.exited, commandTimeoutMs, {
      signal: context.signal,
      timeoutError: () =>
        new OpensteerError({ code: "timeout", message: "Grok command timed out" }),
    });
  } catch (error) {
    await process.terminate(0).catch(() => undefined);
    await Promise.allSettled([stdout, stderr, process.exited]);
    throw error;
  }
  const [stdoutText, stderrText] = await Promise.all([stdout, stderr]);
  if (exit.code !== 0) {
    throw new OpensteerError({
      code: "harness_error",
      message: `Grok command failed (exit ${exit.code ?? "unknown"})`,
    });
  }
  return { output: `${stdoutText}\n${stderrText}`, stderr: stderrText, stdout: stdoutText };
}

export async function grokProcessEnvironment(
  environment: Readonly<Record<string, string>>,
  providerState: HarnessProviderState,
  options: { readonly includeApiKey?: boolean } = {},
): Promise<{
  readonly apiKey: string | undefined;
  readonly values: Readonly<Record<string, string>>;
}> {
  const values = Object.fromEntries(
    Object.entries(environment).filter(([name]) => name !== "XAI_API_KEY"),
  );
  values.GROK_CLAUDE_AGENTS_ENABLED = "0";
  values.GROK_CLAUDE_HOOKS_ENABLED = "0";
  values.GROK_CLAUDE_MCPS_ENABLED = "0";
  values.GROK_CLAUDE_RULES_ENABLED = "0";
  values.GROK_CLAUDE_SKILLS_ENABLED = "0";
  values.GROK_CODEX_AGENTS_ENABLED = "0";
  values.GROK_CODEX_HOOKS_ENABLED = "0";
  values.GROK_CODEX_MCPS_ENABLED = "0";
  values.GROK_CODEX_RULES_ENABLED = "0";
  values.GROK_CODEX_SKILLS_ENABLED = "0";
  values.GROK_CURSOR_AGENTS_ENABLED = "0";
  values.GROK_CURSOR_HOOKS_ENABLED = "0";
  values.GROK_CURSOR_MCPS_ENABLED = "0";
  values.GROK_CURSOR_RULES_ENABLED = "0";
  values.GROK_CURSOR_SKILLS_ENABLED = "0";
  values.GROK_MEMORY = "0";
  values.GROK_SUBAGENTS = "1";
  if (providerState.kind === "isolated") values.GROK_HOME = grokHome(environment, providerState);
  const apiKey =
    options.includeApiKey === false || providerState.kind !== "isolated"
      ? undefined
      : await grokApiKey(providerState).read();
  if (apiKey) values.XAI_API_KEY = apiKey;
  return { apiKey, values };
}

function grokHome(
  environment: Readonly<Record<string, string>>,
  providerState: HarnessProviderState,
): string {
  if (providerState.kind === "isolated") {
    const home = providerState.providerHomeDirectory;
    if (!home) throw new Error("An isolated Grok profile has no provider home");
    return resolve(home);
  }
  const configured = environment.GROK_HOME?.trim();
  if (configured) {
    if (!isAbsolute(configured)) throw new Error("GROK_HOME must be absolute");
    return resolve(configured);
  }
  const home = environment.HOME;
  return join(home && isAbsolute(home) ? home : homedir(), ".grok");
}

function grokApiKey(providerState: HarnessProviderState) {
  return providerSecretFile(providerState, grokApiKeyFileName, {
    description: "xAI API key",
    maximumBytes: 4_096,
  });
}

const GrokSessionSummarySchema = z.looseObject({
  info: z.looseObject({ cwd: z.string(), id: z.string() }),
});

export async function assertGrokSessionExists(
  reference: string,
  context: HarnessSessionContext,
): Promise<void> {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(reference)) {
    throw new OpensteerError({ code: "bad_request", message: "Invalid Grok session reference" });
  }
  const sessions = join(grokHome(context.environment, context.providerState), "sessions");
  const direct = join(
    sessions,
    encodeURIComponent(context.workspacePath),
    reference,
    "summary.json",
  );
  const candidates = [direct];
  const roots = await readdir(sessions, { withFileTypes: true }).catch(() => []);
  for (const entry of roots) {
    if (!entry.isDirectory()) continue;
    const candidate = join(sessions, entry.name, reference, "summary.json");
    if (candidate !== direct) candidates.push(candidate);
  }
  for (const summary of candidates) {
    const found = await stat(summary).catch(() => undefined);
    if (!found?.isFile() || found.size === 0 || found.size > 1024 * 1024) continue;
    const parsed = await readFile(summary, "utf8")
      .then((text) => GrokSessionSummarySchema.safeParse(JSON.parse(text) as unknown))
      .catch(() => undefined);
    if (
      parsed?.success &&
      parsed.data.info.id === reference &&
      resolve(parsed.data.info.cwd) === resolve(context.workspacePath)
    ) {
      return;
    }
  }
  throw new OpensteerError({
    code: "not_found",
    message: `Grok has no native session ${reference} in this Workspace`,
  });
}

function grokAuthenticationMethod(
  inspection: AcpInspectionSnapshot,
  hasApiKey: boolean,
): string | undefined {
  const ids = new Set(inspection.authMethods.map((method) => method.id));
  const preferred = hasApiKey ? "xai.api_key" : "cached_token";
  if (ids.has(preferred)) return preferred;
  if (ids.has("grok.com")) return "grok.com";
  return inspection.authMethods[0]?.id;
}

function sanitizeGrokError(error: unknown): string {
  // Leave truncation to AcpHarnessSession after named-secret redaction so a
  // credential crossing character 2,000 cannot survive half-sliced.
  if (error instanceof OpensteerError && error.message.trim()) return error.message;
  if (error instanceof Error && error.message.trim()) return error.message;
  return "Grok could not complete the request";
}

function parseGrokVersion(output: string): string {
  return /\bgrok\s+(\d+\.\d+\.\d+)/iu.exec(output)?.[1] ?? "";
}

function grokInstalledRuntime() {
  const entry = harnessCatalogEntry("grok");
  if (!entry || entry.runtime.shape !== "installed") {
    throw new OpensteerError({ code: "internal", message: "Grok runtime is not installed-shaped" });
  }
  return entry.runtime;
}

function assertGrokSource(sourceId: string): void {
  if (sourceId !== grokSourceId) {
    throw new OpensteerError({ code: "bad_request", message: "Unknown Grok source" });
  }
}

function assertConnectionSlot(slot: string | undefined): void {
  if (slot && slot !== grokConnectionSlot) {
    throw new OpensteerError({ code: "bad_request", message: "Unknown Grok connection" });
  }
}

const GrokAuthFileSchema = z.record(z.string(), z.looseObject({ key: z.string().min(1) }));

const GrokBillingSchema = z.looseObject({
  config: z.looseObject({
    creditUsagePercent: z.number().min(0),
    currentPeriod: z
      .looseObject({
        end: z.string().optional(),
        type: z.string().optional(),
      })
      .optional(),
  }),
});

export async function inspectGrokUsage(
  fetcher: typeof fetch,
  home: string,
  signal: AbortSignal,
): Promise<HarnessObservedUsage | undefined> {
  try {
    const text = await readPrivateFileText(join(home, "auth.json"), 256 * 1_024, {
      exposed: () => new Error("Grok credential file permissions are unsafe"),
      invalid: () => new Error("Grok credential file is invalid"),
    });
    if (!text) return undefined;
    const auth = GrokAuthFileSchema.parse(JSON.parse(text) as unknown);
    const credential = auth["https://accounts.x.ai/sign-in"]?.key;
    if (!credential) return undefined;
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
    const response = await fetcher("https://cli-chat-proxy.grok.com/v1/billing?format=credits", {
      headers: {
        Authorization: `Bearer ${credential}`,
        "X-XAI-Token-Auth": "xai-grok-cli",
        "x-grok-client-mode": "cli",
      },
      redirect: "error",
      signal: requestSignal,
    });
    if (!response.ok) return undefined;
    const billing = GrokBillingSchema.parse(await response.json());
    const period = billing.config.currentPeriod;
    const type = period?.type?.toLowerCase() ?? "";
    const label = type.includes("week") ? "Weekly" : type.includes("month") ? "Monthly" : "Credits";
    const reset = period?.end && Number.isFinite(Date.parse(period.end)) ? period.end : null;
    return {
      limitReached: billing.config.creditUsagePercent >= 100,
      observedAt: new Date().toISOString(),
      windows: [
        {
          label,
          resetsAt: reset,
          usedPercent: Math.min(100, billing.config.creditUsagePercent),
        },
      ],
    };
  } catch {
    return undefined;
  }
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

function rememberGrokEfforts(
  target: Map<
    string,
    { readonly defaultValue: string | undefined; readonly values: readonly string[] }
  >,
  models: readonly import("@opensteer/harness").HarnessModelDescriptor[],
): void {
  for (const model of models) {
    const effort = model.options.find((option) => option.id === "effort");
    if (effort?.type !== "select") continue;
    target.set(model.modelId, {
      defaultValue: effort.defaultValue,
      values: effort.values.map((value) => value.value),
    });
  }
}

export function withResolvedGrokEffort(
  context: HarnessSessionContext,
  catalog: ReadonlyMap<
    string,
    { readonly defaultValue: string | undefined; readonly values: readonly string[] }
  >,
): HarnessSessionContext {
  const selected = context.modelSelection;
  const nativeModelId = selected.nativeModelId ?? selected.modelId;
  const offered = catalog.get(nativeModelId) ?? catalog.get(selected.modelId);
  // A value the live catalog no longer lists runs at Grok's own default.
  const chosen = selected.options.effort;
  const effort =
    typeof chosen === "string" && offered?.values.includes(chosen) ? chosen : undefined;
  const options = { ...selected.options };
  delete options.thinking;
  if (effort) options.effort = effort;
  else delete options.effort;
  return {
    ...context,
    modelSelection: { ...selected, options },
  };
}

export function installedGrokExecutable(): string {
  return "grok";
}
