import { z } from "zod";
import { HarnessIdSchema, ModelSelectionSchema } from "./models.js";
import { HarnessInstanceIdSchema } from "./ids.js";
import { harnessKinds } from "./harness-catalog.js";
import { ModelEffortSchema, type ModelEffort } from "./model-effort.js";

const EngineSchema = HarnessIdSchema.refine(
  (value) => harnessKinds.some((kind) => kind === value),
  "Unknown engine",
);
/**
 * One entry in settings.json: no model means that account's own small model. No effort keeps
 * the engine's default for a named model, or the small model's own effort.
 */
export const BackgroundModelChoiceSchema = z.strictObject({
  engine: EngineSchema,
  model: ModelSelectionSchema.shape.modelId.optional(),
  account: HarnessInstanceIdSchema.optional(),
  effort: ModelEffortSchema.optional(),
});
export type BackgroundModelChoice = z.infer<typeof BackgroundModelChoiceSchema>;
const choices = z.array(BackgroundModelChoiceSchema).max(16).optional();
/** `settings.json` in Agent home. Agents edit it; the hosting Runner reports it to the Host. */
export const AgentHomeSettingsSchema = z.strictObject({
  backgroundModels: z
    .strictObject({
      naming: choices,
      /** Retired: what ran memory passes. Files that still have them stay valid. */
      light: z.unknown().optional(),
      deep: z.unknown().optional(),
      excludedAccounts: z.array(HarnessInstanceIdSchema).max(256).optional(),
    })
    .optional(),
  /** Optional custom style/format instructions appended to the task-naming prompt. */
  taskTitleInstructions: z.string().trim().max(2_000).optional(),
});
export type AgentHomeSettings = z.infer<typeof AgentHomeSettingsSchema>;

export function taskTitleInstructionsFrom(settings: AgentHomeSettings): string | undefined {
  const trimmed = settings.taskTitleInstructions?.trim();
  return trimmed ? trimmed : undefined;
}

export const agentHomeSettingsFileName = "settings.json";
export const AutomaticModelRankSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("model"),
    driverKind: HarnessIdSchema,
    providerId: ModelSelectionSchema.shape.providerId,
    modelId: ModelSelectionSchema.shape.modelId,
    effort: ModelEffortSchema,
  }),
  // The account's own small model: no id here to go out of date.
  z.strictObject({
    kind: z.literal("catalog-light"),
    driverKind: HarnessIdSchema,
    effort: ModelEffortSchema,
  }),
]);
export type AutomaticModelRank = z.infer<typeof AutomaticModelRankSchema>;

const fixed = (
  driverKind: string,
  providerId: string,
  modelIds: readonly string[],
  effort: ModelEffort,
): AutomaticModelRank[] =>
  modelIds.map((modelId) =>
    AutomaticModelRankSchema.parse({ kind: "model", driverKind, providerId, modelId, effort }),
  );
/** The recommended order for background text, which always follows a person's own list. */
export const automaticModelDefaults: readonly AutomaticModelRank[] = [
  ...fixed(
    "claude",
    "anthropic",
    ["claude-haiku-5-5", "claude-haiku-4-5", "claude-haiku-4-5-20251001"],
    "low",
  ),
  ...fixed("codex", "openai", ["gpt-6-luna", "gpt-5.6-luna"], "low"),
  ...fixed("cursor", "xai", ["composer-2.5", "composer-2"], "low"),
  { kind: "catalog-light", driverKind: HarnessIdSchema.parse("opencode"), effort: "low" },
  { kind: "catalog-light", driverKind: HarnessIdSchema.parse("pi"), effort: "low" },
];
/** Catalog owners use the same fixed ranking as background resolution. */
export function backgroundLightModels(driverKind: string) {
  return automaticModelDefaults.flatMap((entry) =>
    entry.kind === "model" && entry.driverKind === driverKind
      ? [{ modelId: entry.modelId, options: { effort: entry.effort } }]
      : [],
  );
}
const opencodeSmallModelFamilies = ["gemini-flash", "gpt-nano", "claude-haiku"];
export function opencodeLightModelFamilies(providerId: string): readonly string[] {
  return providerId.startsWith("opencode") ? ["gpt-nano"] : opencodeSmallModelFamilies;
}

export type ModelWant = BackgroundModelChoice | AutomaticModelRank;
/**
 * The person's list first, then the recommended order, so no list can strand a
 * job. The resolver drops a recommended entry that repeats one already chosen.
 */
export function backgroundModelWants(settings: AgentHomeSettings): readonly ModelWant[] {
  return [...(settings.backgroundModels?.naming ?? []), ...automaticModelDefaults];
}
export function excludedBackgroundAccounts(settings: AgentHomeSettings) {
  return settings.backgroundModels?.excludedAccounts ?? [];
}
