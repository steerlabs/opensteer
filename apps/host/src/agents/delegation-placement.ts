import {
  OpensteerError,
  HarnessInstanceIdSchema,
  sameAccountOwner,
  type DelegationModelChoice,
  type EnvironmentId,
  type HarnessId,
  type HarnessInstanceId,
  type ModelAccess,
  type ModelSelection,
  type Thread,
} from "@opensteer/core";
import type {
  AccountModelAccess,
  HarnessInstanceRecord,
  OpensteerStore,
} from "@opensteer/database";
import { isRetryableHarnessCatalogStatus } from "@opensteer/harness";
import type { AiAccountModel, AiAccountStatus } from "@opensteer/agent-tools/outputs";
import type { AiAccountListInput } from "@opensteer/agent-tools/tools";
import {
  accountWideLimitActive,
  usageWindowAppliesToModel,
  usageWindowHasReset,
  usageWindowIsAccountWide,
  type HarnessInstanceCatalog,
  type HarnessModelDescriptor,
} from "@opensteer/protocol";
import { createHash } from "node:crypto";
import { z } from "zod";
import {
  matchModelSelection,
  modelOptionUnavailableMessage,
  storedModelSelection,
  type ModelSelectionMatch,
} from "./model-selection.js";

export interface DelegationPlacement {
  readonly harnessInstanceId: HarnessInstanceId;
  /** Present on an automatic choice, whose account must not change before it binds. */
  readonly harnessRevision?: number;
  readonly modelSelection: ModelSelection;
}

export interface DelegationPlacementRequest {
  readonly environment: { readonly id: EnvironmentId; readonly name: string };
  /** A reused Thread keeps the engine and model its own work runs on. */
  readonly existingThread: Thread | null;
  readonly harnessInstanceId?: HarnessInstanceId | undefined;
  readonly model?: DelegationModelChoice | undefined;
  /** The Thread, or a Trigger's anchor Thread, the work is delegated from. */
  readonly parent?: Thread;
}

type PlacementStore = Pick<
  OpensteerStore,
  | "accountOwnerRefusal"
  | "companyModelRefusal"
  | "getModelAccess"
  | "getHarnessCatalog"
  | "getHarnessInstance"
  | "listHarnessInstances"
>;

/** Enough of a catalog to choose from, without handing an agent thousands of names. */
const offeredModelsShown = 40;

/**
 * Where delegated work runs.
 *
 * New work carries the delegating Thread's engine and model unless the caller
 * names an engine profile or a model. A named choice is admitted exactly as a
 * person's own choice is, against the live catalog of the account that will
 * run it, and a refusal lists what that account offers. Nothing is switched
 * silently. An account that lists the model comes before one that does not;
 * an id no account lists is still passed to the engine, which decides.
 *
 * Without a named engine profile, the delegating Thread's engine and source
 * are a requirement: an account of the same engine on another source is
 * billed by somebody else and signs in as somebody else. Among the accounts
 * that qualify, the delegating Thread's own comes first — work continues where
 * it began — then the one the pair answers with when nobody names an account.
 * Only a tie neither settles asks the caller to choose one by id, so creation
 * order never becomes hidden product policy.
 *
 * Whatever is named, the account has the owner of the delegating Thread's own: work of a chat on
 * the person's account never goes to the company's unasked, nor the other way round.
 *
 * Agents, Triggers and watches share this rule: the answer does not depend on
 * which caller asked.
 */
