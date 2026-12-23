import { OpensteerError } from "@opensteer/core";
import { providerSecretFile, type HarnessProviderState } from "@opensteer/harness";
import { mkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import type { OpencodeApi } from "./api.js";
import { opencodeIsolatedProfileDetail } from "./configuration.js";
import type { ModelInfo, ModelRef } from "./protocol.js";
import { opencodeProviderId, opencodeSources } from "./sources.js";

const opencodeAuthFileMaxBytes = 256 * 1024;
const OpencodeAuthDocumentSchema = z.record(
  z.string().min(1).max(255),
  z.looseObject({ key: z.string().max(8_192).optional(), type: z.string().max(64) }),
);

function opencodeProfileHome(providerState: HarnessProviderState): string {
  if (providerState.kind === "ambient")
    return join(providerState.profileDirectory ?? providerState.store.directory, "opencode");
  const home = providerState.kind === "isolated" ? providerState.providerHomeDirectory : undefined;
  if (!home)
    throw new OpensteerError({ code: "bad_request", message: opencodeIsolatedProfileDetail });
  return resolve(home);
}

/** `$XDG_DATA_HOME` holds the profile's OpenCode database. */
export function opencodeDataHome(providerState: HarnessProviderState): string {
  return join(opencodeProfileHome(providerState), "data");
}

export function opencodeCacheHome(providerState: HarnessProviderState): string {
  return join(opencodeProfileHome(providerState), "cache");
}

export function opencodeStateHome(providerState: HarnessProviderState): string {
  return join(opencodeProfileHome(providerState), "state");
}

/** Shared `$XDG_CONFIG_HOME` for the profile's shared OpenCode server. */
export function opencodeProfileConfigHome(providerState: HarnessProviderState): string {
  return join(opencodeProfileHome(providerState), "config");
}

/** Inspection reads the account, not a Thread, so its configuration is the account's. */
export function opencodeInspectionConfigHome(providerState: HarnessProviderState): string {
  return join(opencodeProfileHome(providerState), "inspect-config");
}

const fileOptions = {
  description: "OpenCode credential file",
  maximumBytes: opencodeAuthFileMaxBytes,
};

export function opencodeAuthFile(providerState: HarnessProviderState) {
  return providerSecretFile(providerState, "credentials.json", fileOptions);
}

function legacyAuthFile(providerState: HarnessProviderState) {
  return providerSecretFile(providerState, join("data", "opencode", "auth.json"), fileOptions);
}

type OpencodeAuthDocument = z.infer<typeof OpencodeAuthDocumentSchema>;
const managedProviders = new Set(
  opencodeSources
    .filter((source) => source.stateKinds.includes("isolated"))
    .map((source) => opencodeProviderId(source.sourceId)),
);

function parseDocument(stored: string): OpencodeAuthDocument {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stored) as unknown;
  } catch {
    throw new OpensteerError({
      code: "harness_error",
      message: "The stored OpenCode credential file could not be read",
    });
  }
  const document = OpencodeAuthDocumentSchema.safeParse(parsed);
  if (!document.success) {
    throw new OpensteerError({
      code: "harness_error",
      message: "The stored OpenCode credential file is not an OpenCode auth document",
    });
  }
  return document.data;
}

const documentAccess = new Map<string, Promise<unknown>>();

async function accessDocument<T>(
  state: HarnessProviderState,
  operation: (
    document: OpencodeAuthDocument,
    file: ReturnType<typeof opencodeAuthFile>,
  ) => Promise<T> | T,
): Promise<T> {
  const file = opencodeAuthFile(state);
  const previous = documentAccess.get(file.path) ?? Promise.resolve();
  const current = previous
    .catch(() => undefined)
    .then(async () => {
      const legacyFile = legacyAuthFile(state);
      const stored = await file.read();
      if (stored !== undefined) {
        const document = parseDocument(stored);
        await legacyFile.remove();
        return operation(document, file);
      }
      const legacy = await legacyFile.read();
      const document =
        legacy === undefined
          ? {}
          : Object.fromEntries(
              Object.entries(parseDocument(legacy)).filter(
                ([providerId, entry]) =>
                  managedProviders.has(providerId) && entry.type === "api" && entry.key,
              ),
            );
      if (legacy !== undefined) await file.write(JSON.stringify(document));
      await legacyFile.remove();
      return operation(document, file);
    });
  documentAccess.set(file.path, current);
  try {
    return await current;
  } finally {
    if (documentAccess.get(file.path) === current) documentAccess.delete(file.path);
  }
}

