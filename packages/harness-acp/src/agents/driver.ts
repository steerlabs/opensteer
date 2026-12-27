import { acpAcceptsImages, fxSteering } from "../session-capabilities.js";
import { mkdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  acpAgentId,
  acpKeyVariable,
  attachmentImageMaxPixels,
  attachmentMaxBytes,
  attachmentNativeImageMediaTypes,
  acpModelList,
  HarnessIdSchema,
  OpensteerError,
  harnessDriverLabel,
  harnessCatalogEntry,
  type ThreadAccessMode,
} from "@opensteer/core";
import {
  providerSecretFile,
  secretInputAuthentication,
  type HarnessAuthenticationSelection,
  type HarnessAuthenticationStart,
  type HarnessDriver,
  type HarnessDriverCreateContext,
  type HarnessInspectionContext,
  type HarnessInspectionResult,
  type HarnessMcpServers,
  type HarnessPreparationContext,
  type HarnessProcessLaunch,
  type HarnessProviderState,
  type HarnessSessionContext,
  type HarnessSetupMethod,
  type HarnessSourceDescriptor,
} from "@opensteer/harness";
import { AcpHarnessAdapter } from "../adapter.js";
import type { AgentIntegration } from "./models.js";
import { agentHooks, agentPolicy, integrationFromExecutable } from "./compatibility.js";
import { fxCatalog, fxLaunch } from "./fx.js";
import { listFxMcpServers, signInToFxMcpServer } from "./fx-mcp-servers.js";
import type { AcpProtocolVersion } from "../types.js";
import { KiroSession, kiroCatalog } from "./kiro.js";
import {
  AgentInitializationError,
  canLogout,
  checkInstalledVersion,
  cliJson,
  cliJsonResult,
  inspectAgent,
  needsLogin,
  withAgent,
} from "./probe.js";
import {
  RegistryInstaller,
  updateInterval,
  localCommandSchema,
  type AgentCommand,
} from "./registry.js";
import { agentSignIn, copilotSignIn, methodId } from "./sign-in.js";

const settings = z.strictObject({
  agent: acpAgentId,
  models: acpModelList.optional(),
  keyVariable: acpKeyVariable.optional(),
});
type Settings = z.infer<typeof settings>;
const optionalFields = [
  {
    id: "models",
    label: "Additional model IDs",
    kind: "text",
    required: false,
    placeholder: "Comma-separated IDs",
  },
  {
    id: "keyVariable",
    label: "API key variable name",
    kind: "text",
    required: false,
    placeholder: "Example: GEMINI_API_KEY",
    detail:
      "Enter only the variable name ending in _API_KEY or _TOKEN. You’ll enter the key separately.",
  },
] as const;
const sources: readonly HarnessSourceDescriptor[] = [
  {
    sourceId: "acp-registry",
    label: "ACP Registry",
    kind: "gateway",
    quota: "none",
    stateKinds: ["isolated"],
    detail:
      "Install a third-party agent on this computer. Check its source and license in the ACP Registry first. Opensteer checks for updates daily.",
    fields: [
      {
        id: "agent",
        kind: "text",
        label: "Registry agent ID",
        placeholder: "github-copilot-cli",
        required: true,
      },
      ...optionalFields,
    ],
  },
  {
    sourceId: "acp-local",
    label: "Local ACP command",
    kind: "gateway",
    quota: "none",
    stateKinds: ["isolated"],
    detail:
      "Use a command registered on the computer running the task in ~/.config/opensteer/acp/<name>.json.",
    fields: [
      {
        id: "agent",
        kind: "text",
        label: "Registered command name",
        placeholder: "my-agent",
        required: true,
      },
      ...optionalFields,
    ],
  },
];

type Options =
  | { kind: "acp"; cache: string; request?: typeof fetch; localDirectory?: string }
  | { kind: "kiro" | "fx"; executable: string };

function secret(state: HarnessProviderState) {
  return providerSecretFile(state, ".opensteer-acp-key", {
    description: "agent API key",
    maximumBytes: 8192,
  });
}
const primary = "primary";

