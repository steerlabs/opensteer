import { catalogDefaultModel, type SelectionCatalog } from "./model-candidates.js";
import type { ModelSelection } from "./models.js";
import { selectionForModelEffort } from "./model-effort.js";

/** What opens a call in its Thread; it stands for the call and carries nothing to answer. */
export const voiceCallSeed = "Voice call";

type VoiceDriver = {
  readonly driverKind: string;
  readonly readiness: string;
  readonly voiceCalls?: boolean | undefined;
};

/** Before drivers advertised audio explicitly, only Codex supported calls. */
export function driverSupportsVoice(driver: VoiceDriver): boolean {
  return driver.readiness !== "unavailable" && (driver.voiceCalls ?? driver.driverKind === "codex");
}

export function voiceAccountReady(
  catalog: {
    readonly driverKind: string;
    readonly status: string;
    readonly models: readonly { unavailableReason?: string | undefined }[];
    readonly connections: readonly { status: string; authKind?: string | undefined }[];
  },
  driver: VoiceDriver | undefined,
): boolean {
  if (
    !driver ||
    driver.driverKind !== catalog.driverKind ||
    !driverSupportsVoice(driver) ||
    catalog.status !== "ready" ||
    !catalog.models.some((model) => !model.unavailableReason)
  )
    return false;
  return (
    catalog.driverKind !== "codex" ||
    catalog.connections.some(
      (connection) => connection.status === "connected" && connection.authKind === "subscription",
    )
  );
}

/** Speech waits on the work, so the Voice Thread starts on a quick model, at speed. */
export function voiceModelSelection(catalog: SelectionCatalog | null): ModelSelection | null {
  if (catalog?.status !== "ready") return null;
  const model =
    catalog.models.find(
      ({ modelId, providerId, unavailableReason }) =>
        !unavailableReason && providerId === "openai" && modelId === "gpt-6.1-terra",
    ) ??
    catalogDefaultModel(catalog) ??
    catalog.models.find((model) => !model.unavailableReason);
  if (!model) return null;
  const selection = selectionForModelEffort(model, "low");
  const speed = model.options.find(({ id, type }) => id === "speed" && type === "select");
  const fast =
    speed?.type === "select"
      ? speed.values.find(({ value }) => value === "priority" || value === "fast")?.value
      : undefined;
  return fast ? { ...selection, options: { ...selection.options, speed: fast } } : selection;
}