export function migrateOpencodeAuthFile(state: HarnessProviderState): Promise<void> {
  if (state.kind === "ambient") return Promise.resolve();
  return accessDocument(state, () => undefined);
}

export function readOpencodeAuthKey(
  state: HarnessProviderState,
  providerId: string,
): Promise<string | undefined> {
  return accessDocument(state, (document) => document[providerId]?.key || undefined);
}

export function writeOpencodeAuthEntry(
  state: HarnessProviderState,
  providerId: string,
  key: string,
): Promise<void> {
  return accessDocument(state, async (document, file) => {
    await mkdir(dirname(file.path), { mode: 0o700, recursive: true });
    await file.write(JSON.stringify({ ...document, [providerId]: { key, type: "api" } }));
  });
}

export function removeOpencodeAuthEntry(
  state: HarnessProviderState,
  providerId: string,
): Promise<void> {
  return accessDocument(state, async (document, file) => {
    if (document[providerId] === undefined) return;
    delete document[providerId];
    // Keep an empty document so a later inspection cannot re-import a signed-out key.
    await file.write(JSON.stringify(document));
  });
}

export function removeOpencodeProfileCredentials(state: HarnessProviderState): Promise<void> {
  return accessDocument(state, async (_document, file) => {
    await legacyAuthFile(state).remove();
    await file.remove();
  });
}

const syncs = new Map<string, Promise<void>>();

export async function syncCredentials(
  api: OpencodeApi,
  state: HarnessProviderState,
  onSecret: (secret: string) => void,
): Promise<void> {
  if (state.kind === "ambient") {
    // The person's own sign-in is only read, so that none of it reaches a log or a message.
    for (const { value } of await api.credentials())
      for (const secret of Object.values(value))
        if (typeof secret === "string" && secret !== value.type) onSecret(secret);
    return;
  }
  const home = opencodeDataHome(state);
  const previous = syncs.get(home) ?? Promise.resolve();
  const current = previous
    .catch(() => undefined)
    .then(async () => {
      const document = await accessDocument(state, (stored) => stored);
      const credentials = await api.credentials();
      for (const row of credentials) {
        if (row.value.key) onSecret(row.value.key);
        // The isolated profile can only use the API-key integrations Opensteer manages.
        if (!managedProviders.has(row.integrationID)) await api.deleteCredential(row.id);
      }
      for (const integrationID of managedProviders) {
        const key = document[integrationID]?.key;
        const rows = credentials.filter((row) => row.integrationID === integrationID);
        if (!key) {
          for (const row of rows) await api.deleteCredential(row.id);
          continue;
        }
        onSecret(key);
        const matches = (row: (typeof rows)[number]) =>
          row.value.type === "key" && row.value.key === key;
        const selected =
          rows.find((row) => row.active && matches(row)) ??
          rows.find(matches) ??
          (await api.createCredential(integrationID, key));
        for (const row of rows) {
          if (row.id !== selected.id) await api.deleteCredential(row.id);
        }
        if (!selected.active) await api.activateCredential(selected.id);
      }
    });
  syncs.set(home, current);
  try {
    await current;
  } finally {
    if (syncs.get(home) === current) syncs.delete(home);
  }
}

export function validateOpencodeModelVariant(
  model: ModelRef,
  info: ModelInfo | undefined,
  onDropped?: (detail: {
    readonly model: string;
    readonly variant: string;
    readonly advertised: readonly string[];
  }) => void,
): ModelRef {
  if (model.variant === undefined || info?.variants === undefined) return model;
  const advertised = info.variants.map((variant) => variant.id);
  if (advertised.includes(model.variant)) return model;
  onDropped?.({
    model: `${model.providerID}/${model.id}`,
    variant: model.variant,
    advertised,
  });
  return { providerID: model.providerID, id: model.id };
}

export async function waitForCatalog(
  api: OpencodeApi,
  model: ModelRef,
  signal: AbortSignal,
): Promise<ModelInfo> {
  const deadline = AbortSignal.timeout(15_000);
  const cancellation = AbortSignal.any([deadline, signal]);
  const bounded = api.withSignal(cancellation);
  try {
    while (true) {
      const models = await bounded.models();
      const matched = models.find(
        (item) =>
          item.providerID === model.providerID && item.id === model.id && item.enabled !== false,
      );
      if (matched) return matched;
      await delay(250, undefined, { signal: cancellation });
    }
  } catch (cause) {
    if (!deadline.aborted || signal.aborted) throw cause;
    throw new OpensteerError({
      code: "harness_error",
      message: `OpenCode model ${model.providerID}/${model.id} is missing from the catalog`,
      cause,
    });
  }
}