// Copilot currently negotiates v1. Start there to avoid launching it twice,
// while keeping the normal fallback for agents that only support v2.
function preferredProtocol(integration: AgentIntegration): AcpProtocolVersion {
  return integration === "kiro" || integration === "fx" || integration === "github-copilot-cli"
    ? 1
    : 2;
}

export class AcpAgentDriver implements HarnessDriver {
  readonly kind;
  readonly configSchema;
  readonly accessModes: readonly ThreadAccessMode[];
  readonly environmentVariables: readonly string[];
  readonly probeAccessModes?: NonNullable<HarnessDriver["probeAccessModes"]>;
  readonly mcpServers?: HarnessMcpServers;
  readonly capabilities = {
    approvals: true,
    attachments: true,
    // The Host checks each live model's acceptsImages before admitting an image.
    messageAttachments: {
      nativeImages: {
        maxBytes: attachmentMaxBytes,
        maxPixels: attachmentImageMaxPixels,
        mediaTypes: attachmentNativeImageMediaTypes,
        steering: false,
      },
    },
    interruption: true,
    mcpImageContent: false,
    resume: true,
    steering: false,
    toolCalls: true,
    userInput: true,
    warmReuse: true,
  };
  readonly sources: readonly HarnessSourceDescriptor[];
  readonly #options: Options;
  readonly #registry: RegistryInstaller | undefined;
  // Cache only a protocol preference. Native session capabilities can change
  // on every launch, including after an agent update.
  readonly #versions = new Map<string, AcpProtocolVersion>();
  // Cache fx ACP prompt capabilities per executable to avoid spawning an extra
  // `fx acp` initialize process on every catalog refresh.
  readonly #fxCapabilities = new Map<
    string,
    { readonly images: boolean; readonly steering: boolean }
  >();

  constructor(options: Options) {
    this.#options = options;
    this.capabilities.steering = options.kind === "kiro";
    this.kind = HarnessIdSchema.parse(options.kind);
    this.#registry =
      options.kind === "acp" ? new RegistryInstaller(options.cache, options.request) : undefined;
    this.configSchema = options.kind === "acp" ? settings : z.strictObject({});
    this.sources =
      options.kind === "acp"
        ? sources
        : options.kind === "kiro"
          ? [
              {
                sourceId: "kiro",
                label: "Kiro",
                kind: "first-party",
                quota: "none",
                stateKinds: ["ambient"],
                fields: [],
                detail: "Uses the sign-in from kiro-cli login on this computer.",
              },
              {
                sourceId: "kiro-api-key",
                unattended: { methodId: "api-key" },
                label: "Kiro API key",
                kind: "first-party",
                quota: "none",
                stateKinds: ["isolated"],
                fields: [],
                detail:
                  "Authenticates Kiro CLI using a KIRO_API_KEY stored privately on this computer.",
              },
            ]
          : [
              {
                sourceId: "fx",
                label: "fx",
                kind: "first-party",
                quota: "none",
                stateKinds: ["ambient"],
                fields: [],
                detail:
                  "Uses your fx sign-ins (Vercel AI Gateway, Google, Codex, Grok, and custom providers) on this computer.",
              },
            ];
    this.environmentVariables = harnessCatalogEntry(this.kind)?.userEnvironmentVariables ?? [];
    if (options.kind === "fx") {
      const launch = ({ environment, workingDirectory }: HarnessInspectionContext) => ({
        args: [],
        cwd: workingDirectory,
        environment,
        executable: options.executable,
      });
      this.mcpServers = {
        list: (context) => listFxMcpServers(launch(context), context.signal),
        signIn: (context, name) => signInToFxMcpServer(launch(context), name, context.signal),
        stateKinds: ["ambient"],
      };
    }
    this.accessModes =
      options.kind === "fx" ? ["approval-required", "auto"] : ["approval-required", "full-access"];
    if (options.kind === "fx") {
      this.probeAccessModes = async (environment, signal) => {
        const status = await cliJson(
          { executable: options.executable, args: [], cwd: homedir(), environment },
          ["status", "--json"],
          AbortSignal.any([signal, AbortSignal.timeout(2000)]),
        );
        return z
          .object({ modes: z.array(z.object({ id: z.string() })) })
          .parse(status)
          .modes.some((m) => m.id === "full-access")
          ? [...this.accessModes, "full-access"]
          : this.accessModes;
      };
    }
  }

