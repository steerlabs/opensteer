import {
  attachmentImageMaxPixels,
  attachmentMaxBytes,
  attachmentNativeImageMediaTypes,
  HarnessIdSchema,
  OpensteerError,
  type HarnessInstanceId,
  type ThreadAccessMode,
} from "@opensteer/core";
import {
  assertFreshProviderSessionContext,
  attachLabSubProviders,
  backgroundTextResult,
  engineCommands,
  engineQuestion,
  HarnessSessionRegistry,
  meetsMinimumVersion,
  profileHarnessProviderStoreScope,
  providerSecretFile,
  secretInputAuthentication,
  withBackgroundTextDirectory,
  workerEligibility,
  type HarnessAdapter,
  type HarnessAuthenticationContext,
  type HarnessAuthenticationSelection,
  type HarnessAuthenticationStart,
  type HarnessCapabilities,
  type HarnessDriver,
  type HarnessDriverCreateContext,
  type HarnessGenerateTextInput,
  type HarnessGenerateTextResult,
  type HarnessInspectionContext,
  type HarnessInspectionResult,
  type HarnessObservedConnection,
  type HarnessProviderState,
  type HarnessSession,
  type HarnessSessionContext,
  type HarnessSetupMethod,
  type HarnessSourceDescriptor,
} from "@opensteer/harness";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { randomUUID } from "node:crypto";
import {
  inIsolatedCopilotSession,
  readCopilotAccount,
  readCopilotUsage,
  signOutOfCopilot,
  startCopilotSignIn,
} from "./account.js";
import { copilotPromptCommands } from "./commands.js";
import { CopilotHarnessConfigSchema } from "./config.js";
import {
  copilotContextOptionId,
  copilotEffortOptionId,
  copilotInference,
  copilotLightModel,
  copilotModelDescriptors,
  CopilotOwnModels,
  nativeCopilotModel,
  selectCopilotModel,
  type CopilotModel,
} from "./models.js";
import {
  copilotEnvironment,
  copilotRequirement,
  openCopilotRuntime,
  type CopilotRuntime,
  type OpenCopilotRuntime,
} from "./runtime.js";
import { CopilotHarnessSession } from "./session.js";

const sourceId = "github-copilot";
const connectionSlot = "primary";
const deviceMethodId = "github-device";
const unencryptedDeviceMethodId = "github-device-unencrypted";
const tokenMethodId = "github-token";
const catalogTimeoutMs = 10_000;

const sources = [
  {
    detail: "Your GitHub Copilot plan, through the Copilot CLI on this computer.",
    fields: [],
    kind: "first-party",
    label: "GitHub Copilot",
    quota: "windows",
    sourceId,
    stateKinds: ["ambient", "isolated"],
  },
] as const satisfies readonly HarnessSourceDescriptor[];

const capabilities: HarnessCapabilities = Object.freeze({
  approvals: true,
  attachments: true,
  interruption: true,
  longRequestHold: true,
  mcpImageContent: true,
  messageAttachments: {
    nativeImages: {
      maxBytes: attachmentMaxBytes,
      maxPixels: attachmentImageMaxPixels,
      mediaTypes: attachmentNativeImageMediaTypes,
      steering: true,
    },
  },
  readsWorkingFolderInstructions: true,
  resume: true,
  steering: true,
  subagentStop: true,
  toolCalls: true,
  userInput: true,
  warmReuse: true,
  warmSelection: { model: true, options: [copilotEffortOptionId, copilotContextOptionId] },
});

const deviceMethod: HarnessSetupMethod = {
  connectionSlot,
  detail: "Approve Copilot on GitHub with a code. The sign-in is kept in this computer's keychain.",
  kind: "device-code",
  label: "Sign in with GitHub",
  methodId: deviceMethodId,
};
/** Linux often has no keychain. Its label says where the login goes, so choosing it is the consent. */
const unencryptedDeviceMethod: HarnessSetupMethod = {
  connectionSlot,
  detail:
    "For a computer without a keychain. Copilot keeps the sign-in in its own folder (~/.copilot), where any program you run can read it.",
  kind: "device-code",
  label: "Sign in with GitHub, kept unencrypted",
  methodId: unencryptedDeviceMethodId,
};
const tokenMethod: HarnessSetupMethod = {
  connectionSlot,
  detail: "A fine-grained token with the Copilot Requests permission, kept for this account only.",
  inputLabel: "GitHub token",
  inputPlaceholder: "github_pat_…",
  kind: "secret-input",
  label: "GitHub token",
  methodId: tokenMethodId,
};