export async function delegationPlacement(
  store: PlacementStore,
  request: DelegationPlacementRequest,
): Promise<DelegationPlacement> {
  const { environment, existingThread, parent } = request;
  // Work that goes on with what a task already has reads nothing without a company.
  const carriedOn = async ({
    harnessInstanceId,
    modelSelection,
  }: Pick<Thread, "harnessInstanceId" | "modelSelection">) => {
    const refusal = await store.companyModelRefusal(harnessInstanceId, modelSelection);
    if (refusal) throw badRequest(refusal);
    return { harnessInstanceId, modelSelection };
  };
  const named = existingThread?.harnessInstanceId ?? request.harnessInstanceId;
  const refusal =
    parent && named && (await store.accountOwnerRefusal(parent.harnessInstanceId, named));
  if (refusal) throw badRequest(refusal);
  if (existingThread) return carriedOn(existingThread);
  if (!parent) {
    if (!request.harnessInstanceId || !request.model)
      throw badRequest("Choose an engine and model for independent work");
    const harness = await store.getHarnessInstance(request.harnessInstanceId);
    if (!harness?.enabled || harness.environmentId !== environment.id)
      throw badRequest("Selected AI account is disabled or unavailable");
    const wanted: Wanted = {
      access: await store.getModelAccess(),
      choice: "new",
      selection: request.model,
    };
    const catalog = await store.getHarnessCatalog(environment.id, harness.id);
    const match = runnableMatch(catalog, wanted, harness);
    if (!match) throw placementFailure(environment, wanted, harness, catalog);
    return placement(harness, match);
  }
  if (
    request.harnessInstanceId === undefined &&
    request.model === undefined &&
    environment.id === parent.environmentId
  )
    return carriedOn(parent);
  const parentHarness = await store.getHarnessInstance(parent.harnessInstanceId);
  if (!parentHarness) throw badRequest("This task's AI account no longer exists");
  // A named model is admitted as the caller wrote it. The delegating Thread's
  // own selection may carry options its engine has since stopped listing.
  const wanted: Wanted = {
    access: await store.getModelAccess(),
    ...(request.model
      ? { choice: "new", selection: { ...request.model } }
      : { choice: "saved", selection: parent.modelSelection }),
  };
  const enabled = (await store.listHarnessInstances({ environmentIds: [environment.id] })).filter(
    (candidate) => candidate.enabled && sameAccountOwner(candidate, parentHarness),
  );
  const candidates = request.harnessInstanceId
    ? enabled.filter((candidate) => candidate.id === request.harnessInstanceId)
    : enabled.filter(
        (candidate) =>
          candidate.driverKind === parentHarness.driverKind &&
          candidate.sourceId === parentHarness.sourceId,
      );
  if (candidates.length === 0) {
    throw badRequest(
      request.harnessInstanceId
        ? `${request.harnessInstanceId} is not an enabled AI account on ${environment.name}. Choose another eligible account or ask the person to enable one.`
        : `${environment.name} has no enabled ${parentHarness.driverKind} AI account on ${parentHarness.sourceId}. Choose another eligible account or ask the person to enable one.`,
    );
  }
  const inspected = await Promise.all(
    candidates.map(async (harness) => ({
      catalog: await store.getHarnessCatalog(environment.id, harness.id),
      harness,
    })),
  );
  const matching = inspected.flatMap(({ catalog, harness }) => {
    const match = runnableMatch(catalog, wanted, harness);
    return match ? [{ catalog, harness, match }] : [];
  });
  if (request.harnessInstanceId) {
    const named = inspected[0]!;
    const admitted = matching[0];
    if (!admitted) throw placementFailure(environment, wanted, named.harness, named.catalog);
    return placement(admitted.harness, admitted.match);
  }
  // A person can explicitly retry a refused account. An automatic choice
  // must not treat its still-ready local catalog as proof of sign-in.
  const eligible = matching.filter(({ harness }) => !harness.reportedSignedOut);
  if (!eligible.length && matching.length)
    throw badRequest(
      `Sign in to an account that offers ${modelName(wanted)} on ${environment.name}, or name the account with aiAccountId to retry.`,
    );
  // This source names an arbitrary endpoint, so another account with the same
  // source/model does not establish the same destination or data boundary.
  if (
    parentHarness.sourceId === "openai-compatible" &&
    !eligible.some(({ harness }) => harness.id === parentHarness.id)
  ) {
    const choices = inspected.map(({ harness }) => `${harness.name} (${harness.id})`).join(", ");
    throw badRequest(
      `Choose the model server account on ${environment.name} explicitly with aiAccountId: ${choices}.`,
    );
  }
  const listed = eligible.filter(({ match }) => match.kind === "offered");
  const candidatePool = listed.length > 0 ? listed : eligible;
  const nonLimited = candidatePool.filter(
    ({ catalog, match }) => !catalogUsageLimited(catalog, match.selection),
  );
  const pool = nonLimited.length > 0 ? nonLimited : candidatePool;
  const preferred =
    pool.find(({ harness }) => harness.id === parentHarness.id) ??
    pool.find(({ harness }) => harness.isDefault);
  if (preferred) return placement(preferred.harness, preferred.match);
  if (pool.length === 1) return placement(pool[0]!.harness, pool[0]!.match);
  if (pool.length > 1) {
    const choices = pool.map(({ harness }) => `${harness.name} (${harness.id})`).join(", ");
    throw badRequest(
      `${environment.name} has multiple ${parentHarness.driverKind} AI accounts that offer ${modelName(wanted)}: ${choices}. Retry with aiAccountId.`,
    );
  }
  if (inspected.length === 1) {
    const candidate = inspected[0]!;
    throw placementFailure(environment, wanted, candidate.harness, candidate.catalog);
  }
  const offered = inspected
    .map(
      ({ catalog, harness }) => `${harness.name}: ${catalogDescription(catalog, wanted, harness)}`,
    )
    .join("; ");
  throw badRequest(
    `${environment.name} has no ready ${parentHarness.driverKind} AI account that offers ${modelName(wanted)}; it offers ${offered}`,
  );
}