  #config(context: {
    config: unknown;
    sourceId: string;
  }): Settings & { integration: AgentIntegration } {
    if (!this.sources.some((s) => s.sourceId === context.sourceId))
      throw new Error("Unknown ACP source.");
    if (this.#options.kind !== "acp")
      return { agent: acpAgentId.parse(this.#options.kind), integration: this.#options.kind };
    const config = settings.parse(context.config);
    // A local registration is an arbitrary alias. Calling a command "fx" must
    // never opt it into fx's permission or configuration protocol.
    if (context.sourceId === "acp-registry") {
      const id: string = config.agent;
      switch (id) {
        case "github-copilot-cli":
        case "devin":
        case "factory-droid":
        case "kimi-code":
          return { ...config, integration: id };
      }
    }
    return { ...config, integration: "generic" };
  }
  preparationKey(context: HarnessInspectionContext) {
    const { agent } = this.#config(context);
    return [context.sourceId, agent, Math.floor(Date.now() / updateInterval)].join(":");
  }
  async tryPrepareFast(context: HarnessInspectionContext) {
    if (context.sourceId !== "acp-registry") return true;
    return this.#registry?.readiness(this.#config(context).agent) ?? false;
  }
  async prepare(context: HarnessPreparationContext) {
    if (context.sourceId === "acp-registry" && this.#registry) {
      const { agent, integration } = this.#config(context);
      await this.#registry.prepare(
        agent,
        {
          environment: context.environment,
          signal: context.signal,
          ...(context.repair ? { repair: true } : {}),
        },
        async (command, signal) => {
          // Check the installed command before publishing it, without sending a
          // key, creating a session, or performing an interactive login.
          const launch = await this.#launch(
            { agent },
            context.sourceId,
            context.providerState,
            context.environment,
            context.workingDirectory,
            command,
          );
          try {
            await withAgent(launch, signal, preferredProtocol(integration), async () => undefined);
          } catch (error) {
            signal.throwIfAborted();
            if (!needsLogin(error))
              throw new Error(
                `The installed ${agent} command did not initialize an ACP connection.`,
                { cause: error },
              );
          }
          this.#versions.clear();
        },
      );
    }
  }
  async #command(id: string, sourceId: string): Promise<AgentCommand> {
    const options = this.#options;
    if (options.kind !== "acp")
      return {
        executable: options.executable,
        args: options.kind === "kiro" ? ["acp", "--agent-engine=v3", "--auth-method=cli"] : ["acp"],
        env: {},
      };
    if (sourceId === "acp-registry" && this.#registry) return this.#registry.command(id);
    // Only the machine owner can register an executable. Account settings sent
    // across the Host/Runner boundary carry a name, never a command line.
    const path = join(
      options.localDirectory ?? join(homedir(), ".config", "opensteer", "acp"),
      id + ".json",
    );
    try {
      return localCommandSchema.parse(JSON.parse(await readFile(path, "utf8")));
    } catch {
      throw new OpensteerError({
        code: "bad_request",
        message: `Register ${id} in ~/.config/opensteer/acp/${id}.json with an absolute executable and an array of arguments.`,
      });
    }
  }
  async #launch(
    config: Settings,
    sourceId: string,
    state: HarnessProviderState,
    environment: Readonly<Record<string, string>>,
    cwd: string,
    candidate?: AgentCommand,
  ): Promise<HarnessProcessLaunch> {
    const { executable, args, env } = candidate ?? (await this.#command(config.agent, sourceId));
    if (this.#options.kind === "kiro" && sourceId === "kiro-api-key") {
      const kiroKey = await secret(state).read();
      if (!kiroKey)
        throw new OpensteerError({
          code: "unauthorized",
          message: "Enter your KIRO_API_KEY in AI settings before starting Kiro.",
        });
      return {
        executable,
        args,
        cwd,
        environment: { ...environment, KIRO_API_KEY: kiroKey },
      };
    }
    if (this.#options.kind !== "acp") return { executable, args, environment, cwd };
    const home = state.providerHomeDirectory;
    if (state.kind !== "isolated" || !home)
      throw new Error("ACP agents require a private account directory.");
    await mkdir(home, { recursive: true, mode: 0o700 });
    const key = config.keyVariable ? await secret(state).read() : undefined;
    if (config.keyVariable && !key)
      throw new OpensteerError({
        code: "unauthorized",
        message: "Enter an API key in AI settings before starting this agent.",
      });
    return {
      executable,
      args,
      cwd,
      environment: {
        ...environment,
        ...env,
        HOME: home,
        USERPROFILE: home,
        XDG_CONFIG_HOME: join(home, ".config"),
        XDG_DATA_HOME: join(home, ".local", "share"),
        XDG_STATE_HOME: join(home, ".local", "state"),
        XDG_CACHE_HOME: join(home, ".cache"),
        ...(process.platform === "win32"
          ? {
              APPDATA: join(home, "AppData", "Roaming"),
              LOCALAPPDATA: join(home, "AppData", "Local"),
            }
          : {}),
        ...(config.keyVariable && key ? { [config.keyVariable]: key } : {}),
      },
    };
  }

  async inspect(context: HarnessInspectionContext): Promise<HarnessInspectionResult> {
    const config = this.#config(context);
    const localCommand =
      context.sourceId === "acp-local"
        ? await this.#command(config.agent, context.sourceId).catch(() => undefined)
        : undefined;
    const integration = localCommand
      ? integrationFromExecutable(localCommand.executable)
      : config.integration;
    const { agent: id } = config;
    const { providerState: state } = context;
    const label = this.kind === "acp" ? id : harnessDriverLabel(this.kind);
    const setupMethods: HarnessSetupMethod[] = [];
    const kiroApiKeySource = this.#options.kind === "kiro" && context.sourceId === "kiro-api-key";
    const effectiveKeyVariable = kiroApiKeySource ? "KIRO_API_KEY" : config.keyVariable;
    const key = Boolean(effectiveKeyVariable && (await secret(state).read()));
    const connection = { connectionSlot: primary, label, logoutSupported: key };
    const signIn = (
      extra?: Pick<
        Extract<HarnessInspectionResult, { status: "authentication-required" }>,
        "subProviders"
      >,
    ): HarnessInspectionResult => ({
      status: "authentication-required",
      setupMethods,
      connections: [{ ...connection, status: "authentication-required" }],
      ...(extra?.subProviders ? { subProviders: extra.subProviders } : {}),
      detail:
        this.kind === "acp"
          ? `Sign in to ${label} or use an API key supported by this agent.`
          : kiroApiKeySource
            ? "Enter a Kiro API key to connect this account."
            : `Run ${this.kind === "kiro" ? "kiro-cli" : "fx"} login on the computer running the task, then refresh.`,
    });
    if (effectiveKeyVariable) {
      setupMethods.push({
        kind: "secret-input",
        inputLabel: effectiveKeyVariable,
        label: "Enter API key",
        connectionSlot: primary,
        methodId: "api-key",
      });
      if (!key) return signIn();
    }
    if (integration === "github-copilot-cli")
      setupMethods.push({
        kind: "device-code",
        label: "Sign in with GitHub",
        methodId: "github-device",
        connectionSlot: primary,
      });
    try {
      const launch = await this.#launch(
        config,
        context.sourceId,
        state,
        context.environment,
        context.workingDirectory,
        localCommand,
      );
      const signal = AbortSignal.any([context.signal, AbortSignal.timeout(25_000)]);
      if (this.#options.kind === "fx") {
        await checkInstalledVersion(launch, "fx", signal);
        const catalog = await fxCatalog(launch, signal, cliJsonResult);
        if (catalog.probeError) {
          return {
            status: "unavailable",
            connections: [],
            setupMethods,
            subProviders: catalog.subProviders,
            detail: catalog.probeError,
          };
        }
        if (!catalog.authenticated) {
          return signIn({ subProviders: catalog.subProviders });
        }
        if (catalog.models.length === 0) {
          return {
            status: "unavailable",
            connections: [{ ...connection, status: "unavailable" }],
            setupMethods,
            subProviders: catalog.subProviders,
            detail:
              catalog.detail ??
              "fx did not report any models. Check fx models --json on the computer running the task.",
          };
        }
        // Cache fx ACP prompt capabilities per executable so repeat refreshes
        // never spawn extra `fx acp` processes or save sessions in ~/.fx.
        let capabilities = this.#fxCapabilities.get(launch.executable);
        if (!capabilities) {
          capabilities = await withAgent(
            launch,
            AbortSignal.any([signal, AbortSignal.timeout(6_000)]),
            1,
            async (_client, info) => ({
              images: acpAcceptsImages(info),
              steering: fxSteering(info),
            }),
          ).catch(() => undefined);
          if (capabilities) this.#fxCapabilities.set(launch.executable, capabilities);
        }
        signal.throwIfAborted();
        if (capabilities) this.capabilities.steering = capabilities.steering;
        return {
          status: "ready",
          completeness: catalog.completeness,
          ...(catalog.defaultAlias ? { defaultAlias: catalog.defaultAlias } : {}),
          ...(catalog.detail ? { detail: catalog.detail } : {}),
          models: capabilities
            ? catalog.models.map((model) => ({ ...model, acceptsImages: capabilities.images }))
            : catalog.models,
          subProviders: catalog.subProviders,
          connections: [{ ...connection, status: "connected" }],
        };
      }
      if (this.#options.kind === "kiro") {
        await checkInstalledVersion(launch, "kiro", signal);
        const catalog = await kiroCatalog(launch, signal);
        if (!catalog.models.length) return signIn();
        return {
          status: "ready",
          ...(catalog.defaultAlias ? { defaultAlias: catalog.defaultAlias } : {}),
          models: catalog.models,
          setupMethods,
          connections: [
            {
              ...connection,
              status: "connected",
              ...(kiroApiKeySource ? { authKind: "api-key" as const } : {}),
            },
          ],
        };
      }
      const info = await inspectAgent(
        launch,
        id,
        signal,
        this.#versions.get(state.continuationKey) ?? preferredProtocol(integration),
        config.models?.split(",").map((entry) => entry.trim()) ?? [],
        integration,
      );
      this.#versions.set(state.continuationKey, info.version);
      if (this.kind === "fx" && info.models) this.capabilities.steering = info.steering;
      // A local session may still open after a provider refused a Run. Keep
      // its supported sign-in methods available for reconnecting the account.
      if (this.kind === "acp" && !setupMethods.length)
        for (const method of info.methods
          .filter((m) => !m.terminal && !m.environment)
          .slice(0, 16)) {
          setupMethods.push({
            kind: "browser-code",
            methodId: methodId(method.id),
            label: method.name.slice(0, 120) || "Sign in",
            connectionSlot: primary,
          });
        }
      if (!info.models) return signIn();
      return {
        status: "ready",
        setupMethods,
        commands: info.commands,
        models: info.models,
        connections: [
          {
            ...connection,
            status: "connected",
            logoutSupported: key || (this.kind === "acp" && info.logoutSupported === true),
            ...(key ? { authKind: "api-key" as const } : {}),
          },
        ],
      };
    } catch (error) {
      context.signal.throwIfAborted();
      if (needsLogin(error)) return signIn();
      if (
        context.sourceId === "acp-registry" &&
        (error instanceof AgentInitializationError ||
          (await this.tryPrepareFast(context)) === false)
      ) {
        return {
          status: "unavailable",
          detail: `The installed ${label} command needs repair.`,
          retryPreparation: true,
        };
      }
      return {
        status: "unavailable",
        detail:
          error instanceof OpensteerError &&
          (error.code === "bad_request" || error.code === "harness_error")
            ? error.message
            : `Could not start ${label}. Check the installed command, sign-in and ACP support, then refresh.`,
      };
    }
  }

  async authenticate(
    context: HarnessInspectionContext,
    selection: HarnessAuthenticationSelection,
  ): Promise<HarnessAuthenticationStart> {
    const config = this.#config(context);
    if (
      this.kind === "kiro" &&
      context.sourceId === "kiro-api-key" &&
      context.providerState.kind === "isolated" &&
      selection.methodId === "api-key"
    ) {
      return secretInputAuthentication({
        engineLabel: "Kiro",
        inputLabel: "KIRO_API_KEY",
        maximumLength: 8192,
        signal: context.signal,
        requiredMessage: "Enter your Kiro API key.",
        cancelledDetail: "Sign-in cancelled.",
        storeFailedDetail: "Could not save the Kiro API key.",
        store: (value) => secret(context.providerState).write(value),
      });
    }
    if (this.kind !== "acp" || context.providerState.kind !== "isolated")
      throw new Error("Use the installed agent’s own login command.");
    if (config.keyVariable && selection.methodId === "api-key") {
      return secretInputAuthentication({
        engineLabel: config.agent,
        inputLabel: config.keyVariable,
        maximumLength: 8192,
        signal: context.signal,
        requiredMessage: "Enter an API key.",
        cancelledDetail: "Sign-in cancelled.",
        storeFailedDetail: "Could not save the agent API key.",
        store: (value) => secret(context.providerState).write(value),
      });
    }
    const launch = await this.#launch(
      config,
      context.sourceId,
      context.providerState,
      context.environment,
      context.workingDirectory,
    );
    const integration =
      context.sourceId === "acp-local"
        ? integrationFromExecutable(launch.executable)
        : config.integration;
    if (integration === "github-copilot-cli" && selection.methodId === "github-device")
      return copilotSignIn(launch, context.signal);
    return agentSignIn(
      launch,
      context.signal,
      this.#versions.get(context.providerState.continuationKey) ?? preferredProtocol(integration),
      selection.methodId,
    );
  }

  async logout(context: HarnessInspectionContext) {
    const config = this.#config(context);
    if (config.keyVariable || (this.kind === "kiro" && context.sourceId === "kiro-api-key")) {
      return secret(context.providerState).remove();
    }
    if (this.kind !== "acp" || context.providerState.kind !== "isolated")
      throw new Error("Use the agent’s own sign-out command.");
    const launch = await this.#launch(
      config,
      context.sourceId,
      context.providerState,
      context.environment,
      context.workingDirectory,
    );
    const integration =
      context.sourceId === "acp-local"
        ? integrationFromExecutable(launch.executable)
        : config.integration;
    const signal = AbortSignal.any([context.signal, AbortSignal.timeout(25_000)]);
    await withAgent(
      launch,
      signal,
      this.#versions.get(context.providerState.continuationKey) ?? preferredProtocol(integration),
      async (client, info, version) => {
        if (!canLogout(info, version))
          throw new Error("This agent does not support signing out through ACP.");
        await client.logout(signal);
      },
    );
  }
  async create(context: HarnessDriverCreateContext) {
    const config = this.#config(context);
    const resolveIntegration = async (): Promise<AgentIntegration> => {
      if (context.sourceId !== "acp-local") return config.integration;
      const command = await this.#command(config.agent, context.sourceId).catch(() => undefined);
      return command ? integrationFromExecutable(command.executable) : config.integration;
    };
    const launchForRun = async (run: HarnessSessionContext) => {
      const launch = await this.#launch(
        config,
        context.sourceId,
        run.providerState,
        run.environment,
        run.workspacePath,
      );
      if (this.#options.kind !== "acp")
        await checkInstalledVersion(launch, this.#options.kind, run.signal);
      const integration =
        context.sourceId === "acp-local"
          ? integrationFromExecutable(launch.executable)
          : config.integration;
      return integration === "fx" ? fxLaunch(launch, run.modelSelection) : launch;
    };
    return new AcpHarnessAdapter(context.instanceId, {
      engineLabel: config.agent,
      capabilities: this.capabilities,
      forSession: async (run) => {
        const integration = await resolveIntegration();
        const key = run.providerState.continuationKey;
        const preferred = this.#versions.get(key) ?? preferredProtocol(integration);
        const configure = (version: AcpProtocolVersion) => {
          const kiro = integration === "kiro" ? new KiroSession() : undefined;
          return {
            policy: agentPolicy(integration, version, kiro),
            hooks: agentHooks(integration, config.agent, kiro),
          };
        };
        if (this.kind !== "acp") return configure(preferred);
        return {
          ...configure(preferred),
          onInitialized: (version) => this.#versions.set(key, version),
          retryInitialization: (error) =>
            needsLogin(error) ? undefined : configure(preferred === 1 ? 2 : 1),
        };
      },
      launch: ({ context: run }) => launchForRun(run),
    });
  }
}