/**
 * The person's own login is the CLI's to keep. An account of its own takes a
 * token instead: the keychain holds one login per GitHub account whatever
 * folder Copilot runs in, so signing out of one would sign out the other.
 */
const setupMethods = (state: HarnessProviderState): readonly HarnessSetupMethod[] =>
  state.kind === "isolated"
    ? [tokenMethod]
    : process.platform === "linux"
      ? [deviceMethod, unencryptedDeviceMethod]
      : [deviceMethod];

const tokenFile = (state: HarnessProviderState) =>
  providerSecretFile(state, ".opensteer-github-token", {
    description: "GitHub token",
    maximumBytes: 8_192,
  });

const githubToken = async (state: HarnessProviderState) =>
  state.kind === "isolated" ? tokenFile(state).read() : undefined;

export interface CopilotHarnessDependencies {
  readonly executable: string;
  readonly open?: OpenCopilotRuntime;
}

export class CopilotHarnessDriver implements HarnessDriver {
  readonly accessModes = [
    "approval-required",
    "auto-accept-edits",
    "auto",
    "full-access",
  ] as const satisfies readonly ThreadAccessMode[];
  readonly capabilities = capabilities;
  readonly configSchema = CopilotHarnessConfigSchema;
  readonly environmentVariables = ["COPILOT_HOME"] as const;
  readonly kind = HarnessIdSchema.parse("copilot");
  readonly providerStoreScope = profileHarnessProviderStoreScope;
  readonly sources = sources;
  /** Each account's last catalog: a Run needs what a context size costs, not another request for it. */
  readonly #catalogs = new Map<string, readonly CopilotModel[]>();
  readonly #executable: string;
  readonly #open: OpenCopilotRuntime;

  constructor({ executable, open }: CopilotHarnessDependencies) {
    this.#executable = executable;
    this.#open = open ?? openCopilotRuntime;
  }

