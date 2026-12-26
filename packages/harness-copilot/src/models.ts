// Context tiers, company-disabled models and plan names follow T3 Code's Copilot provider.
import type { CopilotClient, CopilotSession } from "@microsoft/copilot-sdk";
import {
  ModelIdSchema,
  ModelProviderIdSchema,
  OpensteerError,
  type DelegationModelChoice,
  type ModelSelection,
} from "@opensteer/core";
import {
  reasoningEffortLabel,
  resolveLightModel,
  type HarnessModelDescriptor,
} from "@opensteer/harness";

export type CopilotModel = Awaited<ReturnType<CopilotClient["listModels"]>>[number];
type SavedProviders = Awaited<ReturnType<CopilotClient["rpc"]["providers"]["config"]["read"]>>;

export const copilotModelProviderId = ModelProviderIdSchema.parse("github-copilot");
export const copilotEffortOptionId = "effort";
export const copilotContextOptionId = "contextWindow";
const autoModel = "auto";

/**
 * What an account can use. Copilot Free has no models to choose from: Copilot
 * picks one itself, which it reports apart from an empty list.
 */
export async function listCopilotModels(client: CopilotClient): Promise<readonly CopilotModel[]> {
  const models = await client.listModels();
  if (models.length > 0) return models;
  const { auto } = await client.rpc.models.list({});
  return auto?.tiers.some(({ status }) => status?.enabled !== false)
    ? [{ capabilities: { limits: {}, supports: {} }, id: autoModel, name: "Auto" }]
    : [];
}

export const nativeCopilotModel = (selection: ModelSelection): string =>
  selection.nativeModelId ?? selection.modelId;

/** Prompt budgets per tier, the size Copilot itself measures a conversation against. */
function promptBudgets(model: CopilotModel) {
  const prices = model.billing?.tokenPrices;
  const largest = model.capabilities.limits?.max_prompt_tokens;
  const long = prices?.longContext?.maxPromptTokens;
  const standard = prices?.maxPromptTokens;
  if (long === undefined || standard === undefined || long <= standard)
    return { longIsFree: false, standard: largest };
  const longIsFree = (
    ["inputPrice", "outputPrice", "cacheReadPrice", "cacheWritePrice", "cacheWrite1hPrice"] as const
  ).every((price) => (prices?.longContext?.[price] ?? prices?.[price]) === prices?.[price]);
  return { long, longIsFree, standard };
}

/** Reasoning and context size for one selection, in Copilot's own terms. */
export function copilotInference(
  selection: ModelSelection,
  models: readonly CopilotModel[],
): { readonly contextTier: "default" | "long_context"; readonly reasoningEffort?: string } {
  const effort = selection.options[copilotEffortOptionId];
  const chosen = selection.options[copilotContextOptionId];
  const model = models.find(({ id }) => id === nativeCopilotModel(selection));
  const tier =
    typeof chosen === "string"
      ? chosen
      : model && promptBudgets(model).longIsFree
        ? "long_context"
        : "default";
  return {
    // Left out, Copilot picks the larger window even where it costs more.
    contextTier: tier === "long_context" ? "long_context" : "default",
    ...(typeof effort === "string" ? { reasoningEffort: effort } : {}),
  };
}

function modelOptions(model: CopilotModel): HarnessModelDescriptor["options"] {
  const efforts = model.supportedReasoningEfforts ?? [];
  const { long, longIsFree, standard } = promptBudgets(model);
  return [
    ...(efforts.length === 0
      ? []
      : [
          {
            ...(model.defaultReasoningEffort ? { defaultValue: model.defaultReasoningEffort } : {}),
            id: copilotEffortOptionId,
            label: "Reasoning",
            type: "select" as const,
            values: efforts.map((value) => ({ label: reasoningEffortLabel(value), value })),
          },
        ]),
    ...(standard === undefined || long === undefined
      ? []
      : [
          {
            defaultValue: longIsFree ? "long_context" : "default",
            id: copilotContextOptionId,
            label: "Context window",
            type: "select" as const,
            values: [
              { label: tokenCount(standard), value: "default" },
              {
                ...(longIsFree ? {} : { description: "Costs more per token" }),
                label: tokenCount(long),
                value: "long_context",
              },
            ],
          },
        ]),
  ];
}

const tokenCount = (tokens: number) =>
  tokens >= 1_000_000
    ? `${Number((tokens / 1_000_000).toFixed(1))}M`
    : `${Math.round(tokens / 1_000)}K`;

