import { includedAiProvider, type EnvironmentId } from "@opensteer/core";
import type { HarnessCatalogView, OpensteerStore } from "@opensteer/database";
import type { HarnessInstanceCatalog } from "@opensteer/protocol";
import { withoutPlanSignIns } from "../server/personal-resources.js";
import {
  availableIncluded,
  includedWaiting,
  includedUnavailable,
  managesIncluded,
  withoutFreeModels,
  type Policy,
} from "./included-ai.js";

/** Before this computer's first lease nobody knows which models it offers: that is not a no. */
const unclassified = "Checking which AI models this computer offers. Try again in a moment.";

/**
 * A saved catalog as it holds now. The rows outlive what they were read under: the included AI ends
 * or stays behind on a move, and one saved before the first lease can list free models. One that
 * has nothing left to run says why, so nobody starts work on it.
 */
export function catalogUnderPolicy(
  catalog: HarnessInstanceCatalog,
  policy: Policy,
  pending: boolean,
): HarnessInstanceCatalog {
  if (catalog.status !== "ready") return catalog;
  const shown = policy || pending ? withoutFreeModels(catalog) : catalog;
  const ended =
    !availableIncluded(policy) &&
    shown.models.some(({ providerId }) => providerId === includedAiProvider);
  if (shown.status === "ready" && !ended) return shown;
  const nothing = {
    driverKind: catalog.driverKind,
    harnessInstanceId: catalog.harnessInstanceId,
    connections: [],
    setupMethods: [],
    models: [],
  };
  if (pending) return { ...nothing, status: "preparing", detail: unclassified };
  if (!ended) return shown;
  return {
    ...nothing,
    status: "unavailable",
    subProviders: [],
    detail: managesIncluded(policy) ? includedWaiting : includedUnavailable(policy),
  };
}

/** What `OpensteerStore` reads its catalogs through: one place for every reader in the Home. */
export function homeAiCatalogView(options: {
  readonly store: Pick<OpensteerStore, "database">;
  readonly main: EnvironmentId;
  readonly policyFor: (id: string) => Policy;
  readonly pending: (id: string) => boolean;
  readonly aiPlansOff: () => readonly string[];
}): HarnessCatalogView {
  const { store, main, policyFor, pending, aiPlansOff } = options;
  const now = (environmentId: EnvironmentId, catalog: HarnessInstanceCatalog) =>
    catalogUnderPolicy(catalog, policyFor(environmentId), pending(environmentId));
  return {
    now,
    async read(rows) {
      const shown = rows.map((row): typeof row => ({
        ...row,
        catalog: now(row.environmentId, row.catalog),
      }));
      const off = aiPlansOff();
      const signIns = off.length
        ? shown.filter((row) => row.environmentId === main && row.catalog.setupMethods.length)
        : [];
      if (!signIns.length) return shown;
      // One engine can sign in to several makers: which one, its source says.
      const sources = new Map(
        (
          await store.database
            .selectFrom("harnessInstances")
            .select(["id", "sourceId"])
            .where(
              "id",
              "in",
              signIns.map((row) => row.harnessInstanceId),
            )
            .execute()
        ).map((row) => [row.id, row.sourceId] as const),
      );
      return shown.map((row): typeof row =>
        row.environmentId === main
          ? {
              ...row,
              catalog: withoutPlanSignIns(
                row.catalog,
                off,
                sources.get(row.harnessInstanceId) ?? null,
              ),
            }
          : row,
      );
    },
  };
}
