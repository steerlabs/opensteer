import { useState, useSyncExternalStore } from "react";
import type { AllowedModels } from "@opensteer/core";
import type { HostClient } from "../host/client.js";

const label = ({ providerId, modelId }: AllowedModels[number]) =>
  modelId ? `${providerId} / ${modelId}` : `${providerId} · All models`;

/** One draft shared by the web and native settings screens. Changes apply together on Save. */
export function useModelAccess(client: HostClient | null) {
  const readLimits = () => client?.getSnapshot().executionPreferences.allowedModels;
  const readEnvironments = () => client?.getSnapshot().environments;
  const subscribe = client?.subscribe ?? (() => () => {});
  const allowed = useSyncExternalStore(subscribe, readLimits, readLimits);
  const environments = useSyncExternalStore(subscribe, readEnvironments, readEnvironments);
  const [draft, setDraft] = useState<AllowedModels | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const entries = draft ?? allowed ?? [];
  const options = new Map<string, AllowedModels[number]>();
  for (const env of environments ?? [])
    for (const catalog of env.harnessCatalogs)
      for (const { providerId, modelId } of catalog.models) {
        if (entries.some((e) => e.providerId === providerId && !e.modelId)) continue;
        options.set(label({ providerId }), { providerId });
        if (!entries.some((e) => e.providerId === providerId && e.modelId === modelId))
          options.set(label({ providerId, modelId }), { providerId, modelId });
      }
  if (!client?.modelAccessAvailable?.() || (!options.size && !entries.length && !allowed))
    return null;
  const save = async (next: AllowedModels | null) => {
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      await client.rememberExecution({ allowedModels: next });
      setDraft(null);
    } catch {
      setError("Couldn’t save model access. Try again.");
    } finally {
      setSaving(false);
    }
  };
  return {
    title: draft
      ? "Allow only these models"
      : allowed
        ? "Selected providers and models"
        : "All providers and models",
    note: draft
      ? "A provider includes its future models. Other providers and models will be unavailable."
      : "Applies to models Opensteer starts, including background work and fallbacks. Apps running on a computer can still use other services.",
    editing: draft !== null,
    saving,
    error,
    editLabel: allowed ? "Edit" : "Choose",
    edit: () => {
      setDraft(entries);
      setError(null);
    },
    cancel: () => {
      setDraft(null);
      setError(null);
    },
    save: () => void save(entries),
    reset: allowed ? () => void save(null) : null,
    entries: entries.map((entry) => ({
      label: label(entry),
      remove: () => setDraft(entries.filter((e) => e !== entry)),
    })),
    choices: [...options.keys()].sort().map((value) => ({ value, label: value })),
    add: (value: string) => {
      const entry = options.get(value);
      if (entry)
        setDraft([
          ...entries.filter(
            (e) => entry.modelId !== undefined || entry.providerId !== e.providerId,
          ),
          entry,
        ]);
    },
  };
}
export type ModelAccessSettingsView = ReturnType<typeof useModelAccess>;