export function copilotModelDescriptors(
  models: readonly CopilotModel[],
): readonly HarnessModelDescriptor[] {
  const listed = models.filter(
    ({ id, policy }) =>
      // Copilot lists Fusion's higher levels as models too, but runs them as levels of Auto.
      policy?.state !== "disabled" && !id.startsWith("hydrafusion"),
  );
  return listed.map((model, index) => {
    const { long, standard } = promptBudgets(model);
    const contextWindow = long ?? standard;
    return {
      acceptsImages: model.capabilities.supports?.vision === true || model.id === autoModel,
      ...(contextWindow ? { contextWindow } : {}),
      displayName: model.name.trim() || model.id,
      isDefault: listed.some(({ id }) => id === autoModel) ? model.id === autoModel : index === 0,
      ...(model.capabilities.limits?.max_output_tokens
        ? { maxOutputTokens: model.capabilities.limits.max_output_tokens }
        : {}),
      modelId: ModelIdSchema.parse(model.id),
      options: modelOptions(model),
      providerId: copilotModelProviderId,
    };
  });
}

/** Titles and other small jobs run on Copilot's own choice of a cheap model. */
export const copilotLightModel = (
  models: readonly HarnessModelDescriptor[],
): DelegationModelChoice | undefined =>
  resolveLightModel(models, [
    { modelId: "gpt-5-mini", options: { [copilotEffortOptionId]: "low" } },
    { modelId: autoModel, options: {} },
  ]);

/** Moves a conversation to `selection`, registering the model first when it is the person's own. */
export async function selectCopilotModel(
  session: CopilotSession,
  own: CopilotOwnModels,
  selection: ModelSelection,
  models: readonly CopilotModel[],
): Promise<void> {
  const modelId = nativeCopilotModel(selection);
  await own.register(session.rpc.provider, modelId);
  const { contextTier, reasoningEffort } = copilotInference(selection, models);
  const { status } = await session.rpc.model.switchTo({
    // Without a decision, a conversation too large for the new model stays on the old one.
    compactionDecision: "compact",
    contextTier,
    modelId,
    // Left out, the previous model's effort would stay.
    reasoningEffort: reasoningEffort ?? null,
  });
  if (status !== "applied" && status !== "unchanged")
    throw new OpensteerError({
      code: "harness_error",
      message: "GitHub Copilot did not switch to the chosen model.",
    });
}

const savedModelId = ({ id, provider }: SavedProviders["models"][number]) => `${provider}/${id}`;

/**
 * The person's own models, from the `providers.json` they gave the CLI. They
 * run without a GitHub account. The runtime takes one only once a session has
 * registered it, so a session opens without the model and then switches to it.
 */
export class CopilotOwnModels {
  readonly #client: CopilotClient;
  readonly #registered = new Set<string>();
  readonly #providers = new Set<string>();

  constructor(client: CopilotClient) {
    this.#client = client;
  }

  async #read(): Promise<SavedProviders> {
    try {
      return await this.#client.rpc.providers.config.read();
    } catch {
      // The error can quote the file, which holds API keys, so it is not passed on.
      return { models: [], providers: [] };
    }
  }

  async list(): Promise<readonly CopilotModel[]> {
    return (await this.#read()).models.map((model) => {
      const maxPromptTokens =
        model.maxPromptTokens ?? model.capabilities?.limits?.max_prompt_tokens;
      return {
        capabilities: {
          limits: maxPromptTokens === undefined ? {} : { max_prompt_tokens: maxPromptTokens },
          supports: { vision: model.capabilities?.supports?.vision === true },
        },
        id: savedModelId(model),
        name: model.name?.trim() || savedModelId(model),
      } satisfies CopilotModel;
    });
  }

  async owns(model: string): Promise<boolean> {
    return (
      model.includes("/") &&
      (await this.#read()).models.some((candidate) => savedModelId(candidate) === model)
    );
  }

  /** Makes `model` selectable in the session; the account's own models always are. */
  async register(provider: CopilotSession["rpc"]["provider"], model: string): Promise<void> {
    if (!model.includes("/") || this.#registered.has(model)) return;
    const saved = await this.#read();
    const found = saved.models.find((candidate) => savedModelId(candidate) === model);
    if (!found) return;
    await provider.add({
      models: [found],
      // Copilot refuses a provider the session already has.
      providers: this.#providers.has(found.provider)
        ? []
        : (saved.providers
            .map((entry) => entry.provider)
            .filter(({ name }) => name === found.provider) as NonNullable<
            Parameters<typeof provider.add>[0]["providers"]
          >),
    });
    this.#registered.add(model);
    this.#providers.add(found.provider);
  }
}
