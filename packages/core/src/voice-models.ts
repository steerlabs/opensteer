import { catalogDefaultModel, type SelectionCatalog } from "./model-candidates.js";
import type { ModelSelection } from "./models.js";
import { selectionForModelEffort } from "./model-effort.js";

/** What opens a call in its Thread; it stands for the call and carries nothing to answer. */
export const voiceCallSeed = "Voice call";

/** A ready driver advertises audio separately from its model inventory.
 * Older computers only offered Codex realtime, with a subscription. */
export function voiceAccountReady(
  catalog: {
    readonly driverKind: string;
    readonly status: string;
    readonly models: readonly { unavailableReason?: string | undefined }[];
    readonly connections: readonly { status: string; authKind?: string | undefined }[];
  },
  driver: { readonly readiness: string; readonly voiceCalls?: boolean | undefined } | undefined,
): boolean {
  if (!driver || driver.readiness === "unavailable" || catalog.status !== "ready") return false;
  const codex = catalog.driverKind === "codex";
  if (!(driver.voiceCalls ?? codex) || !catalog.models.some((model) => !model.unavailableReason))
    return false;
  return (
    !codex ||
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