/**
 * The AI accounts an agent may name for new delegated work, each with the
 * models its latest catalog offers. Each account shows a bounded share and one
 * listing a bounded total, and says how many more it has, so the largest
 * reply fits the agent's tool budget.
 */
type DelegationEngine = Pick<
  HarnessInstanceRecord,
  | "driverKind"
  | "enabled"
  | "environmentId"
  | "id"
  | "name"
  | "runtimeRevision"
  | "reportedSignedOut"
>;
type EngineCatalogStore = Pick<OpensteerStore, "listHarnessCatalogs">;
interface EngineDiscovery {
  readonly input: Pick<AiAccountListInput, "query" | "aiAccountId" | "cursor">;
  readonly connected: (id: EnvironmentId) => boolean;
  readonly canRun: (id: EnvironmentId, driverKind: HarnessId) => boolean;
}
export interface DiscoveredEngine {
  readonly id: HarnessInstanceId;
  readonly environmentId: EnvironmentId;
  readonly driverKind: HarnessId;
  readonly enabled: boolean;
  readonly name: string;
  readonly status: AiAccountStatus;
  readonly detail?: string;
  readonly lightModel?: DelegationModelChoice;
  readonly models: readonly AiAccountModel[];
  readonly modelsOmitted: number;
  readonly modelsNextCursor?: string;
}
// Reserve the rest of the durable tool-event ceiling for account metadata.
const discoveryModelBytes = 256 * 1_024;