  async #runtime(context: HarnessInspectionContext): Promise<CopilotRuntime> {
    return this.#open({
      cwd: context.workingDirectory,
      environment: {
        ...copilotEnvironment(context.environment, context.providerState),
        ...engineQuestion,
      },
      executable: this.#executable,
      githubToken: await githubToken(context.providerState),
      signal: context.signal,
    });
  }

  async inspect(context: HarnessInspectionContext): Promise<HarnessInspectionResult> {
    assertSource(context.sourceId);
    CopilotHarnessConfigSchema.parse(context.config);
    const { providerState } = context;
    const methods = setupMethods(providerState);
    if (providerState.kind === "isolated" && !(await githubToken(providerState)))
      return signInRequired(methods, "Enter a GitHub token to connect this account.");
    let runtime: CopilotRuntime;
    try {
      runtime = await this.#runtime(context);
    } catch (error) {
      context.signal.throwIfAborted();
      if (error instanceof OpensteerError)
        return { detail: error.message, setupMethods: methods, status: "unavailable" };
      throw error;
    }
    try {
      const { client } = runtime;
      const { version } = await client.getStatus();
      const { minimumVersion } = copilotRequirement();
      if (!meetsMinimumVersion(version, minimumVersion))
        return {
          detail: `GitHub Copilot CLI ${version} is installed; Opensteer needs ${minimumVersion} or newer. Run \`copilot --no-auto-update update\``,
          status: "unavailable",
        };
      const [auth, own, skills] = await Promise.all([
        client.getAuthStatus(),
        new CopilotOwnModels(client).list(),
        client.rpc.skills.discover({ projectPaths: [] }).then(
          (result) => result.skills,
          () => [],
        ),
      ]);
      if (!auth.isAuthenticated && own.length === 0)
        return signInRequired(
          methods,
          providerState.kind === "isolated"
            ? "GitHub did not accept this token. Enter another one."
            : "Sign in to GitHub Copilot to use this account.",
        );
      const account = auth.isAuthenticated
        ? await readCopilotAccount(runtime).catch(() => undefined)
        : undefined;
      const listed = auth.isAuthenticated
        ? await client.listModels().catch((error: unknown) => {
            if (account?.allowed === false) return [];
            throw error;
          })
        : [];
      const models = [...listed, ...own];
      const connection: HarnessObservedConnection = {
        ...(auth.login?.trim() ? { accountLabel: auth.login.trim() } : {}),
        authKind: auth.isAuthenticated ? "subscription" : "none",
        ...(account?.plan ? { billingLabel: account.plan } : {}),
        connectionSlot,
        label: "GitHub Copilot",
        // The GitHub CLI's login is not Copilot's to end.
        logoutSupported: providerState.kind === "isolated" || auth.authType === "user",
        status: auth.isAuthenticated ? "connected" : "authentication-required",
      };
      if (models.length === 0)
        return {
          connections: [connection],
          detail:
            account?.allowed === false
              ? `This GitHub account cannot use GitHub Copilot. ${account.canSignUp ? "Sign up at https://github.com/features/copilot" : "Check your plan, or ask your company for access"}, then refresh.`
              : "GitHub Copilot did not report any models for this account.",
          setupMethods: methods,
          status: "unavailable",
        };
      this.#catalogs.set(providerState.continuationKey, models);
      const usage = auth.isAuthenticated
        ? await readCopilotUsage(runtime, account?.quotaReset).catch(() => undefined)
        : undefined;
      const catalog = attachLabSubProviders(copilotModelDescriptors(models));
      const lightModel = copilotLightModel(catalog.models);
      return {
        commands: engineCommands([
          {
            argumentHint: "What the summary should keep",
            description: "Summarize the conversation to free up context",
            name: "compact",
          },
          ...copilotPromptCommands,
          ...skills
            .filter((skill) => skill.enabled && skill.userInvocable)
            .map((skill) => ({
              description: skill.description,
              kind: "skill",
              name: skill.commandName ?? skill.name,
            })),
        ]),
        connections: [{ ...connection, ...(usage ? { usage } : {}) }],
        detail: auth.isAuthenticated
          ? `GitHub Copilot CLI ${version} is ready`
          : "Using your own models. Sign in to use GitHub's models too.",
        ...(lightModel ? { lightModel } : {}),
        models: catalog.models,
        setupMethods: methods,
        status: "ready",
        subProviders: catalog.subProviders,
        workerEligibility: workerEligibility("subscription"),
      };
    } finally {
      await runtime.close();
    }
  }

  async authenticate(
    context: HarnessAuthenticationContext,
    selection: HarnessAuthenticationSelection,
  ): Promise<HarnessAuthenticationStart> {
    assertSource(context.sourceId);
    const { providerState } = context;
    if (!setupMethods(providerState).some(({ methodId }) => methodId === selection.methodId))
      throw new OpensteerError({
        code: "bad_request",
        message: "Unknown GitHub Copilot setup method",
      });
    if (selection.methodId === tokenMethodId)
      return secretInputAuthentication({
        cancelledDetail: "The GitHub token was not entered",
        engineLabel: "GitHub Copilot",
        inputLabel: "GitHub token",
        maximumLength: 1_024,
        requiredMessage: "A GitHub token is required",
        signal: context.signal,
        store: (token) => tokenFile(providerState).write(token),
        storeFailedDetail: "The GitHub token could not be stored",
      });
    return startCopilotSignIn(await this.#runtime(context), {
      plaintext: selection.methodId === unencryptedDeviceMethodId,
      signal: context.signal,
    });
  }

  async logout(context: HarnessAuthenticationContext): Promise<void> {
    assertSource(context.sourceId);
    this.#catalogs.delete(context.providerState.continuationKey);
    if (context.providerState.kind === "isolated") {
      await tokenFile(context.providerState).remove();
      return;
    }
    const runtime = await this.#runtime(context);
    try {
      await signOutOfCopilot(runtime);
    } finally {
      await runtime.close();
    }
  }

  async removeProfile(context: HarnessAuthenticationContext): Promise<void> {
    if (context.providerState.kind === "isolated") await tokenFile(context.providerState).remove();
  }

  async create(context: HarnessDriverCreateContext): Promise<HarnessAdapter> {
    assertSource(context.sourceId);
    CopilotHarnessConfigSchema.parse(context.config);
    return new CopilotHarnessAdapter(context.instanceId, this.#executable, this.#open, (state) => {
      const known = this.#catalogs.get(state.continuationKey);
      return async (runtime) => {
        if (known) return known;
        // A Run can start before anything has read the catalog. It only decides a default.
        const listed = await withTimeout(runtime.client.listModels(), catalogTimeoutMs, {
          timeoutError: () => new Error("GitHub Copilot did not list its models in time"),
        }).catch(() => []);
        if (listed.length > 0) this.#catalogs.set(state.continuationKey, listed);
        return listed;
      };
    });
  }
}

