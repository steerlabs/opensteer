import { useState, useSyncExternalStore } from "react";
import { harnessDriverLabel, ModelDefaultSchema, type ModelDefault } from "@opensteer/core";
import { clientIssue, presentClientIssue } from "../feedback/client-issue.js";
import type { HarnessSummary, HostClient } from "../host/client.js";
import { mutationIdempotencyKey } from "../host/rpc-result.js";

/** One setting on its way to the Home, and why the last one did not get there. */
function useSetting() {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = (send: () => Promise<unknown>, done?: () => void) => {
    if (saving) return;
    setSaving(true);
    setError(null);
    void send()
      .then(done)
      .catch((cause: unknown) => {
        const issue = clientIssue(cause, { operation: "action", label: "save this setting" });
        setError(issue ? presentClientIssue(issue).title : null);
      })
      .finally(() => setSaving(false));
  };
  return { error, save, saving };
}

const keyOf = ({ driverKind, modelSelection }: ModelDefault) =>
  `${driverKind}/${modelSelection.providerId}/${modelSelection.modelId}`;

/** The model new tasks start on, among the models any account can run. */
export function useDefaultModel(client: HostClient | null) {
  const subscribe = client?.subscribe ?? (() => () => {});
  const read = () => client?.getSnapshot().executionPreferences.defaultModel;
  const readEnvironments = () => client?.getSnapshot().environments;
  const current = useSyncExternalStore(subscribe, read, read);
  const environments = useSyncExternalStore(subscribe, readEnvironments, readEnvironments);
  const { error, save, saving } = useSetting();
  const models = new Map<string, { readonly label: string; readonly model: ModelDefault }>();
  const add = (model: ModelDefault, name: string) => {
    const label = `${name} · ${harnessDriverLabel(model.driverKind)}`;
    if (!models.has(keyOf(model))) models.set(keyOf(model), { label, model });
  };
  for (const { harnessCatalogs } of environments ?? [])
    for (const { driverKind, models: listed } of harnessCatalogs)
      for (const { displayName, isLegacy, modelId, providerId, unavailableReason } of listed)
        if (!unavailableReason && !isLegacy)
          add(
            ModelDefaultSchema.parse({
              driverKind,
              modelSelection: { modelId, options: {}, providerId },
            }),
            displayName,
          );
  // A model no computer lists now stays the choice until the person changes it.
  if (current) add(current, current.modelSelection.modelId);
  if (!client?.getSnapshot().messageExecutionAvailable || models.size === 0) return null;
  return {
    title: "Model for new tasks",
    note: "Used where an account has it. A task can still use another model.",
    choices: [
      { label: "Last used", value: "" },
      ...[...models].map(([value, { label }]) => ({ label, value })),
    ],
    value: current ? keyOf(current) : "",
    saving,
    error,
    choose: (value: string) => {
      const defaultModel = models.get(value)?.model ?? null;
      save(() => client.rememberExecution({ defaultModel }));
    },
  };
}
export type DefaultModelSetting = NonNullable<ReturnType<typeof useDefaultModel>>;

/** The model ids a person adds to an account, as one line of text. */
export function useExtraModels(
  client: HostClient,
  account: Pick<HarnessSummary, "environmentId" | "extraModelIds" | "id">,
) {
  const saved = (account.extraModelIds ?? []).join(", ");
  const [draft, setDraft] = useState<string | null>(null);
  const { error, save, saving } = useSetting();
  const value = draft ?? saved;
  const modelIds = [...new Set(value.split(/[\s,]+/u).filter(Boolean))];
  return {
    title: "Other model IDs",
    note: "Models this account can run that aren’t listed, separated by commas.",
    value,
    change: setDraft,
    changed: modelIds.join(", ") !== saved,
    saving,
    error,
    save: (done?: () => void) =>
      save(
        () =>
          client.dispatch({
            environmentId: account.environmentId,
            harnessInstanceId: account.id,
            idempotencyKey: mutationIdempotencyKey(`harness-extra-models:${account.id}`),
            modelIds,
            type: "harness.extraModels.set",
          }),
        done,
      ),
  };
}