export async function delegationEngines(
  store: EngineCatalogStore,
  harnesses: readonly DelegationEngine[],
  discovery: EngineDiscovery,
): Promise<DiscoveredEngine[]> {
  const catalogs = await store.listHarnessCatalogs(
    [...new Set(harnesses.map(({ environmentId }) => environmentId))],
    harnesses.map(({ id }) => id),
  );
  const query = [
    ...new Set(discovery.input.query?.toLowerCase().split(/\s+/).filter(Boolean) ?? []),
  ].sort();
  let remaining = 40;
  let remainingBytes = discoveryModelBytes;
  return harnesses.map((account) => {
    const { driverKind, enabled, environmentId, id, name, runtimeRevision } = account;
    const catalog = catalogs.find(
      (row) => row.environmentId === environmentId && row.harnessInstanceId === id,
    )?.catalog;
    const status = !enabled
      ? "disabled"
      : !discovery.connected(environmentId)
        ? "disconnected"
        : !discovery.canRun(environmentId, driverKind)
          ? "unavailable"
          : account.reportedSignedOut
            ? "authentication-required"
            : (catalog?.status ?? "unreported");
    const offered =
      status === "ready"
        ? catalog!.models.filter((model) => {
            const text =
              `${model.modelId} ${model.providerId} ${model.displayName} ${name} ${driverKind}`.toLowerCase();
            return (
              model.unavailableReason === undefined && query.every((word) => text.includes(word))
            );
          })
        : [];
    const focused = discovery.input.aiAccountId === id;
    const hash = focused
      ? createHash("sha256")
          .update(JSON.stringify({ query, status, name, driverKind, runtimeRevision, catalog }))
          .digest("hex")
      : "";
    const start = focused ? modelPageStart(discovery.input.cursor, id, hash, offered.length) : 0;
    const candidates = offered.slice(start, start + Math.min(8, remaining));
    const projected = candidates.map(({ modelId, providerId, displayName, options }) => ({
      modelId,
      providerId,
      ...(displayName === modelId ? {} : { displayName }),
      ...(options.length
        ? {
            options: options.map((option) =>
              option.type === "toggle"
                ? {
                    id: option.id,
                    values: [false, true] as [false, true],
                    default: option.defaultValue,
                  }
                : {
                    id: option.id,
                    values: option.values.map(({ value }) => value),
                    ...(option.defaultValue === undefined ? {} : { default: option.defaultValue }),
                  },
            ),
          }
        : {}),
    }));
    const shown: AiAccountModel[] = [];
    for (const model of projected) {
      const bytes = Buffer.byteLength(JSON.stringify(model));
      if (bytes > discoveryModelBytes)
        throw new OpensteerError({
          code: "resource_exhausted",
          message: `${name}: discovery options for ${model.modelId} exceed the model metadata limit`,
        });
      if (bytes > remainingBytes) break;
      shown.push(model);
      remainingBytes -= bytes;
    }
    remaining -= shown.length;
    const next = start + shown.length;
    // An account none of whose models may run says why, as a person's own does under a company's.
    const refusal =
      status === "ready" && catalog!.models.every((model) => model.unavailableReason)
        ? catalog!.models[0]!.unavailableReason
        : undefined;
    const limitDetail =
      refusal ?? (status === "ready" ? catalogAccountUsageLimitDetail(catalog) : null);
    const detail =
      catalog?.detail && status === catalog.status && status !== "ready"
        ? catalog.detail
        : limitDetail;
    return {
      driverKind,
      enabled,
      environmentId,
      id,
      name,
      status,
      ...(detail ? { detail } : {}),
      ...(status === "ready" && catalog?.status === "ready" && catalog.lightModel
        ? { lightModel: catalog.lightModel }
        : {}),
      models: shown,
      modelsOmitted: offered.length - next,
      ...(focused && next < offered.length
        ? { modelsNextCursor: modelPageCursor(id, hash, next) }
        : {}),
    };
  });
}

const ModelPageCursorSchema = z.strictObject({
  id: HarnessInstanceIdSchema,
  hash: z.string().regex(/^[0-9a-f]{64}$/),
  offset: z.number().int().min(1).max(8_192),
});

function modelPageCursor(id: HarnessInstanceId, hash: string, offset: number): string {
  return Buffer.from(JSON.stringify({ id, hash, offset }), "utf8").toString("base64url");
}

function modelPageStart(
  cursor: string | undefined,
  id: HarnessInstanceId,
  hash: string,
  offeredCount: number,
): number {
  if (!cursor) return 0;
  try {
    const parsed = ModelPageCursorSchema.parse(
      JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")),
    );
    if (
      parsed.id !== id ||
      parsed.hash !== hash ||
      parsed.offset >= offeredCount ||
      modelPageCursor(id, hash, parsed.offset) !== cursor
    )
      throw new Error("invalid cursor");
    return parsed.offset;
  } catch {
    throw badRequest(
      "Model page cursor is invalid or the engine catalog changed; start again without a cursor",
    );
  }
}

interface Wanted {
  readonly access: AccountModelAccess;
  readonly choice: "new" | "saved";
  readonly selection: ModelSelection;
}
type RunnableMatch = Extract<
  ModelSelectionMatch<HarnessModelDescriptor>,
  { readonly kind: "offered" | "unlisted" }
>;

type Account = Pick<HarnessInstanceRecord, "name" | "providedBy">;

function matchOn(
  catalog: Pick<HarnessInstanceCatalog, "models">,
  { access, choice, selection }: Wanted,
  account: Account,
) {
  const limits: ModelAccess = access(account);
  return matchModelSelection(catalog.models, selection, choice, limits);
}

function runnableMatch(
  catalog: HarnessInstanceCatalog | null,
  wanted: Wanted,
  account: Account,
): RunnableMatch | undefined {
  if (catalog?.status !== "ready") return undefined;
  const match = matchOn(catalog, wanted, account);
  return match.kind === "offered" || match.kind === "unlisted" ? match : undefined;
}