class CopilotHarnessAdapter implements HarnessAdapter {
  readonly capabilities = capabilities;
  readonly instanceId: HarnessInstanceId;
  readonly #catalog: (
    state: HarnessProviderState,
  ) => (runtime: CopilotRuntime) => Promise<readonly CopilotModel[]>;
  readonly #executable: string;
  readonly #open: OpenCopilotRuntime;
  readonly #sessions = new HarnessSessionRegistry<CopilotHarnessSession>("GitHub Copilot");

  constructor(
    instanceId: HarnessInstanceId,
    executable: string,
    open: OpenCopilotRuntime,
    catalog: (
      state: HarnessProviderState,
    ) => (runtime: CopilotRuntime) => Promise<readonly CopilotModel[]>,
  ) {
    this.#catalog = catalog;
    this.#executable = executable;
    this.#open = open;
    this.instanceId = instanceId;
  }

  async startSession(context: HarnessSessionContext): Promise<HarnessSession> {
    this.#sessions.assertOpen();
    assertFreshProviderSessionContext(context);
    return this.#session(randomUUID(), context, false);
  }

  async resumeSession(reference: string, context: HarnessSessionContext): Promise<HarnessSession> {
    this.#sessions.assertOpen();
    return this.#session(reference, context, true);
  }

  #session(reference: string, context: HarnessSessionContext, resume: boolean) {
    return this.#sessions.open(reference, () =>
      CopilotHarnessSession.open(
        {
          executable: this.#executable,
          githubToken: () => githubToken(context.providerState),
          models: this.#catalog(context.providerState),
          open: this.#open,
        },
        context,
        reference,
        resume,
        (session) => this.#sessions.release(session),
      ),
    );
  }

  generateText({
    context,
    modelSelection,
    prompt,
    signal,
  }: HarnessGenerateTextInput): Promise<HarnessGenerateTextResult> {
    return backgroundTextResult(signal, () =>
      withBackgroundTextDirectory(context, signal, async (directory) => {
        const runtime = await this.#open({
          cwd: directory,
          environment: copilotEnvironment(context.environment, context.providerState),
          executable: this.#executable,
          githubToken: await githubToken(context.providerState),
          signal,
          wrapProcessLaunch: context.wrapProcessLaunch,
        });
        try {
          const model = nativeCopilotModel(modelSelection);
          const own = new CopilotOwnModels(runtime.client);
          const isOwn = await own.owns(model);
          return await inIsolatedCopilotSession(
            runtime,
            {
              events: { streaming: true },
              ...(isOwn ? {} : { inference: copilotInference(modelSelection, []), model }),
              permissions: { onRequest: () => ({ kind: "user-not-available" }) },
              systemMessage: {
                content:
                  "You write short pieces of text for a coding app. Reply with only what the request asks for.",
                mode: "replace",
              },
              workingDirectory: directory,
            },
            async (session) => {
              if (isOwn) await selectCopilotModel(session, own, modelSelection, []);
              return (await session.sendAndWait({ prompt }, 10 * 60_000))?.data.content ?? "";
            },
          );
        } finally {
          await runtime.close();
        }
      }),
    );
  }

  close(): Promise<void> {
    return this.#sessions.close();
  }
}

function signInRequired(
  methods: readonly HarnessSetupMethod[],
  detail: string,
): HarnessInspectionResult {
  return {
    connections: [
      {
        authKind: "subscription",
        connectionSlot,
        label: "GitHub Copilot",
        logoutSupported: false,
        status: "authentication-required",
      },
    ],
    detail,
    setupMethods: methods,
    status: "authentication-required",
  };
}

function assertSource(id: string): void {
  if (id !== sourceId)
    throw new OpensteerError({ code: "bad_request", message: "Unknown GitHub Copilot source" });
}
