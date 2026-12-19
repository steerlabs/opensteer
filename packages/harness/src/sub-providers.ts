import { normalizeSubProviders } from "./catalog-normalizer.js";
import type { HarnessModelDescriptor, HarnessSubProvider } from "./types.js";

const labLabels: Readonly<Record<string, string>> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  google: "Google",
  xai: "xAI",
  deepseek: "DeepSeek",
  meta: "Meta",
  mistral: "Mistral",
  cursor: "Cursor",
  moonshot: "Moonshot",
  moonshotai: "Moonshot",
  minimax: "MiniMax",
  qwen: "Qwen",
  zai: "Z.ai",
  groq: "Groq",
  cohere: "Cohere",
  perplexity: "Perplexity",
  amazon: "Amazon",
  nvidia: "NVIDIA",
  opencode: "OpenCode",
  openrouter: "OpenRouter",
};

const labOrder = [
  "anthropic",
  "openai",
  "google",
  "xai",
  "deepseek",
  "meta",
  "mistral",
  "cursor",
  "moonshot",
  "minimax",
  "qwen",
  "zai",
];

function formatLabLabel(id: string): string {
  const known = labLabels[id.toLowerCase()];
  if (known) return known;
  return id
    .split(/[-_]+/u)
    .filter(Boolean)
    .map((part) => `${part[0]?.toUpperCase() ?? ""}${part.slice(1)}`)
    .join(" ");
}

function labRank(id: string): number {
  const index = labOrder.indexOf(id.toLowerCase());
  return index === -1 ? labOrder.length : index;
}

function inferModelLab(model: HarnessModelDescriptor): string {
  const provider = model.providerId.toLowerCase();
  if (
    provider !== "openrouter" &&
    provider !== "vercel" &&
    provider !== "vercel-ai-gateway" &&
    provider !== "opencode" &&
    provider !== "opencode-go" &&
    provider !== "github-copilot" &&
    provider !== "cursor" &&
    provider !== "fx" &&
    provider !== "acp"
  ) {
    return provider;
  }
  const slug = (model.nativeModelId ?? model.modelId).toLowerCase();
  const slashIndex = slug.indexOf("/");
  if (slashIndex > 0) {
    const prefix = slug.slice(0, slashIndex).trim();
    if (/^[a-z0-9][a-z0-9._-]{0,48}$/u.test(prefix)) return prefix;
  }
  if (slug.startsWith("claude")) return "anthropic";
  if (slug.startsWith("gpt") || /^o[1-9](?:-|$)/u.test(slug) || slug.startsWith("codex"))
    return "openai";
  if (slug.startsWith("gemini")) return "google";
  if (slug.startsWith("grok")) return "xai";
  if (slug.startsWith("deepseek")) return "deepseek";
  if (slug.startsWith("llama") || slug.startsWith("muse")) return "meta";
  if (slug.startsWith("mistral") || slug.startsWith("codestral")) return "mistral";
  if (slug.startsWith("kimi")) return "moonshot";
  if (slug.startsWith("minimax")) return "minimax";
  if (slug.startsWith("qwen")) return "qwen";
  if (slug.startsWith("glm")) return "zai";
  return provider;
}

/**
 * Groups multi-lab catalogs (e.g. Cursor, OpenRouter, Vercel AI Gateway,
 * OpenCode Zen, GitHub Copilot) into collapsible sub-providers by underlying
 * lab when 2 or more distinct labs are present. Single-lab catalogs are left
 * ungrouped so simple providers stay clean and flat.
 */
export function attachLabSubProviders(models: readonly HarnessModelDescriptor[]): {
  readonly models: readonly HarnessModelDescriptor[];
  readonly subProviders: readonly HarnessSubProvider[];
} {
  if (models.length === 0) return { models, subProviders: [] };
  const labs = models.map((model) => model.subProviderId ?? inferModelLab(model));
  const uniqueLabs = [...new Set(labs)];
  if (uniqueLabs.length < 2) return { models, subProviders: [] };
  uniqueLabs.sort((left, right) => {
    const rankDiff = labRank(left) - labRank(right);
    if (rankDiff !== 0) return rankDiff;
    return formatLabLabel(left).localeCompare(formatLabLabel(right));
  });
  return normalizeSubProviders(
    models.map((model, index) =>
      model.subProviderId ? model : { ...model, subProviderId: labs[index]! },
    ),
    uniqueLabs.map((id) => ({ id, label: formatLabLabel(id) })),
  );
}