function placementFailure(
  environment: { readonly name: string },
  wanted: Wanted,
  account: Account,
  catalog: HarnessInstanceCatalog | null,
): OpensteerError {
  const harnessName = account.name;
  if (!catalog) {
    return conflict(
      `${harnessName} on ${environment.name} has not reported the models it can run`,
      true,
    );
  }
  if (catalog.status !== "ready") {
    return conflict(
      `${harnessName} on ${environment.name} is not ready: ${catalog.detail}`,
      isRetryableHarnessCatalogStatus(catalog.status),
    );
  }
  const match = matchOn(catalog, wanted, account);
  if (match.kind === "option-unavailable") {
    return badRequest(
      `${harnessName} on ${environment.name}: ${modelOptionUnavailableMessage(match)}`,
    );
  }
  const reason = match.kind === "model-unavailable" ? ` (${match.reason})` : "";
  return badRequest(
    `${harnessName} on ${environment.name} does not offer ${modelName(wanted)}${reason}; it offers ${offeredModels(catalog.models)}. Name one of those with model.`,
  );
}

/**
 * The chosen canonical pair and options travel with the work; a native id
 * does not, because the target account's catalog is the only authority on
 * what its own endpoint answers to.
 */
function placement(
  harness: { readonly id: HarnessInstanceId },
  match: RunnableMatch,
): DelegationPlacement {
  return {
    harnessInstanceId: harness.id,
    modelSelection: storedModelSelection(match.selection, match.model),
  };
}

function modelName(wanted: Wanted): string {
  return `${wanted.selection.providerId}/${wanted.selection.modelId}`;
}

function offeredModels(listed: readonly HarnessModelDescriptor[]): string {
  const models = listed.filter((model) => !model.unavailableReason);
  if (models.length === 0) return "no models";
  const shown = models
    .slice(0, offeredModelsShown)
    .map((model) => `${model.providerId}/${model.modelId}`)
    .join(", ");
  return models.length > offeredModelsShown
    ? `${shown} and ${models.length - offeredModelsShown} more`
    : shown;
}

function catalogDescription(
  catalog: HarnessInstanceCatalog | null,
  wanted: Wanted,
  account: Account,
): string {
  if (!catalog) return "models not reported";
  if (catalog.status !== "ready") return `${catalog.status} (${catalog.detail})`;
  const match = matchOn(catalog, wanted, account);
  if (match.kind === "option-unavailable") return modelOptionUnavailableMessage(match);
  return offeredModels(catalog.models);
}

function catalogUsageLimited(
  catalog: HarnessInstanceCatalog | null,
  model: Pick<HarnessModelDescriptor, "modelId" | "providerId">,
  now: number = Date.now(),
): boolean {
  if (!catalog) return false;
  const connection = catalog.connections.find((entry) => entry.status === "connected");
  const usage = connection?.usage;
  if (!usage) return false;
  if (accountWideLimitActive(usage, now)) return true;
  return usage.windows.some(
    (window) =>
      window.usedPercent >= 100 &&
      !usageWindowHasReset(window.resetsAt, now) &&
      usageWindowAppliesToModel(window, model),
  );
}

function catalogAccountUsageLimitDetail(
  catalog: HarnessInstanceCatalog | null | undefined,
  now: number = Date.now(),
): string | null {
  if (!catalog) return null;
  const connection = catalog.connections.find((entry) => entry.status === "connected");
  const usage = connection?.usage;
  if (!usage) return null;
  const exhausted = usage.windows.filter(
    (window) =>
      window.usedPercent >= 100 &&
      usageWindowIsAccountWide(window) &&
      !usageWindowHasReset(window.resetsAt, now),
  );
  if (exhausted.length === 0 && !accountWideLimitActive(usage, now)) return null;
  const resetsAt = exhausted
    .map((window) => window.resetsAt)
    .filter((value): value is string => value !== null && Number.isFinite(Date.parse(value)))
    .sort((left, right) => Date.parse(right) - Date.parse(left))[0];
  return resetsAt ? `Usage limit reached (resets ${resetsAt})` : "Usage limit reached";
}

function badRequest(message: string): OpensteerError {
  return new OpensteerError({ code: "bad_request", message });
}

function conflict(message: string, retryable = false): OpensteerError {
  return new OpensteerError({ code: "conflict", message, retryable });
}
